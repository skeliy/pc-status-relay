// 予定の変更のお願い(ハブの「とろ の予定」の横のペンから送る)を受け取って、Claude に渡す係。
//
//  流れ:
//   1. とろ(など)がハブのペンを押して「来週の水曜5限に授業が増えた」のように書いて送る
//      → POST /api/sched-requests (閲覧用トークン)
//   2. 届いたらすぐ Claude(skeliy のスケジュールタスク)を API トリガーで動かす(ROUTINE_FIRE_URL / ROUTINE_FIRE_TOKEN)。
//      Claude が取りに来る
//      → GET /api/claude/sched (Claude 用の鍵)
//   3. Claude が予定表を直して、その人の予定を丸ごと送り返す → POST /api/claude/schedule-person
//      分からないところがあれば質問を返す → POST /api/claude/sched-requests/<id> {status:"question", reply}
//      ハブのペンの所に質問が出て、そこで答えると、その答えも次の回に Claude に届く
//
//  Claude 用の鍵そのものはここには書かない(公開リポジトリなので)。鍵の SHA-256 だけを置く。
//  記録は backup.js で持ち主の PC に預けるので、サーバーが再起動しても消えない(添付の画像だけはメモリーにしか置かない)。
//  画像: POST の images に data:URL で4枚まで。Claude は GET /api/claude/sched-image/<id>/<番号> で取る。
'use strict';

const crypto = require('crypto');

const CLAUDE_KEY_SHA256 = process.env.CLAUDE_KEY_SHA256 || '828881361ad97ec056239fee534e66e6ecee567dcf1f34d65eb8fb0fde941943';
const PEOPLE = ['toro', 'skeliy'];     // ペンから予定を変えられる人
const MAX_TEXT = 500;
const MAX_KEEP = 200;                  // 覚えておくお願いの数
const KEEP_MS = 45 * 24 * 3600 * 1000; // 45日より古いものは忘れる
const MAX_OPEN = 20;                   // まだ片付いていないお願いの上限(いたずら対策)
const STATUSES = ['new', 'seen', 'question', 'done', 'rejected'];

// お願いが届いたら、Claude のスケジュールタスクをすぐに動かす(API トリガー)。
// claude.ai/code/routines でそのタスクに API トリガーを足して作った URL とトークンを、Render の環境変数に入れる
const FIRE_URL = process.env.ROUTINE_FIRE_URL || '';
const FIRE_TOKEN = process.env.ROUTINE_FIRE_TOKEN || '';
const FIRE_WAIT_MS = 20 * 1000;      // 続けて送られたお願いをまとめるために少し待つ
const FIRE_GAP_MS = 5 * 60 * 1000;   // 1回動かしたら、次は5分あける(動いている途中で二重に動かさない)
let fireTimer = null;
let lastFireAt = 0;
let lastFire = null;                 // {at, ok, status}

function autoFire() { return !!(FIRE_URL && FIRE_TOKEN); }

function scheduleFire() {
  if (!autoFire() || fireTimer) return;
  const wait = Math.max(FIRE_WAIT_MS, lastFireAt + FIRE_GAP_MS - Date.now());
  fireTimer = setTimeout(doFire, wait);
}

async function doFire() {
  fireTimer = null;
  if (!requests.some((r) => r.status === 'new')) return;
  lastFireAt = Date.now();
  try {
    const r = await fetch(FIRE_URL, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + FIRE_TOKEN, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'experimental-cc-routine-2026-04-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'ハブのペンから新しいお願いが届きました。' }),
      signal: AbortSignal.timeout(30000),
    });
    lastFire = { at: lastFireAt, ok: r.ok, status: r.status };
    if (!r.ok) console.warn('[schedreq] タスクを動かせませんでした:', r.status, (await r.text().catch(() => '')).slice(0, 300));
  } catch (e) {
    lastFire = { at: lastFireAt, ok: false, status: String(e && e.message || e) };
    console.warn('[schedreq] タスクを動かせませんでした:', e && e.message);
  }
}

