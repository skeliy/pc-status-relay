// 配ったアプリの自動更新(おともカーソル、PopOut)
//
//   配ったアプリは GET /<アプリ>/live につなぎっぱなしにして、新しい版の知らせを待つ。
//   作者の PC で新しい版が動き始めると、このサーバーがまだ持っていないので「send」と頼み、
//   アプリが自分の exe を PUT /<アプリ>/app で届ける。届いたらすぐ、待っている全員に「new 版番号」と知らせる。
//   受け取った側は GET /<アプリ>/app で取りに来る。
//
//   合言葉は使わない。exe の末尾の署名(作者だけが持つ鍵)が正しく、今より新しい版だけを受け取るので、
//   だれが届けても中身は作者のもの。アプリの側でも、もう一度同じ署名を確かめてから入れ替える。
//   署名の目印はアプリごとに違うので、別のアプリの exe が紛れ込むことはない。
//   メモリにだけ置く。再起動で消えても、最新の版を動かしているだれかのアプリがまた届ける。
//
//   アプリを増やす時は、いちばん下の APPS に、名前と8文字の目印を足す。

const crypto = require('crypto');

const KEY = crypto.createPublicKey(process.env.OTOMO_PUBLIC_KEY || `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEchUSLHXdhqX3oFKC3QSD3khhm+tJ
5LDf1QXBuOx9MCZVevnLYfQ0TSsiy0PVbj1Rp4xM0aoPeMp9KKlu/NVeoQ==
-----END PUBLIC KEY-----`);
const TAIL = 8 + 4 + 64;
const MAX_SIZE = 8 * 1024 * 1024;
const BEAT_MS = 25 * 1000;           // つながっていることを確かめる1文字を送る間隔
const LIFE_MS = 45 * 60 * 1000;      // 1本のつながりの長さ(切れたらアプリがつなぎ直す)
const MAX_LISTENERS = 600;
const PER_IP = 12;
const ASK_MS = 20 * 1000;            // 「send」と頼んだら、次の人に頼むまで待つ時間
const DOWNLOADS_PER_HOUR = 20;       // 同じ IP から

function ipOf(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

function plain(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function channel(name, mark) {
  const magic = Buffer.from(mark);
  let app = { version: 0, data: null };
  let askedAt = 0;
  let receiving = 0;
  const listeners = new Set();         // { res, version, ip, until }
  const downloads = new Map();         // ip -> [時刻]

  function versionOf(buf) {
    if (buf.length < 1024 + TAIL || buf.length > MAX_SIZE || buf[0] !== 0x4d || buf[1] !== 0x5a) return 0;
    const at = buf.length - TAIL;
    if (!buf.subarray(at, at + 8).equals(magic)) return 0;
    const ok = crypto.verify('sha256', buf.subarray(0, buf.length - 64), { key: KEY, dsaEncoding: 'ieee-p1363' }, buf.subarray(buf.length - 64));
    return ok ? buf.readUInt32LE(at + 8) : 0;
  }

  // 知らせの1行。Windows の受け取りの部品は、次のかたまりが来るまで直前の行を渡さないことがあるので、すぐ後に空の行を続ける
  function say(l, text) {
    l.res.write(`${text}\n`);
    for (const ms of [40, 400]) setTimeout(() => { if (listeners.has(l)) l.res.write('\n'); }, ms);
  }

  // この人の版を見て、必要なことを1行だけ伝える
  function tell(l) {
    if (app.version > l.version) say(l, `new ${app.version}`);
    else if (app.version < l.version && Date.now() - askedAt > ASK_MS) { askedAt = Date.now(); say(l, 'send'); }
  }

  setInterval(() => {
    const now = Date.now();
    for (const l of listeners) {
      if (now > l.until) { l.res.end(); listeners.delete(l); continue; }
      l.res.write('\n');
      if (app.version < l.version) tell(l);
    }
    for (const [ip, list] of downloads) if (!list.some((t) => now - t < 3600e3)) downloads.delete(ip);
  }, BEAT_MS).unref();

  function live(req, res, url) {
    const version = Number(url.searchParams.get('v')) || 0;
    const ip = ipOf(req);
    let same = 0;
    for (const l of listeners) if (l.ip === ip) same += 1;
    if (listeners.size >= MAX_LISTENERS || same >= PER_IP) { plain(res, 503, 'busy'); return; }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    const l = { res, version, ip, until: Date.now() + LIFE_MS * (0.8 + 0.4 * Math.random()) };
    listeners.add(l);
    res.on('close', () => listeners.delete(l));
    res.on('error', () => listeners.delete(l));
    res.write('\n');
    tell(l);
  }

  function receive(req, res) {
    const size = Number(req.headers['content-length']) || 0;
    if (size < 1024 || size > MAX_SIZE || receiving >= 2) { req.resume(); plain(res, 413, 'no'); return; }
    receiving += 1;
    const parts = [];
    let got = 0;
    let over = false;
    const done = () => { if (!over) { over = true; receiving -= 1; clearTimeout(timer); } };
    const timer = setTimeout(() => req.destroy(), 60 * 1000);
    req.on('data', (c) => { got += c.length; if (got > size) req.destroy(); else parts.push(c); });
    req.on('close', done);
    req.on('error', done);
    req.on('end', () => {
      done();
      const data = Buffer.concat(parts);
      const version = versionOf(data);
      if (!version) { plain(res, 403, 'bad signature'); return; }
      if (version > app.version) {
        app = { version, data };
        askedAt = 0;
        console.log(`${name}: version ${version} (${data.length} bytes), ${listeners.size} listening`);
        for (const l of listeners) if (l.version < version) tell(l);
      }
      plain(res, 200, String(app.version));
    });
  }

  function give(req, res) {
    if (!app.data) { plain(res, 404, 'none'); return; }
    const ip = ipOf(req);
    const list = (downloads.get(ip) || []).filter((t) => Date.now() - t < 3600e3);
    if (list.length >= DOWNLOADS_PER_HOUR) { plain(res, 429, 'later'); return; }
    list.push(Date.now());
    downloads.set(ip, list);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': app.data.length, 'Cache-Control': 'no-store, no-transform' });
    res.end(app.data);
  }

  function handle(req, res, url) {
    if (url.pathname === `/${name}/live` && req.method === 'GET') { live(req, res, url); return true; }
    if (url.pathname === `/${name}/app` && req.method === 'PUT') { receive(req, res); return true; }
    if (url.pathname === `/${name}/app` && req.method === 'GET') { give(req, res); return true; }
    if (url.pathname === `/${name}/version` && req.method === 'GET') { plain(res, 200, String(app.version)); return true; }
    return false;
  }

  return { handle, versionOf };
}

const APPS = [channel('otomo', 'OTOMOSG1'), channel('popout', 'POPOUTS1')];

module.exports = { handle: (req, res, url) => APPS.some((a) => a.handle(req, res, url)) };
