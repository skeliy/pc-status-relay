// Listen Together アプリ(PC に入れるアプリ)の受け付けと、Discord の通話の見張り。
//
//  - Discord のボット(環境変数 DISCORD_BOT_TOKEN)で、サーバー(DISCORD_GUILD_ID)の通話を見張る。
//    だれもいなかった通話に1人目が入った時だけ、アプリを入れた人に知らせる
//  - アプリは、ゲームを起動した時に知らせてくる。それを、アプリを入れたほかの人に配る
//  - アプリを入れた人が Discord のだれなのかは、持ち主(skeliy)が /admin のページで選ぶ。
//    選ばれるまでは、その人には何も届かない(知らない人に通話の様子が伝わらないように)
//  - 選んだ結果には署名を付けてアプリに渡す。このサーバーが再起動して覚えていたことを忘れても、
//    アプリが署名を見せれば元に戻る(サーバーに保存場所が無いため)
'use strict';

const crypto = require('crypto');
const rooms = require('./rooms');
const hidden = require('./hidden');

const GUILD_ID = process.env.DISCORD_GUILD_ID || '1377680403904598177';
const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN || '';
const API = (process.env.DISCORD_API_BASE || 'https://discord.com/api/v10').replace(/\/$/, '');
const GATEWAY = process.env.DISCORD_GATEWAY_URL || 'wss://gateway.discord.gg/?v=10&encoding=json';
const OWNER_DISCORD_ID = process.env.DISCORD_OWNER_ID || '';
const SIGN_KEY = crypto
  .createHash('sha256')
  .update('listen-together-companion:' + (process.env.OWNER_TOKEN || process.env.WRITE_TOKEN || 'dev'))
  .digest();
const POLL_WAIT_MS = 25000;
const QUEUE_TTL_MS = 2 * 60 * 1000;
const MAX_COMPANIONS = 60;
const GAME_REPEAT_MS = 10 * 60 * 1000; // 同じ人が同じゲームを、すぐ起動し直した時は知らせない
// 新しく入れた人の名前が Windows のユーザー名(PC_User など)しか分からない時は、
// 拡張機能や PC Status の名前が届くまで、持ち主への DM を少し待つ
const NAME_WAIT_MS = parseInt(process.env.COMPANION_NAME_WAIT_MS || String(10 * 60 * 1000), 10);

const companions = Object.create(null); // id -> { key, label, lang, discordId, sig, lastSeen, seq, queue, waiters, created }
const lastGame = new Map(); // `${discordId}|${game}` -> 時刻

// ---------------------------------------------------------------- Discord
const discord = {
  ready: false,
  status: BOT_TOKEN ? 'connecting' : 'no-token',
  guild: { id: GUILD_ID, name: '', icon: null, ownerId: null },
  channels: new Map(), // id -> name
  overwrites: new Map(), // チャンネル id -> 権限の上書き [{ id, type, allow, deny }]
  roles: new Map(), // ロール id -> 権限(BigInt)
  members: new Map(), // id -> { id, name, username, avatar, bot, roles }
  voice: new Map(), // userId -> channelId
};

function avatarUrl(userId, user, member) {
  if (member && member.avatar) return `https://cdn.discordapp.com/guilds/${GUILD_ID}/users/${userId}/avatars/${member.avatar}.png?size=128`;
  if (user && user.avatar) return `https://cdn.discordapp.com/avatars/${userId}/${user.avatar}.png?size=128`;
  let n = 0;
  try {
    n = Number((BigInt(userId) >> 22n) % 6n);
  } catch (e) {}
  return `https://cdn.discordapp.com/embed/avatars/${n}.png`;
}

function rememberMember(m) {
  if (!m || !m.user || !m.user.id) return null;
  const u = m.user;
  const rec = {
    id: u.id,
    name: m.nick || u.global_name || u.username || u.id,
    username: u.username || '',
    avatar: avatarUrl(u.id, u, m),
    bot: !!u.bot,
    roles: Array.isArray(m.roles) ? m.roles.map(String) : null,
  };
  discord.members.set(u.id, rec);
  hidden.checkMember({ id: u.id, name: rec.name, username: rec.username, globalName: u.global_name, bot: rec.bot });
  return rec;
}