let requests = [];          // {id, person, text, replyTo, at, status, reply, repliedAt}
// 添付の画像(時間割の写真など)。大きいので記録(バックアップ)には入れず、メモリーにだけ置く。
// Claude はお願いが届いて数分で読みに来るので、それまで残っていれば足りる
const MAX_IMAGES = 4;                       // 1つのお願いに付けられる枚数
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;    // 1枚の上限(ハブ側で縮めてから送る)
const MAX_IMAGE_TOTAL = 60 * 1024 * 1024;   // 全部でこれを超えたら古いものから忘れる
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const images = new Map();                   // request id -> [{type, buf}]
function imageTotal() { let n = 0; images.forEach((l) => l.forEach((x) => { n += x.buf.length; })); return n; }
function trimImages() {
  while (imageTotal() > MAX_IMAGE_TOTAL && images.size) images.delete(images.keys().next().value);
}
function parseImages(list) {
  if (list == null) return { ok: true, list: [] };
  if (!Array.isArray(list) || list.length > MAX_IMAGES) return { error: 'images' };
  const out = [];
  for (const u of list) {
    const m = /^data:(image\/[a-z+]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(u || ''));
    if (!m || !IMAGE_TYPES.includes(m[1])) return { error: 'image-type' };
    const buf = Buffer.from(m[2], 'base64');
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) return { error: 'image-size' };
    out.push({ type: m[1], buf });
  }
  return { ok: true, list: out };
}
const personData = {};      // Claude が送ってきた、その人の予定表まるごと({tz,data,allday,range})
let personAt = {};

function isClaude(req) {
  const k = String(req.headers['x-claude-key'] || '');
  if (!k || !CLAUDE_KEY_SHA256) return false;
  const h = crypto.createHash('sha256').update(k).digest('hex');
  return h.length === CLAUDE_KEY_SHA256.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(CLAUDE_KEY_SHA256));
}

function prune() {
  const cut = Date.now() - KEEP_MS;
  requests = requests.filter((r) => r.at >= cut).slice(-MAX_KEEP);
  const keep = new Set(requests.map((r) => r.id));
  images.forEach((_, id) => { if (!keep.has(id)) images.delete(id); });
}

function publicView(r) {
  const imgs = images.get(r.id);
  return { id: r.id, person: r.person, text: r.text, replyTo: r.replyTo || null, at: r.at, status: r.status, reply: r.reply || '', repliedAt: r.repliedAt || null, images: r.images || 0, imagesKept: imgs ? imgs.length : 0 };
}

function create(body) {
  const person = String((body && body.person) || '');
  const text = String((body && body.text) || '').replace(/\r\n?/g, '\n').trim();
  const replyTo = body && body.replyTo ? String(body.replyTo) : null;
  if (!PEOPLE.includes(person)) return { status: 400, error: 'person' };
  const imgs = parseImages(body && body.images);
  if (imgs.error) return { status: 400, error: imgs.error };
  if (!text && !imgs.list.length) return { status: 400, error: 'empty' };
  if (text.length > MAX_TEXT) return { status: 400, error: 'too-long' };
  if (replyTo && !requests.some((r) => r.id === replyTo)) return { status: 400, error: 'reply-to' };
  prune();
  if (requests.filter((r) => r.status === 'new' || r.status === 'seen').length >= MAX_OPEN) return { status: 429, error: 'too-many' };
  const r = { id: crypto.randomBytes(6).toString('hex'), person, text, replyTo, at: Date.now(), status: 'new', reply: '', repliedAt: null, images: imgs.list.length };
  requests.push(r);
  if (imgs.list.length) { images.set(r.id, imgs.list); trimImages(); }
  // 質問に答えたら、その質問は「答えた」扱いにする(Claude は答えの方を見て、元のお願いと合わせて考える)
  if (replyTo) {
    const q = requests.find((x) => x.id === replyTo);
    if (q && q.status === 'question') q.answered = true;
  }
  scheduleFire();
  return { ok: true, autoFire: autoFire(), request: publicView(r) };
}

function update(id, body) {
  const r = requests.find((x) => x.id === id);
  if (!r) return { status: 404, error: 'not found' };
  const st = String((body && body.status) || '');
  if (!STATUSES.includes(st)) return { status: 400, error: 'status' };
  r.status = st;
  if (body.reply != null) r.reply = String(body.reply).slice(0, 1000);
  r.repliedAt = Date.now();
  return { ok: true, request: publicView(r) };
}

// GET /api/schedule で返す予定表に、Claude が直した人の分を重ねる
function mergeSchedule(schedule) {
  const names = Object.keys(personData);
  if (!names.length) return schedule;
  const out = Object.assign({}, schedule || {});
  names.forEach((k) => { out[k] = personData[k]; });
  return out;
}

