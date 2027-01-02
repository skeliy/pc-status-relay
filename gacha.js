// ガチャの予定（鳴潮・崩壊：スターレイル・Silver Palace・原神・プチプラネット）と、skeliy's tools に出す短いまとめ。
//
//  - Claude のスケジュールタスクが1日1回、各ゲームの今と次のガチャを調べて POST /api/claude/gacha に送る
//    （星5 / 最高レアのキャラだけ。プチプラネットは期間限定のガチャ）
//  - ハブの「ガチャ」の月のカレンダーは GET /api/gacha（閲覧用トークン）を読む
//  - skeliy's tools は GET /api/tools-summary を読む。PC Status の鍵（config.json の write_token）か閲覧用トークンで読める。
//    中身は skeliy ととろの今の様子と、今のガチャだけ（小さくしておく）
//  記録は backup.js で持ち主の PC に預けるので、サーバーが再起動しても消えない。
'use strict';

const { appName } = require('./appname');

// 並び順もこのとおり
const GAMES = [
  { id: 'wuwa', name: '鳴潮', short: '鳴潮', mark: '鳴', color: '#2fa7b8' },
  { id: 'hsr', name: '崩壊：スターレイル', short: 'スタレ', mark: '星', color: '#7b6cf0' },
  { id: 'sp', name: 'Silver Palace', short: 'Silver Palace', mark: 'S', color: '#8e9aaf' },
  { id: 'genshin', name: '原神', short: '原神', mark: '原', color: '#d9a23b' },
  { id: 'petit', name: 'プチプラネット', short: 'プチプラ', mark: 'プ', color: '#e98ab0' },
];
const IDS = GAMES.map((g) => g.id);
const KEEP_MS = 60 * 24 * 3600 * 1000; // 終わってから60日より前のものは忘れる

let data = { banners: [], updatedAt: 0 };

function clean(b) {
  if (!b || !IDS.includes(b.game)) return null;
  const start = Date.parse(b.start), end = Date.parse(b.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const str = (v, n) => String(v == null ? '' : v).slice(0, n);
  const chars = (Array.isArray(b.chars) ? b.chars : []).slice(0, 4).map((c) => ({
    name: str(c && c.name, 40),
    icon: /^https:\/\//.test(String(c && c.icon || '')) ? str(c.icon, 400) : '',
  })).filter((c) => c.name);
  return { game: b.game, title: str(b.title, 60), kind: b.kind === 'outfit' ? 'outfit' : 'char', start, end, chars, note: str(b.note, 80) };
}
function prune() { const cut = Date.now() - KEEP_MS; data.banners = data.banners.filter((b) => b.end >= cut); }
function setAll(list) {
  const out = (Array.isArray(list) ? list : []).map(clean).filter(Boolean).sort((a, b) => a.start - b.start || IDS.indexOf(a.game) - IDS.indexOf(b.game));
  data = { banners: out, updatedAt: Date.now() };
  prune();
  return out.length;
}

/* ---------- skeliy と とろ の今の様子 ---------- */
const NOWTXT = { class: '授業中', test: 'テスト中', study: '勉強中', gym: '筋トレ中', meal: 'ご飯中', busy: '用事中', move: '移動中', brk: '休み時間', free: '自由時間', sleep: '寝ています' };
function personOf(label) { const s = String(label || '').toLowerCase(); if (s.includes('skeliy')) return 'skeliy'; if (s.includes('toro') || s.includes('とろ')) return 'toro'; return null; }
function localNow(tz) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const g = (t) => p.find((x) => x.type === t).value; let h = +g('hour'); if (h === 24) h = 0;
  return { date: g('year') + '-' + g('month') + '-' + g('day'), min: h * 60 + +g('minute') };
}
function planNow(S) {
  if (!S || !S.data) return '';
  const L = localNow(S.tz || 'UTC');
  const seg = (S.data[L.date] || []).find((x) => x[0] <= L.min && L.min < x[1]);
  if (seg) return seg[2] === 'class' && seg[3] ? seg[3] + '中' : (seg[3] && seg[2] !== 'free' ? seg[3] : NOWTXT[seg[2]] || '');
  return '';
}
function people(status, schedule) {
  const pcs = (status && status.pcs) || {};
  const out = [];
  for (const who of ['skeliy', 'toro']) {
    const id = Object.keys(pcs).find((k) => personOf(pcs[k].label) === who);
    const s = id ? pcs[id] : null;
    const plan = planNow(schedule && schedule[who]);
    let dot = 'off', text;
    if (s && s.online) {
      if (s.isCustom) { dot = 'custom'; text = s.status || 'カスタム'; }
      else if (s.isAfk) { dot = 'afk'; text = 'AFK'; }
      else { dot = 'on'; text = appName(s.processName, s.status); }
    } else text = plan || 'オフライン';
    out.push({ who, name: who === 'toro' ? 'とろ' : 'skeliy', dot, text: String(text).slice(0, 40), plan: s && s.online ? plan : '' });
  }
  return out;
}
function nowBanners() {
  const t = Date.now();
  return GAMES.map((g) => {
    const cur = data.banners.filter((b) => b.game === g.id && b.start <= t && t < b.end);
    const next = data.banners.filter((b) => b.game === g.id && b.start > t).sort((a, b) => a.start - b.start)[0];
    return { game: g.id, name: g.name, short: g.short, mark: g.mark, color: g.color,
      now: cur.map((b) => ({ title: b.title, end: b.end, chars: b.chars })), next: next ? next.start : null };
  });
}

function snapshot() { prune(); return data; }
function restore(d) { if (d && Array.isArray(d.banners) && (d.updatedAt || 0) > (data.updatedAt || 0)) { data = { banners: d.banners.map((b) => clean({ ...b, start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString() })).filter(Boolean), updatedAt: d.updatedAt }; } }

function handle(req, res, url, h) {
  const p = url.pathname;
  if (p === '/api/gacha' && req.method === 'GET') {
    if (!h.isViewAuthorized(req, url)) { h.sendJson(res, 401, { error: 'unauthorized' }); return true; }
    prune();
    h.sendJson(res, 200, { games: GAMES, banners: data.banners, updatedAt: data.updatedAt, now: Date.now() });
    return true;
  }
  if (p === '/api/tools-summary' && req.method === 'GET') {
    if (!h.isWriteAuthorized(req) && !h.isViewAuthorized(req, url)) { h.sendJson(res, 401, { error: 'unauthorized' }); return true; }
    const sched = h.getSchedule();
    h.sendJson(res, 200, { at: Date.now(), people: people(h.getStatus(), sched), gacha: nowBanners(), updatedAt: data.updatedAt });
    return true;
  }
  if (p === '/api/claude/gacha' && req.method === 'POST') {
    if (!h.isClaude(req)) { h.sendJson(res, 404, { error: 'not found' }); return true; }
    h.readJsonBody(req, 512 * 1024, (err, body) => {
      if (err) return h.sendJson(res, 400, { error: err.message });
      const n = setAll(body && body.banners);
      h.sendJson(res, 200, { ok: true, banners: n, updatedAt: data.updatedAt });
    });
    return true;
  }
  if (p === '/api/claude/gacha' && req.method === 'GET') {
    if (!h.isClaude(req)) { h.sendJson(res, 404, { error: 'not found' }); return true; }
    h.sendJson(res, 200, { games: GAMES, banners: data.banners.map((b) => ({ ...b, start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString() })), updatedAt: data.updatedAt });
    return true;
  }
  return false;
}

module.exports = { handle, snapshot, restore, GAMES, _test: { setAll, people, nowBanners, planNow } };
