// このサーバー(Render)は、更新や再起動のたびに覚えていたことを全部忘れる(保存場所が無いため)。
// そこで、忘れると困る記録だけを暗号化して、持ち主(skeliy)の PC のエージェントに1分ごとに預ける。
// サーバーが起動し直したら、エージェントが預かっていた控えを送り返してきて、それで元に戻す。
//
//  預けるもの:
//   - 部屋ごとの「前に一緒に聴いたことのある人」の記録と、最後のホストの名前
//   - Listen Together アプリを入れた人の一覧(名前、だれなのかの割り当て、いつ入れたか)
//   - 予定の変更のお願い(ハブのペン)と、Claude が直した予定表(schedreq.js)
//   - ガチャの予定(gacha.js)
//   - 月ごとの再生記録(recap.js)。元は PC のブリッジにあるが、ブリッジが止まっている時のために預ける
//  暗号の鍵は OWNER_TOKEN から作るので、控えのファイルを見ても中身は読めない。
//  OWNER_TOKEN が設定されていない時は、この仕組みは使わない。
//
//  通信量: Render の無料枠は送信が月 5GB まで。控えを毎分まるごと送ると、それだけで月 4GB を超える。
//  そこで、中身を圧縮し、大事な記録が変わった時と、1時間に1回だけ送る(それ以外は「変わりなし」とだけ返す)。
'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const rooms = require('./rooms');
const companions = require('./companions');
const schedreq = require('./schedreq');
const gacha = require('./gacha');
const recap = require('./recap');

const OWNER_TOKEN = process.env.OWNER_TOKEN || '';
const KEY = OWNER_TOKEN ? crypto.createHash('sha256').update('pc-status-relay-backup:' + OWNER_TOKEN).digest() : null;
const MAX_BLOB = 2 * 1024 * 1024;
const MAX_JSON = 16 * 1024 * 1024;     // 圧縮を戻した後の上限
const RESEND_MS = 60 * 60 * 1000;      // 変わりが無くても、この間隔で送り直す(再生記録などはこれで追いつく)
const VOLATILE = new Set(['lastSeen', 'at', 'receivedAt']); // いつも変わる時刻。変わっても「変わった」とは数えない

let restored = false; // 起動してから、控えを受け取った(または「控えは無い」と言われた)か
let restoredAt = 0;
const sent = new Map(); // 受け取りに来た IP -> { mark, at } … 最後に渡した控え

function enabled() {
  return !!KEY;
}

function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const body = Buffer.concat([c.update(zlib.gzipSync(JSON.stringify(obj), { level: 9 })), c.final()]);
  return 'v2.' + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}

function open(blob) {
  // v1 = 圧縮なし(前の形)、v2 = 圧縮あり。PC に残っている前の形の控えも読めるようにしておく
  if (typeof blob !== 'string' || !/^v[12]\./.test(blob) || blob.length > MAX_BLOB) throw new Error('bad-blob');
  const buf = Buffer.from(blob.slice(3), 'base64url');
  if (buf.length < 29) throw new Error('bad-blob');
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  const body = Buffer.concat([d.update(buf.subarray(28)), d.final()]);
  return JSON.parse((blob.startsWith('v2.') ? zlib.gunzipSync(body, { maxOutputLength: MAX_JSON }) : body).toString('utf8'));
}

function current() {
  return { v: 1, at: Date.now(), rooms: rooms.snapshot(), companions: companions.snapshot(), schedreq: schedreq.snapshot(), recap: recap.snapshot(), gacha: gacha.snapshot() };
}

// 大事な記録(部屋、アプリを入れた人、予定のお願い)が変わったかを見分ける印。
// 再生記録(recap)は元が PC のブリッジにあり、しょっちゅう変わるので数えない
function markOf(obj) {
  const text = JSON.stringify([obj.rooms, obj.companions, obj.schedreq, obj.gacha && obj.gacha.updatedAt], (k, v) => (VOLATILE.has(k) && typeof v === 'number' ? undefined : v));
  return crypto.createHash('sha256').update(text).digest('base64url');
}

// GET: 今の控えを渡す。まだ受け取っていない間は、空っぽの控えで上書きされないように渡さない。
// 前に渡した時から変わっていなければ blob を付けない(エージェントは、持っている控えをそのまま残す)
function get(who = '', now = Date.now()) {
  if (!restored) return { restored: false };
  const obj = current();
  const mark = markOf(obj);
  const last = sent.get(who);
  if (last && last.mark === mark && now - last.at < RESEND_MS) return { restored: true, unchanged: true };
  for (const [k, v] of sent) if (now - v.at > 2 * RESEND_MS) sent.delete(k);
  sent.set(who, { mark, at: now });
  return { restored: true, blob: seal(obj) };
}

// POST: 預けていた控えを受け取って、今の記録に足す(今の方を優先)
function restore(blob) {
  if (blob == null) {
    restored = true;
    restoredAt = Date.now();
    return { ok: true, restored: true, companions: 0 };
  }
  let data;
  try {
    data = open(blob);
  } catch (e) {
    return { error: 'bad-blob', status: 400 };
  }
  rooms.restore(data && data.rooms);
  const n = companions.restore(data && data.companions);
  schedreq.restore(data && data.schedreq);
  gacha.restore(data && data.gacha);
  recap.restore(data && data.recap);
  restored = true;
  restoredAt = Date.now();
  return { ok: true, restored: true, companions: n, savedAt: data && data.at };
}

function handle(req, res, url, h) {
  if (url.pathname !== '/api/backup' && url.pathname !== '/api/backup/restore') return false;
  // 書き込み用の合言葉を持つエージェントだけ。OWNER_TOKEN が無ければ何も無いことにする
  if (!enabled() || !h.isWriteAuthorized(req)) {
    h.sendJson(res, 404, { error: 'not found' });
    return true;
  }
  if (url.pathname === '/api/backup' && req.method === 'GET') {
    h.sendJson(res, 200, get(String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim()));
    return true;
  }
  if (url.pathname === '/api/backup/restore' && req.method === 'POST') {
    h.readJsonBody(req, MAX_BLOB + 1024, (err, data) => {
      if (err) return h.sendJson(res, 400, { error: err.message });
      const r = restore(data ? data.blob : null);
      h.sendJson(res, r.status || 200, r);
    });
    return true;
  }
  h.sendJson(res, 405, { error: 'method' });
  return true;
}

module.exports = { handle, _test: { seal, open, get, restore, current, markOf, reset: () => { restored = false; sent.clear(); } } };
