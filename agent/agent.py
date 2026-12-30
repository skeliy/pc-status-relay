# -*- coding: utf-8 -*-
"""
PC status agent (Windows専用)

このスクリプトをステータスを共有したいPC(友達のPCや自分のPC)で常駐実行します。
定期的に「今フォアグラウンドで開いているウィンドウ」と「最後に入力があってからの秒数」を調べ、
中継サーバー(relay-server)へ送信します。

また、このPC上で http://127.0.0.1:<local_ui_port>/ を開くと、
「お風呂中」「準備中」のようなカスタムステータスを分数指定で設定できます
(設定した時間が経過すると自動的に元の自動検出表示に戻ります)。

さらに、Apple Music・Spotify・YouTube Music(ブラウザ版)で友達と同じ曲を同時に聴く「一緒に聴く」機能があります
(music_sync.py / popup.py / extension フォルダ。使い方は README.md)。

必要なライブラリのインストール:
    pip install -r requirements.txt
    (必須: pywin32 psutil requests / トレイアイコンを使う場合だけ: pystray Pillow)

初回起動時、同じフォルダに config.json が無ければテンプレートを自動生成して終了します。
config.json を開いて設定値を書き換えてから、もう一度実行してください。

設定値(SERVER_URLやWRITE_TOKENなど)を config.json に外出ししているのは、
agent.py 自体をアップデートしたときに設定をやり直さずに済むようにするためです。
新しい agent.py / status_logic.py / local_status_server.py に差し替えても、
config.json はそのまま使い続けられます。
"""

import json
import os
import subprocess
import sys
import threading
import time

try:
    import requests
    import win32gui
    import win32process
    import win32api
    import psutil
except ImportError as e:
    print("必要なライブラリが不足しています。次のコマンドを実行してください:")
    print("    pip install -r requirements.txt")
    print(f"詳細: {e}")
    sys.exit(1)

from status_logic import StatusOverride, StatusTracker, compute_status_fields, tracking_key_for
from local_status_server import start_local_ui_server

# tray_icon / music_sync / popup は、自動アップデートで後から届くファイルなので、
# ここではまだ読み込まない(無くても起動できるように、main_loop の中で読み込む)。


SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(SCRIPT_DIR, "config.json")

DEFAULT_CONFIG = {
    "server_url": "https://your-relay-server.example.com/api/status",
    "write_token": "CHANGE_ME_TO_A_LONG_RANDOM_SECRET",
    "pc_id": "pc1",
    "pc_label": "Toroのパソコン",
    "post_interval_sec": 8,
    "afk_threshold_sec": 60,
    "request_timeout_sec": 5,
    "local_ui_port": 8787,
    "auto_update_enabled": True,
    "update_base_url": "https://raw.githubusercontent.com/USERNAME/REPO/main/agent",
    "show_tray_icon": False,
    "dashboard_url": "",
    "music_enabled": True,
    "music_hotkey": "ctrl+alt+m",
    "music_sound": "notify.wav",
    "listen_room": "",
    "listen_password": "",
    "music_service": "",
    "update_check_interval_min": 30,
}


def load_or_create_config():
    if not os.path.exists(CONFIG_PATH):
        with open(CONFIG_PATH, "w", encoding="utf-8") as f:
            json.dump(DEFAULT_CONFIG, f, ensure_ascii=False, indent=2)
        print(f"config.json が無かったので雛形を作成しました: {CONFIG_PATH}")
        print("中身を編集してから、もう一度 python agent.py を実行してください。")
        sys.exit(0)

    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        config = json.load(f)

    # 将来config.jsonに新しい項目が増えても、無ければデフォルト値で補う
    merged = dict(DEFAULT_CONFIG)
    merged.update(config)
    return merged


# ---------------------------------------------------------------------------
# 自動アップデート
# ---------------------------------------------------------------------------
# update_base_url(GitHubの agent フォルダ)にある VERSION が手元と違うか、FILES に書かれた
# ファイルが手元に無ければ、FILES のファイルを全部ダウンロードして入れ替え、再起動する。
#
# 以前の updater.py は決まった3つのファイルしか取りに行かなかったので、新しいファイルを
# 増やしても友達のPCに届かなかった。この agent.py はその3つに含まれるので、古いバージョンから
# でも「まず agent.py が新しくなる → 新しい agent.py が残りのファイルを全部取ってくる」という
# 2段階で、最新の状態までたどり着ける。config.json には一切触らない。
VERSION_PATH = os.path.join(SCRIPT_DIR, "VERSION")
PLACEHOLDER_MARKER = "USERNAME/REPO"