// 見せない人(hidden.js)のアプリか。名前・Discord の番号・拡張機能の番号のどれかで当てはまれば、ほかの番号も覚える
function isHiddenCompanion(id, c) {
  if (!c) return false;
  const n = c.names || {};
  const m = c.discordId ? discord.members.get(c.discordId) : null;
  const hit =
    c.hidden ||
    hidden.isHiddenApp(id) ||
    hidden.isHiddenDiscord(c.discordId) ||
    (m && hidden.checkMember({ id: m.id, name: m.name, username: m.username, bot: m.bot })) ||
    ['ext', 'pc', 'win', 'legacy'].some((k) => k !== 'win' && hidden.isHiddenName(n[k])) ||
    (c.client && rooms.isHiddenClient(c.client));
  if (!hit) return false;
  hidden.hideApp(id);
  if (c.client) hidden.hideClient(c.client);
  if (c.discordId) hidden.hideDiscord(c.discordId);
  return true;
}
// 見せない人のアプリには何も届けず、だれなのかも忘れる(アプリ側は「まだ選ばれていない」状態のまま静かに待つ)
function hideCompanion(id, c) {
  c.hidden = true;
  c.discordId = null;
  c.sig = null;
  c.dmSent = true;
  clearTimeout(c.dmTimer);
  c.dmTimer = null;
  c.queue = [];
}
function purgeHidden() {
  for (const [id, c] of Object.entries(companions)) if (isHiddenCompanion(id, c)) hideCompanion(id, c);
  rooms.purgeHidden();
}

function rememberChannel(c) {
  if (!c || !c.id) return;
  discord.channels.set(c.id, c.name);
  discord.overwrites.set(c.id, Array.isArray(c.permission_overwrites) ? c.permission_overwrites : []);
}
function rememberRole(r) {
  if (!r || !r.id) return;
  try {
    discord.roles.set(r.id, BigInt(r.permissions || '0'));
  } catch (e) {}
}

// その人が、そのチャンネルを見られるか(Discord の権限の決まりと同じ順で計算する)
//  1. @everyone と持っているロールの権限を合わせる(管理者なら何でも見られる)
//  2. チャンネルの上書き: @everyone → ロール(拒否をまとめて外してから、許可をまとめて足す)→ その人だけの上書き
// 分からない時(ロールやチャンネルの情報が無い)は「見られない」として、知らせない
const VIEW_CHANNEL = 1n << 10n;
const ADMINISTRATOR = 1n << 3n;
function canView(userId, channelId) {
  if (!userId || !channelId) return false;
  if (discord.guild.ownerId && userId === discord.guild.ownerId) return true;
  const m = discord.members.get(userId);
  const ow = discord.overwrites.get(channelId);
  if (!m || !m.roles || !ow || !discord.roles.has(GUILD_ID)) return false;
  let perms = discord.roles.get(GUILD_ID);
  for (const r of m.roles) perms |= discord.roles.get(r) || 0n;
  if (perms & ADMINISTRATOR) return true;
  const big = (v) => {
    try {
      return BigInt(v || '0');
    } catch (e) {
      return 0n;
    }
  };
  const everyone = ow.find((o) => o.id === GUILD_ID);
  if (everyone) perms = (perms & ~big(everyone.deny)) | big(everyone.allow);
  let allow = 0n;
  let deny = 0n;
  for (const o of ow) {
    if (o.type === 0 && o.id !== GUILD_ID && m.roles.includes(o.id)) {
      allow |= big(o.allow);
      deny |= big(o.deny);
    }
  }
  perms = (perms & ~deny) | allow;
  const mine = ow.find((o) => o.type === 1 && o.id === userId);
  if (mine) perms = (perms & ~big(mine.deny)) | big(mine.allow);
  return (perms & VIEW_CHANNEL) !== 0n;
}

function guildIcon() {
  return discord.guild.icon ? `https://cdn.discordapp.com/icons/${GUILD_ID}/${discord.guild.icon}.png?size=64` : null;
}

