// 1つずつ配っていたアプリ(おともカーソル、PopOut、Steamおとく)を、「skeliy's tools」へ入れ替えるための案内
//
//   今の更新は、skeliy's toolsが GitHub の release ブランチを直接見て行う。このサーバーは使わない。
//   ここに来るのは、まだ入れ替わっていない前のアプリだけ。前のアプリは GET /<アプリ>/live につないで
//   「new 版番号」を待ち、GET /<アプリ>/app で exe を取りに来る。そこで、skeliy's toolsの exe を渡す。
//
//   通信量を減らすため、exe の中身はここから送らず、GitHub の場所を教えるだけにする(302)。
//   1人あたりの送信は、案内と合わせて数百バイトになる。前のように exe をこのサーバーに預かることもしない。
//
//   同じ PC に前のアプリが2つ以上入っていても、受け取るのは1回だけにする。1つ目に案内したら、同じ IP の
//   ほかのアプリへの案内は少し待つ。その間に、skeliy's toolsがほかのアプリも取り込んで終わらせる。
//
//   アプリの側は、作者の署名が付いた、今より新しい番号の版だけを受け取る。渡す exe には、アプリごとの目印と
//   番号 60000(6.0.0)で署名してある。場所は app_release.json に書く(skeliys-tools の release.py が作る)。

const fs = require('fs');
const path = require('path');

const BEAT_MS = 50 * 1000;           // つながっていることを確かめる1文字を送る間隔(アプリは70秒待つと切る)
const LIFE_MS = 6 * 60 * 60 * 1000;  // 1本のつながりの長さ(切れたらアプリがつなぎ直す)
const HOLD_MS = 10 * 60 * 1000;      // 同じ IP のほかのアプリへの案内を待たせる時間
const RETELL_MS = 60 * 60 * 1000;    // うまく受け取れなかったアプリに、もう一度案内するまでの時間
const MAX_LISTENERS = 600;
const PER_IP = 12;

function load(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const files = {};
    for (const [k, v] of Object.entries(j.files || {})) if (/^https:\/\/raw\.githubusercontent\.com\/skeliy\//.test(v)) files[k] = v;
    return { version: Number(j.version) || 0, files };
  } catch (e) {
    return { version: 0, files: {} };
  }
}

function ipOf(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

function plain(res, status, text, more = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...more });
  res.end(text);
}

function create({ file = path.join(__dirname, 'app_release.json'), now = Date.now, beat = BEAT_MS } = {}) {
  const release = load(file);
  const listeners = new Set();       // { res, name, version, ip, until, toldAt }
  const told = new Map();            // ip -> { name, at } … 最後にどのアプリに案内したか

  // Windows の受け取りの部品は、次のかたまりが来るまで直前の行を渡さないことがあるので、すぐ後に空の行を続ける
  function say(l, text) {
    l.res.write(`${text}\n`);
    for (const ms of [40, 400]) setTimeout(() => { if (listeners.has(l)) l.res.write('\n'); }, ms).unref();
  }

  function tell(l) {
    if (!release.files[l.name] || release.version <= l.version) return;
    const t = now();
    if (l.toldAt && t - l.toldAt < RETELL_MS) return;
    const last = told.get(l.ip);
    if (last && last.name !== l.name && t - last.at < HOLD_MS) return;
    told.set(l.ip, { name: l.name, at: t });
    l.toldAt = t;
    say(l, `new ${release.version}`);
  }

  function tick() {
    const t = now();
    for (const l of listeners) {
      if (t > l.until) { l.res.end(); listeners.delete(l); continue; }
      l.res.write('\n');
      tell(l);
    }
    for (const [ip, x] of told) if (t - x.at > HOLD_MS) told.delete(ip);
  }
  setInterval(tick, beat).unref();

  function live(req, res, url, name) {
    const ip = ipOf(req);
    let same = 0;
    for (const l of listeners) if (l.ip === ip) same += 1;
    if (listeners.size >= MAX_LISTENERS || same >= PER_IP) { plain(res, 503, 'busy'); return; }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    const l = { res, name, version: Number(url.searchParams.get('v')) || 0, ip, until: now() + LIFE_MS * (0.8 + 0.4 * Math.random()), toldAt: 0 };
    listeners.add(l);
    res.on('close', () => listeners.delete(l));
    res.on('error', () => listeners.delete(l));
    res.write('\n');
    tell(l);
  }

  function handle(req, res, url) {
    const m = /^\/(otomo|popout|steamotoku)\/(live|app|version)$/.exec(url.pathname);
    if (!m) return false;
    const [, name, what] = m;
    if (what === 'live' && req.method === 'GET') live(req, res, url, name);
    else if (what === 'app' && req.method === 'GET') {
      if (release.files[name]) plain(res, 302, '', { Location: release.files[name] });
      else plain(res, 404, 'none');
    } else if (what === 'app' && req.method === 'PUT') { plain(res, 410, 'moved', { Connection: 'close' }); req.destroy(); }
    else if (what === 'version' && req.method === 'GET') plain(res, 200, String(release.files[name] ? release.version : 0));
    else plain(res, 405, 'method');
    return true;
  }

  return { handle, tick, told, listeners };
}

let one = null;
module.exports = { create, handle: (req, res, url) => (one || (one = create())).handle(req, res, url) };