def _read_local_version():
    try:
        with open(VERSION_PATH, "r", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return "0.0.0"


def _version_tuple(v):
    parts = []
    for x in str(v).strip().split("."):
        try:
            parts.append(int(x))
        except ValueError:
            parts.append(0)
    return tuple(parts)


def _safe_relative_path(name):
    """FILES に書かれたパスが、agent フォルダの中を指しているか確かめる(変な場所に書き込まないため)。"""
    norm = os.path.normpath(name.replace("/", os.sep))
    if os.path.isabs(norm) or norm.startswith("..") or os.path.basename(norm).lower() == "config.json":
        return None
    return norm


# 更新で再起動する直前に呼ぶ処理(main_loop が入れる)。カスタムステータスや曲の共有を次に引き継ぐ
RESTART_STATE_PATH = os.path.join(SCRIPT_DIR, "restart_state.json")
RESTART_STATE_MAX_AGE_SEC = 120
_before_restart = None
_update_lock = threading.Lock()


def save_restart_state(override, tracker, music):
    active, text, remaining = override.snapshot()
    state = {
        "savedAt": time.time(),
        "custom": {"text": text, "until": time.time() + remaining} if active else None,
        "tracker": tracker.export_state(),
        "music": music.export_state() if music is not None else None,
    }
    with open(RESTART_STATE_PATH, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False)


def take_restart_state():
    """直前の再起動で残した状態を読んで、ファイルは消す。無い・古い・壊れている時は空。"""
    try:
        with open(RESTART_STATE_PATH, "r", encoding="utf-8") as f:
            state = json.load(f)
    except FileNotFoundError:
        return {}
    except Exception as e:
        print(f"[再起動] 前の状態を読めませんでした: {e}")
        state = {}
    try:
        os.remove(RESTART_STATE_PATH)
    except OSError:
        pass
    if not isinstance(state, dict) or not 0 <= time.time() - state.get("savedAt", 0) < RESTART_STATE_MAX_AGE_SEC:
        return {}
    return state


def restart_self():
    """このプログラムをもう一度起動し直して、今のプロセスは終わる。"""
    if _before_restart is not None:
        try:
            _before_restart()
        except Exception as e:
            print(f"[再起動] 状態を引き継げませんでした: {e}")
    args = [sys.executable, os.path.abspath(__file__)] + sys.argv[1:]
    subprocess.Popen(args, cwd=SCRIPT_DIR)
    os._exit(0)


def self_update(config, relay=None):
    """新しいバージョンがあれば入れ替えて再起動する(その時は戻ってこない)。

    relay に中継サーバーのURLを渡すと、GitHub の代わりにそこからファイルを取る。
    GitHub の raw は更新が見えるまで数分かかることがあり、中継サーバーなら知らせた版と必ず同じになる。
    """
    with _update_lock:
        _self_update(config, relay)


def _self_update(config, relay):
    if not config.get("auto_update_enabled", True):
        return
    base = (config.get("update_base_url") or "").rstrip("/")
    if not base or PLACEHOLDER_MARKER in base:
        return
    headers = {}
    if relay:
        base = relay.rstrip("/") + "/api/agent-files"
        headers = {"Authorization": f"Bearer {config['write_token']}"}
    try:
        resp = requests.get(base + "/VERSION", headers=headers, timeout=8)
        resp.raise_for_status()
        remote_version = resp.text.strip()
        resp = requests.get(base + "/FILES", headers=headers, timeout=8)
        resp.raise_for_status()
        names = [ln.strip() for ln in resp.text.splitlines() if ln.strip() and not ln.strip().startswith("#")]
    except Exception as e:
        print(f"[アップデート確認] 確認できませんでした(通常どおり起動します): {e}")
        return
    if not remote_version or not names:
        return

    paths = []
    for name in names:
        rel = _safe_relative_path(name)
        if rel is None:
            print(f"[アップデート] 不正なファイル名を無視しました: {name}")
            continue
        paths.append((name, rel))

    local_version = _read_local_version()
    missing = [rel for _, rel in paths if not os.path.exists(os.path.join(SCRIPT_DIR, rel))]
    if _version_tuple(remote_version) < _version_tuple(local_version):
        # 手元の方が新しい(GitHub へのアップロード前など)。古い版に戻さない
        print(f"[アップデート確認] 手元の方が新しいので何もしません (手元 {local_version} / 公開 {remote_version})")
        return
    if remote_version == local_version and not missing:
        print(f"[アップデート確認] 最新版です (version {local_version})")
        return

    print(f"[アップデート] {local_version} -> {remote_version} に更新します(足りないファイル {len(missing)} 個)")
    downloaded = []
    try:
        for name, rel in paths:
            resp = requests.get(base + "/" + name, headers=headers, timeout=15)
            resp.raise_for_status()
            content = resp.content
            if not content.strip():
                raise ValueError(f"{name} が空でした")
            if rel.endswith(".py"):
                compile(content.decode("utf-8"), rel, "exec")  # 壊れたコードは適用しない
            downloaded.append((rel, content))
    except Exception as e:
        print(f"[アップデート] ダウンロードか確認に失敗したので、今回は更新しません: {e}")
        return

    try:
        for rel, content in downloaded:
            path = os.path.join(SCRIPT_DIR, rel)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as f:
                f.write(content)
        with open(VERSION_PATH, "w", encoding="utf-8") as f:
            f.write(remote_version)
    except OSError as e:
        print(f"[アップデート] ファイルを書き込めませんでした: {e}")
        return

    print("[アップデート] 更新しました。新しいバージョンで起動し直します...")
    restart_self()


_next_relay_update_try = 0.0


def update_if_announced(config, announced):
    """中継サーバーが返事で知らせてきたバージョンの方が新しければ、すぐに更新して再起動する。"""
    global _next_relay_update_try
    if not isinstance(announced, str) or _version_tuple(announced) <= _version_tuple(_read_local_version()):
        return
    if time.monotonic() < _next_relay_update_try:
        return
    _next_relay_update_try = time.monotonic() + 60  # 失敗した時に何度も取りに行かないように
    self_update(config, relay=config["server_url"].split("/api/", 1)[0])


def start_periodic_update(config):
    """起動中も30分ごとに GitHub を確認する。普段は中継サーバーの知らせ(update_if_announced)で
    すぐに更新されるので、これは知らせが届かなかった時のための予備。"""
    interval = float(config.get("update_check_interval_min", 30)) * 60
    if interval <= 0:
        return

    def loop():
        while True:
            time.sleep(interval)
            try:
                self_update(config)  # 新しければここで再起動するので戻ってこない
            except Exception as e:
                print(f"[アップデート確認] エラー: {e}")

    threading.Thread(target=loop, name="update-check", daemon=True).start()


def get_idle_seconds() -> float:
    """最後にマウス/キーボード入力があってからの経過秒数を返す(Windows API)。"""
    last_input_info = win32api.GetLastInputInfo()
    tick_count = win32api.GetTickCount()
    idle_millis = tick_count - last_input_info
    if idle_millis < 0:
        idle_millis = 0
    return idle_millis / 1000.0


def get_foreground_info():
    """現在フォアグラウンドのウィンドウのタイトルと実行ファイル名を返す。"""
    hwnd = win32gui.GetForegroundWindow()
    if not hwnd:
        return None, None

    title = win32gui.GetWindowText(hwnd) or None

    exe_name = None
    try:
        _, pid = win32process.GetWindowThreadProcessId(hwnd)
        if pid:
            proc = psutil.Process(pid)
            exe_name = proc.name()
    except (psutil.NoSuchProcess, psutil.AccessDenied, Exception):
        exe_name = None

    return title, exe_name


def build_payload(config, override: StatusOverride, tracker: StatusTracker):
    idle_sec = get_idle_seconds()
    title, exe_name = get_foreground_info()
    fields = compute_status_fields(
        idle_seconds=idle_sec,
        window_title=title,
        exe_name=exe_name,
        override_snapshot=override.snapshot(),
        afk_threshold_sec=config["afk_threshold_sec"],
    )
    # 「今の状態」がどれくらい続いているか(同じアプリ/AFK/カスタムが続いている時間)
    duration_sec = tracker.update(tracking_key_for(fields, exe_name))

    payload = {
        "id": config["pc_id"],
        "label": config["pc_label"],
        "processName": exe_name,
        "idleSeconds": round(idle_sec, 1),
        "durationSeconds": round(duration_sec, 1),
    }
    payload.update(fields)
    return payload


UPDATER_URL = "https://raw.githubusercontent.com/skeliy/pc-status-relay/main/public/listen-update.ps1"


def _save_updater_script():
    """拡張機能の更新係(listen-update.ps1)を %LOCALAPPDATA%\\ListenTogether-updater\\update.ps1 に保存して、その場所を返す。
    途中で切れたファイルや違う中身は使わない。保存できなければ、前に保存したものを使う。"""
    local = os.environ.get("LOCALAPPDATA")
    if not local:
        return None
    folder = os.path.join(local, "ListenTogether-updater")
    path = os.path.join(folder, "update.ps1")
    try:
        import requests

        r = requests.get(UPDATER_URL, timeout=20)
        r.raise_for_status()
        text = r.text
        if "function Update-ListenTogether" in text and text.rstrip().endswith("# end of listen-update.ps1"):
            os.makedirs(folder, exist_ok=True)
            tmp = path + ".new"
            with open(tmp, "w", encoding="utf-8-sig", newline="") as f:
                f.write(text)
            os.replace(tmp, path)
    except Exception as e:
        print(f"[歌詞アプリ] 更新係を保存できませんでした: {type(e).__name__}")
    return path if os.path.exists(path) else None


def register_lyrics_install_link():
    """拡張機能の「インストール」から歌詞アプリを入れられるよう、決まった動きだけをするリンクを登録する。
    リンクの中身はコマンドに渡さない。押されるまで何もインストールしない。
    押された時は、保存した更新係のファイルを「install-app」で実行する。
    (前は「irm … | iex」でネットから取って直接実行していたが、Windows Defender にウイルスと間違われるのでやめた)"""

    def work():
        try:
            import winreg

            script = _save_updater_script()
            if not script:
                return
            conhost = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "System32", "conhost.exe")
            command = (
                f'"{conhost}" --headless powershell.exe -NoProfile -NonInteractive '
                f'-ExecutionPolicy Bypass -File "{script}" install-app'
            )
            base = r"Software\Classes\lyricsoverlay-setup"
            with winreg.CreateKey(winreg.HKEY_CURRENT_USER, base) as key:
                winreg.SetValueEx(key, "", 0, winreg.REG_SZ, "Lyrics Overlay Setup")
                winreg.SetValueEx(key, "URL Protocol", 0, winreg.REG_SZ, "")
            with winreg.CreateKey(winreg.HKEY_CURRENT_USER, base + r"\shell\open\command") as key:
                winreg.SetValueEx(key, "", 0, winreg.REG_SZ, command)
        except Exception as e:
            print(f"[歌詞アプリ] インストール用のリンクを登録できませんでした: {e}")

    threading.Thread(target=work, name="lyrics-install-link", daemon=True).start()


