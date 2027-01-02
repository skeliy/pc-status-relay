// 実行ファイル名とウィンドウのタイトルから、画面に出すアプリの名前を決める。
// public/hub.html の同じ名前の関数と同じ中身（skeliy's tools に出す短い状態に使う）。
'use strict';
const KNOWN = {
  searchhost: 'Windows（スタート・検索）', startmenuexperiencehost: 'Windows（スタート・検索）', shellexperiencehost: 'Windows（スタート・検索）',
  shellhost: 'Windows（スタート・検索）', lockapp: 'ロック画面', textinputhost: 'Windows（スタート・検索）', searchapp: 'Windows（スタート・検索）',
  explorer: 'エクスプローラー', taskmgr: 'タスクマネージャー', systemsettings: '設定', applicationframehost: null, 'windowsterminal': 'ターミナル',
  cmd: 'コマンドプロンプト', powershell: 'PowerShell', pwsh: 'PowerShell', conhost: 'コマンドプロンプト', openconsole: 'ターミナル',
  notepad: 'メモ帳', mspaint: 'ペイント', snippingtool: '切り取りツール', screenclippinghost: '切り取りツール', calculatorapp: '電卓',
  'microsoft.photos': 'フォト', photos: 'フォト', msedgewebview2: null, electron: null,
  chrome: 'Chrome', brave: 'Brave', msedge: 'Edge', firefox: 'Firefox', opera: 'Opera', opera_gx: 'Opera GX', arc: 'Arc', vivaldi: 'Vivaldi',
  discord: 'Discord', discordcanary: 'Discord', discordptb: 'Discord', spotify: 'Spotify', line: 'LINE', linecall: 'LINE',
  teams: 'Teams', 'ms-teams': 'Teams', zoom: 'Zoom', slack: 'Slack', telegram: 'Telegram', whatsapp: 'WhatsApp',
  winword: 'Word', excel: 'Excel', powerpnt: 'PowerPoint', onenote: 'OneNote', outlook: 'Outlook', olk: 'Outlook', acrobat: 'Acrobat', acrord32: 'Acrobat',
  code: 'VS Code', cursor: 'Cursor', devenv: 'Visual Studio', idea64: 'IntelliJ IDEA', pycharm64: 'PyCharm', 'android studio': 'Android Studio', studio64: 'Android Studio',
  claude: 'Claude', chatgpt: 'ChatGPT', obs64: 'OBS', vlc: 'VLC', 'notion': 'Notion', obsidian: 'Obsidian', figma: 'Figma',
  steam: 'Steam', steamwebhelper: 'Steam', epicgameslauncher: 'Epic Games', 'epicwebhelper': 'Epic Games', riotclientservices: 'Riot Client', riotclientux: 'Riot Client',
  'riot client': 'Riot Client', battle_net: 'Battle.net', 'battle.net': 'Battle.net', eadesktop: 'EA app', ubisoftconnect: 'Ubisoft Connect', overwolf: 'Overwolf',
  lghub: 'Logitech G HUB', 'nvidia app': 'NVIDIA', nvcontainer: 'NVIDIA', wootility: 'Wootility', playit: 'playit.gg', syncthing: 'Syncthing', tailscale: 'Tailscale', nordvpn: 'NordVPN',
  'valorant-win64-shipping': 'VALORANT', valorant: 'VALORANT', 'fortniteclient-win64-shipping': 'Fortnite', 'minecraft.windows': 'Minecraft', minecraft: 'Minecraft',
  'smalland-win64-shipping': 'Smalland', 'wayofthehunter-win64-shipping': 'Way of the Hunter', 'palworld-win64-shipping': 'Palworld',
  robloxplayerbeta: 'Roblox', genshinimpact: '原神', starrail: '崩壊：スターレイル', zenlesszonezero: 'ゼンレスゾーンゼロ', 'client-win64-shipping': null,
  leagueclientux: 'League of Legends', 'league of legends': 'League of Legends', leagueclient: 'League of Legends', r5apex: 'Apex Legends', r5apex_dx12: 'Apex Legends',
  cs2: 'Counter-Strike 2', overwatch: 'Overwatch 2', rocketleague: 'Rocket League', eldenring: 'ELDEN RING', 'osu!': 'osu!', osu: 'osu!', osulazer: 'osu!', 'whatsapp.root': 'WhatsApp',
  'among us': 'Among Us', terraria: 'Terraria', stardew_valley: 'Stardew Valley', 'stardew valley': 'Stardew Valley', rainbowsix: 'Rainbow Six Siege', destiny2: 'Destiny 2',
  pythonw: 'Python', python: 'Python', node: 'Node.js', 'lyrics overlay': '歌詞オーバーレイ', lyricsoverlay: '歌詞オーバーレイ'
};
const GENERIC = /^(client|game|launcher|app|main|start|bin|win64|win32|x64)$/i;
// タイトルの最後に付く「 - アプリ名」(Edge は「 - 個人 - Microsoft Edge」)を取る
const APP_TAIL = /\s[-–—]\s(?:(?:個人|Personal|職場|Work)\s[-–—]\s)?(Google Chrome|Brave|Microsoft\s?Edge|Mozilla Firefox|Firefox|Opera|Vivaldi|Arc|Discord|Visual Studio Code|Cursor|Notion|Obsidian|Spotify( Premium)?)$/;
function cleanTitle(t){
  if (!t) return '';
  let s = String(t).replace(/[​‎‏]/g, '').trim();
  s = s.replace(APP_TAIL, '').trim();
  return s;
}
function prettyBase(b){
  let s = b.replace(/[-_ ]?(Win64|WinGDK|Win32)?[-_ ]?Shipping$/i, '').replace(/[-_ ](x64|x86|DX11|DX12|BE|EAC)$/i, '').replace(/[-_]?(64|32)$/,'');
  s = s.replace(/[_]+/g, ' ').trim();
  if (!s || GENERIC.test(s)) return '';
  if (/^[A-Z0-9 ]+$/.test(s) && /[A-Z]{4,}/.test(s)) s = s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()); // SMALLAND -> Smalland
  else if (!/\s/.test(s) && /[a-z][A-Z]/.test(s)) s = s.replace(/([a-z])([A-Z])/g, '$1 $2');           // WayOfTheHunter -> Way Of The Hunter
  return s;
}
// 1つの状態(実行ファイル名・ウィンドウのタイトル)を、画面に出す名前にする
function appName(exe, title){
  const raw = String(exe || '').trim();
  const base = raw.replace(/\.exe$/i, '');
  const key = base.toLowerCase();
  const t = cleanTitle(title);
  if (key === 'javaw' || key === 'java') return /minecraft/i.test(title || '') ? 'Minecraft' : 'Java';
  if (Object.prototype.hasOwnProperty.call(KNOWN, key)) {
    const v = KNOWN[key];
    if (v) return v;
    return t && t.length <= 40 ? t : (key === 'applicationframehost' ? 'Windows のアプリ' : (prettyBase(base) || t || '不明'));
  }
  if (!base) return t || '不明';
  return prettyBase(base) || (t && t.length <= 40 ? t : base);
}
module.exports = { appName, cleanTitle };