async function rest(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: Object.assign({ Authorization: `Bot ${BOT_TOKEN}` }, body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`);
  return res.status === 204 ? null : res.json();
}

async function memberInfo(userId) {
  if (discord.members.has(userId)) return discord.members.get(userId);
  if (!BOT_TOKEN) return null;
  try {
    return rememberMember(await rest('GET', `/guilds/${GUILD_ID}/members/${userId}`));
  } catch (e) {
    return null;
  }
}

// 持ち主(skeliy)に DM を送る(新しくアプリを入れた人がいた時)
let ownerIdCache = OWNER_DISCORD_ID || null;
async function dmOwner(text) {
  if (!BOT_TOKEN) return;
  try {
    if (!ownerIdCache) {
      const app = await rest('GET', '/oauth2/applications/@me');
      ownerIdCache = (app.team && app.team.owner_user_id) || (app.owner && app.owner.id) || null;
    }
    if (!ownerIdCache) return;
    const ch = await rest('POST', '/users/@me/channels', { recipient_id: ownerIdCache });
    await rest('POST', `/channels/${ch.id}/messages`, { content: text });
  } catch (e) {
    console.warn('[discord] DM failed:', e.message);
  }
}

// だれもいなかった通話に、1人目(ボット以外)が入った時
function onVoiceState(d) {
  if (!d || d.guild_id !== GUILD_ID || !d.user_id) return;
  const member = d.member ? rememberMember(d.member) : discord.members.get(d.user_id);
  const isBot = !!(member && member.bot);
  const before = discord.voice.get(d.user_id) || null;
  if (d.channel_id) discord.voice.set(d.user_id, d.channel_id);
  else discord.voice.delete(d.user_id);
  if (!d.channel_id || d.channel_id === before || isBot) return;
  // 見せない人が通話に入っても知らせない(数にも入れない)
  if (hidden.isHiddenDiscord(d.user_id) || (member && hidden.checkMember(member))) return;
  let count = 0;
  for (const [uid, ch] of discord.voice) {
    if (ch !== d.channel_id) continue;
    const m = discord.members.get(uid);
    if (!(m && m.bot) && !hidden.isHiddenDiscord(uid)) count += 1;
  }
  if (count !== 1) return;
  const who = member || { id: d.user_id, name: d.user_id, avatar: avatarUrl(d.user_id) };
  notifyVoice(who, d.channel_id).catch((e) => console.warn('[discord] voice notify failed:', e.message));
}

async function notifyVoice(who, channelId) {
  const msg = {
    type: 'voice',
    guild: { name: discord.guild.name, icon: guildIcon() },
    user: { id: who.id, name: who.name, avatar: who.avatar },
    channel: { id: channelId, name: discord.channels.get(channelId) || '' },
  };
  // 受け取る人のロールが分からない時は、先に Discord に聞いておく
  const ids = new Set(Object.values(companions).map((c) => c.discordId).filter((id) => id && id !== who.id));
  for (const id of ids) {
    const m = discord.members.get(id);
    if (!m || !m.roles) {
      discord.members.delete(id);
      await memberInfo(id);
    }
  }
  broadcast(
    msg,
    // 自分が入った時は自分には知らせない。その通話チャンネルを見る権限が無い人にも知らせない
    (c) => c.discordId !== who.id && canView(c.discordId, channelId)
  );
}

function onGuildCreate(g) {
  if (!g || g.id !== GUILD_ID) return;
  discord.guild.name = g.name || '';
  discord.guild.icon = g.icon || null;
  discord.guild.ownerId = g.owner_id || null;
  discord.channels.clear();
  discord.overwrites.clear();
  for (const c of g.channels || []) rememberChannel(c);
  discord.roles.clear();
  for (const r of g.roles || []) rememberRole(r);
  for (const m of g.members || []) rememberMember(m);
  discord.voice.clear();
  for (const v of g.voice_states || []) if (v.channel_id) discord.voice.set(v.user_id, v.channel_id); // 今いる人は数えるだけ(知らせない)
  discord.ready = true;
  discord.status = 'ready';
  purgeHidden();
}

let ws = null;
let hbTimer = null;
let acked = true;
let seqNo = null;
let intents = (1 << 0) | (1 << 1) | (1 << 7); // GUILDS + GUILD_MEMBERS + GUILD_VOICE_STATES
let backoff = 2000;
let stopped = false;

function connect() {
  if (!BOT_TOKEN || stopped || typeof WebSocket !== 'function') {
    if (BOT_TOKEN && typeof WebSocket !== 'function') discord.status = 'no-websocket';
    return;
  }
  discord.status = 'connecting';
  const sock = new WebSocket(GATEWAY);
  ws = sock;
  sock.addEventListener('message', (ev) => {
    let p;
    try {
      p = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
    } catch (e) {
      return;
    }
    if (p.s != null) seqNo = p.s;
    if (p.op === 10) {
      clearInterval(hbTimer);
      acked = true;
      const send = () => {
        if (!acked) return sock.close(4000); // 返事が来ない時は繋ぎ直す
        acked = false;
        sock.send(JSON.stringify({ op: 1, d: seqNo }));
      };
      hbTimer = setInterval(send, p.d.heartbeat_interval);
      sock.send(
        JSON.stringify({
          op: 2,
          d: { token: BOT_TOKEN, intents, large_threshold: 250, properties: { os: 'linux', browser: 'pc-status-relay', device: 'pc-status-relay' } },
        })
      );
    } else if (p.op === 11) {
      acked = true;
    } else if (p.op === 1) {
      sock.send(JSON.stringify({ op: 1, d: seqNo }));
    } else if (p.op === 7 || p.op === 9) {
      sock.close(4001);
    } else if (p.op === 0) {
      backoff = 2000;
      const d = p.d;
      if (p.t === 'GUILD_CREATE') onGuildCreate(d);
      else if (p.t === 'VOICE_STATE_UPDATE') onVoiceState(d);
      else if ((p.t === 'GUILD_MEMBER_ADD' || p.t === 'GUILD_MEMBER_UPDATE') && d.guild_id === GUILD_ID) rememberMember(d);
      else if ((p.t === 'CHANNEL_CREATE' || p.t === 'CHANNEL_UPDATE') && d.guild_id === GUILD_ID) rememberChannel(d);
      else if (p.t === 'CHANNEL_DELETE' && d.guild_id === GUILD_ID) {
        discord.channels.delete(d.id);
        discord.overwrites.delete(d.id);
      } else if ((p.t === 'GUILD_ROLE_CREATE' || p.t === 'GUILD_ROLE_UPDATE') && d.guild_id === GUILD_ID) rememberRole(d.role);
      else if (p.t === 'GUILD_ROLE_DELETE' && d.guild_id === GUILD_ID) discord.roles.delete(d.role_id);
      else if (p.t === 'GUILD_UPDATE' && d.id === GUILD_ID) {
        discord.guild.name = d.name || discord.guild.name;
        discord.guild.icon = d.icon || null;
        discord.guild.ownerId = d.owner_id || discord.guild.ownerId;
        for (const r of d.roles || []) rememberRole(r);
      }
    }
  });
  sock.addEventListener('close', (ev) => {
    clearInterval(hbTimer);
    if (ws === sock) ws = null;
    discord.ready = false;
    if (ev.code === 4004) {
      discord.status = 'bad-token';
      return; // トークンが違う。何度やっても同じなので止める
    }
    if (ev.code === 4014 && intents & (1 << 1)) {
      intents &= ~(1 << 1); // メンバーの一覧を見る許可が無い時は、無しで繋ぎ直す
    }
    discord.status = 'reconnecting';
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 60000);
  });
  sock.addEventListener('error', () => {});
}

// ---------------------------------------------------------------- アプリ
const sign = (id, discordId) => crypto.createHmac('sha256', SIGN_KEY).update(`${id}|${discordId}`).digest('base64url');
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function push(c, msg) {
  c.seq += 1;
  c.queue.push(Object.assign({ seq: c.seq, at: Date.now() }, msg));
  const now = Date.now();
  while (c.queue.length && (now - c.queue[0].at > QUEUE_TTL_MS || c.queue.length > 30)) c.queue.shift();
  const waiters = c.waiters;
  c.waiters = [];
  for (const w of waiters) {
    clearTimeout(w.timer);
    w.done({ seq: c.seq, messages: c.queue.filter((m) => m.seq > w.since) });
  }
}

function broadcast(msg, filter) {
  const to = [];
  for (const id of Object.keys(companions)) {
    const c = companions[id];
    if (!c.discordId) continue; // 持ち主が選ぶまでは届けない
    if (c.hidden || isHiddenCompanion(id, c)) {
      hideCompanion(id, c);
      continue;
    }
    if (filter && !filter(c)) continue;
    push(c, msg);
    to.push(c);
  }
  return to;
}

function auth(data) {
  const c = companions[String(data.id || '')];
  if (!c || !data.key || !safeEqual(c.key, data.key)) return null;
  c.lastSeen = Date.now();
  return c;
}

async function publicMember(discordId) {
  const m = discordId ? await memberInfo(discordId) : null;
  return m ? { id: m.id, name: m.name, avatar: m.avatar } : discordId ? { id: discordId, name: discordId, avatar: avatarUrl(discordId) } : null;
}

const clean = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) : '');
// DM の中で太字などに化けないように、Discord の記号の前に \ を付ける
const md = (v) => String(v).replace(/([\\*_`~|>#@\[\]()-])/g, '\\$1');
const idOf = (v) => (typeof v === 'string' && /^[A-Za-z0-9_.:-]{4,80}$/.test(v) ? v : null);

// 見せる名前: 拡張機能の名前 → PC Status の名前 → (古いアプリが送ってきた名前) → Windows のユーザー名
function displayName(c) {
  const n = c.names || {};
  return n.ext || n.pc || n.legacy || n.win || '?';
}
function hasGoodName(c) {
  const n = c.names || {};
  return !!(n.ext || n.pc);
}
// 「toro>< (PC Status: toro / Windows: PC_User)」のように、ほかの名前も添える
function nameDetail(c) {
  const n = c.names || {};
  const main = displayName(c);
  const extra = [];
  if (n.pc && n.pc !== main) extra.push('PC Status: ' + n.pc);
  if (n.win && n.win !== main) extra.push('Windows: ' + n.win);
  return `**${md(main)}**` + (extra.length ? `(${extra.map(md).join(' / ')})` : '');
}
function peersOfCompanion(c) {
  try {
    return rooms.peersOf(c.client, c.pc).filter((x) => x && x !== displayName(c));
  } catch (e) {
    return [];
  }
}

function sendNewInstallDm(c) {
  if (c.dmSent) return;
  c.dmSent = true;
  clearTimeout(c.dmTimer);
  c.dmTimer = null;
  const peers = peersOfCompanion(c);
  const lines = [`🔔 ${nameDetail(c)} さんが Listen Together アプリを入れました。`];
  if (peers.length) lines.push(`前に一緒に聴いたことのある人: ${peers.map(md).join('、')}`);
  else if (!hasGoodName(c)) lines.push('拡張機能の名前が分からなかったため、Windows のユーザー名を表示しています。');
  lines.push('だれなのかを選ぶまで、通知は届きません。https://pc-status-relay.onrender.com/admin で選んでください。');
  dmOwner(lines.join('\n'));
}

async function hello(data) {
  const lang = data.lang === 'ja' ? 'ja' : 'en';
  // 新しいアプリ(1.3.1〜)は名前を種類ごとに送ってくる。古いアプリは label だけ
  const names = { ext: clean(data.extLabel), pc: clean(data.pcLabel), win: clean(data.winUser) };
  if (!names.ext && !names.pc && !names.win) names.legacy = clean(data.label);
  let id = typeof data.id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(data.id) ? data.id : null;
  let key = typeof data.key === 'string' && data.key.length >= 16 && data.key.length <= 128 ? data.key : null;
  let c = id ? companions[id] : null;
  if (c && !(key && safeEqual(c.key, key))) return { error: 'bad-key', status: 403 };
  const isNew = !c && !id;
  if (!c) {
    if (Object.keys(companions).length >= MAX_COMPANIONS) return { error: 'full', status: 503 };
    if (!id || !key) {
      id = crypto.randomBytes(12).toString('base64url');
      key = crypto.randomBytes(24).toString('base64url');
    }
    // 新しい人でなければ(このサーバーが再起動して忘れていただけなら)、DM はもう送ってある
    c = companions[id] = { key, names: {}, lang, discordId: null, sig: null, lastSeen: Date.now(), seq: 0, queue: [], waiters: [], created: Date.now(), dmSent: !isNew };
  }
  // 届いた名前で上書きする(空のものは前の名前を残す)
  c.names = c.names || {};
  for (const k of ['ext', 'pc', 'win', 'legacy']) if (names[k]) c.names[k] = names[k];
  if (names.ext || names.pc || names.win) delete c.names.legacy;
  c.label = displayName(c);
  if (idOf(data.client)) c.client = data.client;
  if (idOf(data.pc)) c.pc = data.pc;
  c.lang = lang;
  c.lastSeen = Date.now();
  // 前に選ばれた人(署名付き)なら、そのまま元に戻す
  if (!c.discordId && typeof data.discordId === 'string' && typeof data.sig === 'string' && safeEqual(sign(id, data.discordId), data.sig)) {
    c.discordId = data.discordId;
    c.sig = data.sig;
  }
  if (isHiddenCompanion(id, c) || hidden.isHiddenDiscord(data.discordId)) {
    hidden.hideApp(id);
    if (c.client) hidden.hideClient(c.client);
    hideCompanion(id, c);
    return { id, key, approved: false, discordId: null, sig: null, me: null, seq: c.seq };
  }
  if (!c.dmSent) {
    if (hasGoodName(c) || c.discordId) sendNewInstallDm(c);
    else if (!c.dmTimer) {
      c.dmTimer = setTimeout(() => sendNewInstallDm(c), NAME_WAIT_MS);
      if (c.dmTimer.unref) c.dmTimer.unref();
    }
  }
  return { id, key, approved: !!c.discordId, discordId: c.discordId, sig: c.sig, me: await publicMember(c.discordId), seq: c.seq };
}

async function reportGame(c, game) {
  const name = String(game || '').trim().slice(0, 60);
  if (!name) return { error: 'missing-game', status: 400 };
  if (c.hidden) return { ok: true, sent: 0 };
  if (!c.discordId) return { error: 'not-approved', status: 403 };
  const k = `${c.discordId}|${name.toLowerCase()}`;
  const now = Date.now();
  if (now - (lastGame.get(k) || 0) < GAME_REPEAT_MS) return { ok: true, skipped: 'repeat', sent: 0 };
  lastGame.set(k, now);
  const me = await publicMember(c.discordId);
  const to = broadcast({ type: 'game', user: me, game: name }, (o) => o.discordId !== c.discordId);
  // 調べる時のために、だれに届けたか(名前と、いまアプリがつながっているか)を返す
  return { ok: true, sent: to.length, to: to.map((o) => ({ name: displayName(o), online: Date.now() - o.lastSeen < 90000 })) };
}

// 「〜をプレイ中」の代わりに、自分で書いた一言を送る(拡張機能の通知の欄から)。
// 受け取る側では、ゲームの通知と同じ見た目で出る(ゲームの通知をオンにしている人だけ)
const CUSTOM_EVERY_MS = 30 * 1000; // 同じ人が続けて送れるのは 30秒に1回まで
const CUSTOM_MAX = 80;
const lastCustom = new Map(); // discordId -> 最後に送った時刻
async function sendCustom(c, text) {
  const t = String(text || '')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, CUSTOM_MAX);
  if (!t) return { error: 'empty', status: 400 };
  if (!c.discordId) return { error: 'not-approved', status: 403 };
  const now = Date.now();
  const wait = CUSTOM_EVERY_MS - (now - (lastCustom.get(c.discordId) || 0));
  if (wait > 0) return { error: 'too-soon', status: 429, retryAfter: Math.ceil(wait / 1000) };
  lastCustom.set(c.discordId, now);
  const me = await publicMember(c.discordId);
  const to = broadcast({ type: 'custom', user: me, text: t }, (o) => o.discordId !== c.discordId);
  return { ok: true, sent: to.length, to: to.map((o) => ({ name: displayName(o), online: Date.now() - o.lastSeen < 90000 })) };
}

// 一緒に聴く招待を、その人の拡張機能と同じ持ち主の Listen Together アプリにも届ける。
// (アプリは拡張機能の番号を知らせてくれている = c.client)。割り当て前の人にも届ける(Discord とは関係ないため)
rooms.setInviteHook((clientId, inv) => {
  for (const c of Object.values(companions)) {
    if (c.client !== clientId || c.hidden) continue;
    push(c, { type: 'invite', code: inv.code, room: inv.room, owner: inv.owner, fromLabel: inv.fromLabel, expiresAt: inv.expiresAt });
  }
});

// サーバーのメンバー全員(割り当てのページの選択肢)。人数の多いサーバーでは、ボットの起動時に
// Discord から届くのは一部の人だけなので、ページを開いた時に一覧を取り直す(1分に1回まで)
let membersFetchedAt = 0;
let membersFetching = null;
async function refreshMembers() {
  if (!BOT_TOKEN || Date.now() - membersFetchedAt < 60 * 1000) return;
  if (membersFetching) return membersFetching;
  membersFetching = (async () => {
    try {
      let after = '0';
      for (let page = 0; page < 20; page++) {
        const list = await rest('GET', `/guilds/${GUILD_ID}/members?limit=1000&after=${after}`);
        if (!Array.isArray(list) || !list.length) break;
        for (const m of list) rememberMember(m);
        const last = list[list.length - 1];
        if (list.length < 1000 || !last || !last.user) break;
        after = last.user.id;
      }
      membersFetchedAt = Date.now();
    } catch (e) {
      console.warn('[discord] member list failed:', e.message);
    } finally {
      membersFetching = null;
    }
  })();
  return membersFetching;
}

async function adminList() {
  await refreshMembers();
  const members = [...discord.members.values()].filter((m) => !m.bot && !hidden.checkMember(m)).sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  const list = [];
  for (const id of Object.keys(companions)) {
    const c = companions[id];
    if (c.hidden || isHiddenCompanion(id, c)) {
      hideCompanion(id, c);
      continue;
    }
    const n = c.names || {};
    list.push({
      id,
      label: displayName(c),
      names: { ext: n.ext || null, pc: n.pc || null, win: n.win || null },
      peers: peersOfCompanion(c),
      lang: c.lang,
      lastSeen: c.lastSeen,
      created: c.created,
      online: Date.now() - c.lastSeen < 90000,
      member: await publicMember(c.discordId),
    });
  }
  list.sort((a, b) => (a.member ? 1 : 0) - (b.member ? 1 : 0) || b.created - a.created);
  return { discord: { status: discord.status, guild: discord.guild.name }, members: members.map(({ id, name, username, avatar }) => ({ id, name, username, avatar })), companions: list };
}

async function assign(companionId, discordId) {
  const c = companions[companionId];
  if (!c || c.hidden) return { error: 'unknown', status: 404 };
  if (discordId) {
    const m = await memberInfo(discordId);
    if (hidden.isHiddenDiscord(discordId) || (m && hidden.checkMember(m))) {
      hidden.hideApp(companionId);
      if (c.client) hidden.hideClient(c.client);
      hideCompanion(companionId, c);
      push(c, { type: 'assigned', discordId: null, sig: null, me: null });
      rooms.purgeHidden();
      return { ok: true, hidden: true };
    }
  }
  c.discordId = discordId || null;
  c.sig = discordId ? sign(companionId, discordId) : null;
  push(c, { type: 'assigned', discordId: c.discordId, sig: c.sig, me: await publicMember(c.discordId) });
  return { ok: true };
}

// ---------------------------------------------------------------- 再起動しても忘れないための控え(backup.js)
function snapshot() {
  return Object.entries(companions).filter(([id, c]) => !c.hidden && !isHiddenCompanion(id, c)).map(([id, c]) => ({
    id,
    key: c.key,
    names: c.names || {},
    client: c.client || null,
    pc: c.pc || null,
    lang: c.lang,
    discordId: c.discordId || null,
    sig: c.sig || null,
    created: c.created,
    lastSeen: c.lastSeen,
    dmSent: !!c.dmSent,
  }));
}

function restore(list) {
  if (!Array.isArray(list)) return 0;
  let n = 0;
  for (const x of list) {
    if (!x || typeof x.id !== 'string' || typeof x.key !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(x.id)) continue;
    const xn = x.names || {};
    if (hidden.isHiddenApp(x.id) || hidden.isHiddenDiscord(x.discordId) || ['ext', 'pc', 'legacy'].some((k) => hidden.isHiddenName(xn[k]))) {
      hidden.hideApp(x.id);
      if (idOf(x.client)) hidden.hideClient(x.client);
      if (x.discordId) hidden.hideDiscord(x.discordId);
      const cur = companions[x.id];
      if (cur) hideCompanion(x.id, cur);
      continue;
    }
    const cur = companions[x.id];
    if (cur) {
      // 再起動のあとにもう繋がってきた人は、今の方を優先して、足りない所だけ埋める
      if (!safeEqual(cur.key, x.key)) continue;
      cur.names = Object.assign({}, x.names || {}, cur.names || {});
      cur.label = displayName(cur);
      cur.client = cur.client || x.client || undefined;
      cur.pc = cur.pc || x.pc || undefined;
      if (!cur.discordId && x.discordId && x.sig && safeEqual(sign(x.id, x.discordId), x.sig)) {
        cur.discordId = x.discordId;
        cur.sig = x.sig;
      }
      if (x.created && x.created < cur.created) cur.created = x.created;
      if (x.dmSent) {
        cur.dmSent = true;
        clearTimeout(cur.dmTimer);
        cur.dmTimer = null;
      }
      n++;
      continue;
    }
    if (Object.keys(companions).length >= MAX_COMPANIONS) break;
    const ok = x.discordId && x.sig && safeEqual(sign(x.id, x.discordId), x.sig);
    const names = {};
    for (const k of ['ext', 'pc', 'win', 'legacy']) if (x.names && clean(x.names[k])) names[k] = clean(x.names[k]);
    const c = (companions[x.id] = {
      key: x.key,
      names,
      client: idOf(x.client) || undefined,
      pc: idOf(x.pc) || undefined,
      lang: x.lang === 'ja' ? 'ja' : 'en',
      discordId: ok ? x.discordId : null,
      sig: ok ? x.sig : null,
      lastSeen: Number(x.lastSeen) || 0,
      created: Number(x.created) || Date.now(),
      seq: 0,
      queue: [],
      waiters: [],
      dmSent: true,
    });
    c.label = displayName(c);
    n++;
  }
  purgeHidden();
  return n;
}

// ---------------------------------------------------------------- HTTP
function handle(req, res, url, h) {
  const p = url.pathname;
  const json = (fn) =>
    h.readJsonBody(req, 64 * 1024, async (err, data) => {
      if (err) return h.sendJson(res, 400, { error: err.message });
      try {
        const r = await fn(data || {});
        h.sendJson(res, r && r.status ? r.status : 200, r);
      } catch (e) {
        h.sendJson(res, 500, { error: 'internal' });
      }
    });

  if (p === '/api/companion/hello' && req.method === 'POST') {
    json(hello);
    return true;
  }
  if (p === '/api/companion/game' && req.method === 'POST') {
    json(async (d) => {
      const c = auth(d);
      return c ? reportGame(c, d.game) : { error: 'unauthorized', status: 401 };
    });
    return true;
  }
  if (p === '/api/companion/custom' && req.method === 'POST') {
    json(async (d) => {
      const c = auth(d);
      return c ? sendCustom(c, d.text) : { error: 'unauthorized', status: 401 };
    });
    return true;
  }
  if (p === '/api/companion/poll' && req.method === 'GET') {
    const c = auth({ id: url.searchParams.get('id'), key: url.searchParams.get('key') });
    if (!c) {
      h.sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }
    const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
    const ready = c.queue.filter((m) => m.seq > since);
    if (ready.length || since > c.seq) {
      h.sendJson(res, 200, { seq: c.seq, messages: ready });
      return true;
    }
    const w = { since, done: (body) => h.sendJson(res, 200, body) };
    w.timer = setTimeout(() => {
      c.waiters = c.waiters.filter((x) => x !== w);
      h.sendJson(res, 200, { seq: c.seq, messages: [] });
    }, POLL_WAIT_MS);
    c.waiters.push(w);
    req.on('close', () => {
      clearTimeout(w.timer);
      c.waiters = c.waiters.filter((x) => x !== w);
    });
    return true;
  }
  if (p === '/api/admin/companions' && req.method === 'GET') {
    if (!h.isOwnerAuthorized(req, url)) {
      h.sendJson(res, 404, { error: 'not found' });
      return true;
    }
    adminList().then((r) => h.sendJson(res, 200, r), () => h.sendJson(res, 500, { error: 'internal' }));
    return true;
  }
  if (p === '/api/admin/assign' && req.method === 'POST') {
    if (!h.isOwnerAuthorized(req, url)) {
      h.sendJson(res, 404, { error: 'not found' });
      return true;
    }
    json((d) => assign(String(d.companion || ''), d.discordId ? String(d.discordId) : null));
    return true;
  }
  if (p === '/admin' && req.method === 'GET') {
    h.sendFile(res, 'admin.html');
    return true;
  }
  return false;
}

function start() {
  connect();
}
function stop() {
  stopped = true;
  if (ws) ws.close();
}

module.exports = { handle, start, stop, snapshot, restore, purgeHidden, _test: { discord, companions, sign, onVoiceState, onGuildCreate, canView } };