def start_music(config, previous=None):
    """曲の共有機能を起動する。必要なファイルが無い・使えない環境では何もしない。"""
    if not config.get("music_enabled", True):
        return None
    try:
        from music_sync import MusicSync
        from popup import make_notifier, start_hotkey
    except Exception as e:
        print(f"[曲の共有] 起動できませんでした(ファイル不足?): {e}")
        return None
    try:
        music = MusicSync(config, notifier=make_notifier(), previous=previous)
    except Exception as e:
        print(f"[曲の共有] 起動できませんでした: {e}")
        return None
    try:
        label = start_hotkey(config.get("music_hotkey", "ctrl+alt+m"), music.toggle)
        if label:
            music.hotkey_label = label
    except Exception as e:
        print(f"[ショートカット] 登録できませんでした(トレイアイコンや Apple Music の画面からは使えます): {e}")
    return music


def main_loop(config):
    override = StatusOverride()
    tracker = StatusTracker()
    previous = take_restart_state()
    custom = previous.get("custom")
    if custom and custom["until"] > time.time():
        override.set(custom["text"], (custom["until"] - time.time()) / 60.0)
    tracker.import_state(previous.get("tracker"))
    register_lyrics_install_link()

    # skeliy's tools(ツールをまとめたアプリ)との連絡。tray_icon.py がまだ届いていない間は使えないだけにする
    try:
        from tray_icon import open_schedule, quit_agent, remember_agent

        remember_agent()
    except Exception as e:
        print(f"[skeliy's tools] 連絡の準備ができませんでした: {e}")
        open_schedule, quit_agent = (lambda config: False), None

    for attempt in range(20):  # 再起動直後は古いプロセスがまだポートを使っていることがあるので少し粘る
        try:
            start_local_ui_server(
                override,
                config["local_ui_port"],
                whoami={"label": config.get("pc_label") or config.get("pc_id"), "pc": config.get("pc_id")},
                open_schedule=lambda: open_schedule(config),
                quit_agent=quit_agent,
            )
            print(
                f"[カスタムステータス設定] http://127.0.0.1:{config['local_ui_port']}/ "
                "をこのPCのブラウザで開くと設定できます"
            )
            break
        except OSError as e:
            if attempt == 19:
                print(f"[警告] ローカル設定用サーバーを起動できませんでした(ポート使用中?): {e}")
            else:
                time.sleep(0.5)

    music = start_music(config, previous.get("music"))
    start_periodic_update(config)

    # 1週間分の「何にどれくらい時間を使ったか」をこのPCに記録して、1分ごとに中継サーバーへ送る
    weeklog = None
    try:
        from week_log import WeekLog, start_week_reporter

        weeklog = WeekLog(os.path.join(SCRIPT_DIR, "week_log.json"))
        start_week_reporter(config, weeklog, SCRIPT_DIR)
    except Exception as e:
        print(f"[週の記録] 始められませんでした: {e}")

    # 中継サーバーの記録の控えを預かる(relay_backup.json がある PC = 持ち主の PC だけ)
    try:
        from relay_backup import start_relay_backup

        if start_relay_backup(config, SCRIPT_DIR):
            print("[中継サーバーの控え] 1分ごとに預かります")
    except Exception as e:
        print(f"[中継サーバーの控え] 始められませんでした: {e}")

    tray = None
    if config.get("show_tray_icon", False):
        try:
            from tray_icon import start_tray_icon

            tray = start_tray_icon(config, music=music)
            if tray:
                print("[トレイアイコン] タスクバー右下(通知領域)にアイコンを表示しました")
        except Exception as e:
            print(f"[トレイアイコン] 表示できませんでした: {e}")

    def before_restart():
        save_restart_state(override, tracker, music)
        if weeklog is not None:
            weeklog.save()
        if tray:
            tray.visible = False  # 消してから終わらないと、押せないアイコンが右下に残る

    global _before_restart
    _before_restart = before_restart

    print(f"[起動] pc_id={config['pc_id']} pc_label={config['pc_label']} -> {config['server_url']}")
    headers = {"Authorization": f"Bearer {config['write_token']}", "Content-Type": "application/json"}

    while True:
        try:
            payload = build_payload(config, override, tracker)
            if weeklog is not None:
                try:
                    weeklog.add(payload)
                except Exception as e:
                    print(f"[週の記録] 記録できませんでした: {e}")
            resp = requests.post(
                config["server_url"], json=payload, headers=headers, timeout=config["request_timeout_sec"]
            )
            if resp.status_code != 200:
                print(f"[警告] サーバーからエラー応答: {resp.status_code} {resp.text[:200]}")
            else:
                tag = "カスタム" if payload["isCustom"] else ("AFK" if payload["isAfk"] else "自動")
                mins = int(payload["durationSeconds"] // 60)
                print(f"[送信:{tag}] status={payload['status']!r} 継続={mins}分")
                try:
                    announced = resp.json().get("agentVersion")
                except (ValueError, AttributeError):
                    announced = None
                update_if_announced(config, announced)
        except requests.exceptions.RequestException as e:
            print(f"[警告] サーバーへの送信に失敗しました: {e}")
        except Exception as e:
            print(f"[エラー] 予期しないエラー: {e}")

        time.sleep(config["post_interval_sec"])


if __name__ == "__main__":
    cfg = load_or_create_config()
    self_update(cfg)  # 新しいバージョンがあれば適用して自動的に再起動する(無ければ何もしない)
    if "CHANGE_ME" in cfg["write_token"] or "your-relay-server.example.com" in cfg["server_url"]:
        print(f"先に {CONFIG_PATH} を編集してから実行してください(server_url / write_token)。")
        sys.exit(1)
    try:
        main_loop(cfg)
    except KeyboardInterrupt:
        print("\n終了しました。")
