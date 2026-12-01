// 月ごとの再生記録(Recap)。
//
// 持ち主(skeliy)の PC の Apple Music ブリッジ(apple-music-discord-presence)が、月ごとの集計を
// POST /api/recap で送ってくる(WRITE_TOKEN が必要)。ここではそれを覚えて、だれでも見られる
// /recap のページと GET /api/recap で返すだけ。
//
// このサーバーは再起動のたびに忘れるので、
//  - ブリッジが 15 分ごとに「今ある月と、その中身の版(version)」を GET /api/recap/months で確かめて、
//    無い月や古い月を送り直す(元の記録はいつも PC にある)
//  - backup.js の控えにも入れて、PC のブリッジが止まっている時でも元に戻せるようにする
'use strict';

const fs = require('fs');
const path = require('path');

const MAX_MONTHS = 60;
const MAX_BODY = 800 * 1024;
const MAX_LIST = 60;
const PAGE = path.join(__dirname, 'public', 'recap.html');

const months = new Map(); // 'YYYY-MM' -> { version, receivedAt, data }

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function str(v, n = 200) {
  return typeof v === 'string' ? v.slice(0, n) : '';
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// 画像は https の URL だけ(ページにそのまま入れるので)
function img(v) {
  return typeof v === 'string' && /^https:\/\/[^\s"'<>]{1,600}$/.test(v) ? v : null;
}

function list(v, map) {
  return Array.isArray(v) ? v.slice(0, MAX_LIST).map(map) : [];
}

// 送られてきた集計を、決まった形だけにして覚える
function clean(d) {
  if (!d || typeof d !== 'object') return null;
  const days = {};
  if (d.days && typeof d.days === 'object') {
    for (const [k, v] of Object.entries(d.days)) if (/^(0[1-9]|[12]\d|3[01])$/.test(k)) days[k] = Math.round(num(v));
  }
  const hours = Array.isArray(d.hours) && d.hours.length === 24 ? d.hours.map((v) => Math.round(num(v))) : null;
  return {
    totalSeconds: Math.round(num(d.totalSeconds)),
    totalPlays: Math.round(num(d.totalPlays)),
    uniqueSongs: Math.round(num(d.uniqueSongs)),
    uniqueArtists: Math.round(num(d.uniqueArtists)),
    updatedAt: str(d.updatedAt, 40) || null,
    tz: str(d.tz, 60) || null,
    songs: list(d.songs, (s) => ({ t: str(s && s.t), a: str(s && s.a), al: str(s && s.al), p: Math.round(num(s && s.p)), s: s && s.s != null ? Math.round(num(s.s)) : null, img: img(s && s.img) })),
    artists: list(d.artists, (a) => ({ n: str(a && a.n), p: Math.round(num(a && a.p)), s: Math.round(num(a && a.s)), img: img(a && a.img) })),
    albums: list(d.albums, (a) => ({ t: str(a && a.t), a: str(a && a.a), p: Math.round(num(a && a.p)), s: Math.round(num(a && a.s)), img: img(a && a.img) })),
    artistNames: Array.isArray(d.artistNames) ? d.artistNames.slice(0, 3000).map((n) => str(n)).filter(Boolean) : [],
    days: Object.keys(days).length ? days : null,
    hours: hours && hours.some((v) => v > 0) ? hours : null,
  };
}

function put(month, version, data, receivedAt) {
  months.set(month, { version: str(version, 64), receivedAt: receivedAt || Date.now(), data });
  if (months.size > MAX_MONTHS) {
    const oldest = Array.from(months.keys()).sort()[0];
    months.delete(oldest);
  }
}

function summaryList() {
  return Array.from(months.entries())
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([month, m]) => ({ month, version: m.version, updatedAt: m.data.updatedAt, totalSeconds: m.data.totalSeconds }));
}

// backup.js の控えに入れる / 控えから戻す(今ある月の方を優先)
function snapshot() {
  return Array.from(months.entries()).map(([month, m]) => ({ month, version: m.version, receivedAt: m.receivedAt, data: m.data }));
}

function restore(items) {
  if (!Array.isArray(items)) return 0;
  let n = 0;
  for (const it of items) {
    if (!it || !MONTH_RE.test(it.month) || months.has(it.month)) continue;
    const data = clean(it.data);
    if (!data) continue;
    put(it.month, it.version, data, it.receivedAt);
    n++;
  }
  return n;
}

function handle(req, res, url, h) {
  const p = url.pathname;
  if (p === '/recap' && req.method === 'GET') {
    fs.readFile(PAGE, 'utf8', (err, html) => (err ? h.sendPlain(res, 500, 'not found') : h.sendHtml(res, 200, html)));
    return true;
  }
  if (p === '/api/recap/months' && req.method === 'GET') {
    h.sendJson(res, 200, { months: summaryList() });
    return true;
  }
  if (p === '/api/recap' && req.method === 'GET') {
    const month = url.searchParams.get('month') || '';
    const m = months.get(month);
    if (!m) return h.sendJson(res, 404, { error: 'not found' }), true;
    h.sendJson(res, 200, { month, version: m.version, data: m.data });
    return true;
  }
  if (p === '/api/recap' && req.method === 'POST') {
    if (!h.isWriteAuthorized(req)) return h.sendJson(res, 401, { error: 'unauthorized' }), true;
    h.readJsonBody(req, MAX_BODY, (err, body) => {
      if (err) return h.sendJson(res, 400, { error: err.message });
      if (!body || !MONTH_RE.test(body.month || '')) return h.sendJson(res, 400, { error: 'bad month' });
      const data = clean(body.data);
      if (!data) return h.sendJson(res, 400, { error: 'bad data' });
      put(body.month, body.version, data);
      h.sendJson(res, 200, { ok: true, month: body.month, version: months.get(body.month).version });
    });
    return true;
  }
  return false;
}

module.exports = { handle, snapshot, restore, _test: { clean, months } };