function snapshot() {
  prune();
  return { requests, personData, personAt };
}

function restore(d) {
  if (!d || typeof d !== 'object') return;
  if (Array.isArray(d.requests)) {
    const have = new Set(requests.map((r) => r.id));
    d.requests.forEach((r) => { if (r && r.id && !have.has(r.id)) requests.push(r); });
    requests.sort((a, b) => a.at - b.at);
    prune();
  }
  if (d.personData && typeof d.personData === 'object') {
    Object.keys(d.personData).forEach((k) => {
      const at = (d.personAt && d.personAt[k]) || 0;
      if (!personData[k] || (personAt[k] || 0) < at) { personData[k] = d.personData[k]; personAt[k] = at; }
    });
  }
}

function sendImage(res, id, n, h) {
  const l = images.get(id);
  const x = l && l[n];
  if (!x) { h.sendJson(res, 404, { error: 'not found' }); return; }
  res.writeHead(200, { 'Content-Type': x.type, 'Content-Length': x.buf.length, 'Cache-Control': 'private, max-age=86400' });
  res.end(x.buf);
}

function handle(req, res, url, h) {
  const p = url.pathname;
  if (p === '/api/sched-requests') {
    if (!h.isViewAuthorized(req, url)) { h.sendJson(res, 401, { error: 'unauthorized' }); return true; }
    if (req.method === 'GET') {
      prune();
      h.sendJson(res, 200, { autoFire: autoFire(), requests: requests.slice(-60).map(publicView) });
      return true;
    }
    if (req.method === 'POST') {
      h.readJsonBody(req, 18 * 1024 * 1024, (err, body) => {
        if (err) return h.sendJson(res, 400, { error: err.message });
        const r = create(body);
        h.sendJson(res, r.status || 200, r);
      });
      return true;
    }
    h.sendJson(res, 405, { error: 'method' });
    return true;
  }
  // 添付画像を見る(ハブのペンの画面の小さな画像用、閲覧用トークン)
  const vm = p.match(/^\/api\/sched-image\/([0-9a-f]{12})\/(\d)$/);
  if (vm && req.method === 'GET') {
    if (!h.isViewAuthorized(req, url)) { h.sendJson(res, 401, { error: 'unauthorized' }); return true; }
    sendImage(res, vm[1], Number(vm[2]), h);
    return true;
  }
  if (!p.startsWith('/api/claude/')) return false;
  if (!isClaude(req)) { h.sendJson(res, 404, { error: 'not found' }); return true; }
  if (p === '/api/claude/sched' && req.method === 'GET') {
    prune();
    const sched = h.getSchedule();
    h.sendJson(res, 200, { now: Date.now(), requests: requests.map((r) => Object.assign(publicView(r), { answered: !!r.answered })), schedule: mergeSchedule(sched.schedule), pcScheduleAt: sched.updatedAt, personAt, lastFire });
    return true;
  }
  const m = p.match(/^\/api\/claude\/sched-requests\/([0-9a-f]{12})$/);
  if (m && req.method === 'POST') {
    h.readJsonBody(req, 8 * 1024, (err, body) => {
      if (err) return h.sendJson(res, 400, { error: err.message });
      const r = update(m[1], body || {});
      h.sendJson(res, r.status || 200, r);
    });
    return true;
  }
  const im = p.match(/^\/api\/claude\/sched-image\/([0-9a-f]{12})\/(\d)$/);
  if (im && req.method === 'GET') { sendImage(res, im[1], Number(im[2]), h); return true; }
  if (p === '/api/claude/schedule-person' && req.method === 'POST') {
    h.readJsonBody(req, 1024 * 1024, (err, body) => {
      if (err) return h.sendJson(res, 400, { error: err.message });
      const person = String((body && body.person) || '');
      const d = body && body.data;
      if (!PEOPLE.includes(person) || !d || typeof d !== 'object' || typeof d.data !== 'object' || typeof d.tz !== 'string') return h.sendJson(res, 400, { error: 'bad data' });
      personData[person] = d;
      personAt[person] = Date.now();
      h.sendJson(res, 200, { ok: true, at: personAt[person] });
    });
    return true;
  }
  h.sendJson(res, 405, { error: 'method' });
  return true;
}

module.exports = { handle, mergeSchedule, snapshot, restore, isClaude, _test: { create, update, isClaude, reset: () => { requests = []; Object.keys(personData).forEach((k) => delete personData[k]); personAt = {}; } } };
