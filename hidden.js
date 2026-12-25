// 見せない人(持ち主の skeliy が決めた人)
//
// ここに入っている人は、曲の共有(部屋・招待・前に一緒に聴いた人)、Listen Together アプリ(通話・ゲームの通知)、
// ハブの表示のどこにも出さず、ほかの人からも見えないようにする。本人からの登録や参加も受け付けない。
//
// 見分け方:
//   - 名前 … 拡張機能・アプリ・Discord の名前。大文字小文字、全角半角、カタカナ/ひらがな、絵文字や記号の違いは無視して、
//            名前全体が同じ時だけ当てはまる(「はなび」などは当てはまらない)
//   - Discord の番号 … 名前を変えても見分けられるように。Discord のメンバー一覧で名前が当てはまった人も、ここに加わる
//   - 拡張機能・アプリの番号 … 一度見分けた拡張機能は、名前を変えても見えないまま(控え(backup.js)にも残す)
//
// 足したい時は、環境変数 HIDDEN_NAMES / HIDDEN_DISCORD_IDS に「,」区切りで書いても良い。
'use strict';

const DEFAULT_NAMES = ['はな', 'hana', 'ぎょどん', 'gyodon'];
const DEFAULT_DISCORD_IDS = ['1246773184758415441']; // ぎょどん

function norm(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60)) // カタカナ → ひらがな
    .replace(/[^\p{L}\p{N}]/gu, ''); // 絵文字・記号・空白は無視
}

const list = (v) =>
  String(v || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

const names = new Set([...DEFAULT_NAMES, ...list(process.env.HIDDEN_NAMES)].map(norm).filter(Boolean));
const discordIds = new Set([...DEFAULT_DISCORD_IDS, ...list(process.env.HIDDEN_DISCORD_IDS)]);
const clientIds = new Set(); // 拡張機能の番号(rooms.js)
const appIds = new Set(); // Listen Together アプリの番号(companions.js)

function isHiddenName(label) {
  const n = norm(label);
  return !!n && names.has(n);
}
function isHiddenDiscord(id) {
  return !!id && discordIds.has(String(id));
}
// Discord のメンバー(名前が当てはまれば、その番号も覚える)
function checkMember(m) {
  if (!m || !m.id) return false;
  if (discordIds.has(m.id)) return true;
  if (!m.bot && (isHiddenName(m.name) || isHiddenName(m.username) || isHiddenName(m.globalName))) {
    discordIds.add(m.id);
    return true;
  }
  return false;
}

function hideDiscord(id) {
  if (id) discordIds.add(String(id));
}
function hideClient(id) {
  if (id) clientIds.add(String(id));
}
function isHiddenClient(id) {
  return !!id && clientIds.has(String(id));
}
function hideApp(id) {
  if (id) appIds.add(String(id));
}
function isHiddenApp(id) {
  return !!id && appIds.has(String(id));
}

// ハブに出るウィンドウのタイトル(Discord の DM やチャンネル名)に名前が入っていたら、「Discord」だけにする
const TITLE_WORDS = () => Array.from(names).filter((n) => n.length >= 2);
function isDiscordWindow(exe, title) {
  return /^discord(canary|ptb)?(\.exe)?$/i.test(String(exe || '').trim()) || /\s[-–—]\s*Discord$/.test(String(title || ''));
}
function titleMentions(title) {
  const n = norm(title);
  if (!n) return false;
  return TITLE_WORDS().some((w) => n.includes(w));
}
function cleanTitle(exe, title) {
  if (typeof title !== 'string' || !title) return title;
  return isDiscordWindow(exe, title) && titleMentions(title) ? 'Discord' : title;
}

// 再起動しても忘れないように(backup.js)
function snapshot() {
  return { discord: Array.from(discordIds), clients: Array.from(clientIds), apps: Array.from(appIds) };
}
function restore(data) {
  if (!data || typeof data !== 'object') return;
  const ok = (x) => typeof x === 'string' && /^[A-Za-z0-9_.:-]{4,80}$/.test(x);
  for (const x of data.discord || []) if (ok(x)) discordIds.add(x);
  for (const x of data.clients || []) if (ok(x)) clientIds.add(x);
  for (const x of data.apps || []) if (ok(x)) appIds.add(x);
}

module.exports = { norm, isHiddenName, isHiddenDiscord, hideDiscord, checkMember, hideClient, isHiddenClient, hideApp, isHiddenApp, cleanTitle, snapshot, restore };
