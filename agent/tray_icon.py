# -*- coding: utf-8 -*-
"""
タスクバー右下(システムトレイ、時計の近く)に小さなアイコンを常駐させ、
クリックだけでダッシュボードやカスタムステータス設定画面をすぐ開けるようにするモジュール。

・左クリック(またはダブルクリック) → skeliy's tools が入っていれば、その画面を開く。
  なければダッシュボードを開く(config.jsonにdashboard_urlを
  設定していない場合は、中継サーバーから閲覧用の URL をもらって開く。中継サーバーに
  繋がらない時だけ、このPC自身のカスタムステータス設定画面を開く)
・右クリック → メニュー(ダッシュボードを開く/カスタムステータス設定を開く/
  曲の共有をリクエスト・終了/Discordの背景を変える/終了)

必要なライブラリ: pystray, Pillow (requirements.txtに含まれています)
これらが入っていない/使えない環境では、エラーにはせず単にトレイアイコンを出さないだけにします
(agent.py自体は今まで通り動きます)。

config.json の "show_tray_icon" を true にした場合だけ有効になります
(友達のPCまで一律で増やしたくない、という理由でデフォルトはfalseにしてあります)。

アイコンの絵は、このフォルダに tray_image.png / .jpg / .gif を置くと、青い丸の代わりにその絵になる
(config.json の "tray_image" に場所を書いてもよい)。GIF は動く(コマごとの長さも GIF の通り)。
置いた後はエージェントを起動し直す。
"""

import os
import subprocess
import sys
import threading
import time
import webbrowser

try:
    from PIL import Image, ImageDraw
    PIL_AVAILABLE = True
except ImportError:
    PIL_AVAILABLE = False

try:
    import pystray
    PYSTRAY_AVAILABLE = True
except ImportError:
    PYSTRAY_AVAILABLE = False

TRAY_AVAILABLE = PIL_AVAILABLE and PYSTRAY_AVAILABLE


def dashboard_target_url(config):
    """トレイアイコンをクリックしたときに開くURLを決める(純粋関数、pystray不要でテスト可能)。

    dashboard_url が config.json に設定されていればそれを、無ければこのPC自身の
    カスタムステータス設定画面(ローカルURL)を返す。
    """
    url = (config.get("dashboard_url") or "").strip()
    if url:
        return url
    return f"http://127.0.0.1:{config.get('local_ui_port', 8787)}/"


def fetch_dashboard_url(config, timeout=8):
    """dashboard_url が設定されていない時、中継サーバーから閲覧用のダッシュボード URL をもらう。
    取れなかった時は None(呼び出し側でカスタムステータス画面に切り替える)。"""
    try:
        import requests
        from music_sync import relay_base_url

        base = relay_base_url(config.get("server_url"))
        if not base:
            return None
        r = requests.get(
            base + "/api/dashboard-link",
            headers={"Authorization": f"Bearer {config.get('write_token', '')}"},
            timeout=timeout,
        )
        if r.status_code != 200:
            return None
        path = (r.json() or {}).get("path") or ""
        if not path.startswith("/dashboard"):
            return None
        return base + path
    except Exception:
        return None


TOOLS_ICON_MARK = "SkeliysTools.AgentIcon"   # skeliy's tools は、これがある間は自分のアイコンを出さない


def find_tools_app():
    """skeliy's tools(ツールをまとめたアプリ)の場所。入っていなければ None。"""
    base = os.environ.get("LOCALAPPDATA", "")
    path = os.path.join(base, "SkeliysTools", "SkeliysTools.exe")
    return path if base and os.path.isfile(path) else None


def open_tools_app():
    """skeliy's tools の画面を開く。もう動いていれば、その画面が前に出る。開けなければ False。"""
    path = find_tools_app()
    if not path:
        return False
    try:
        subprocess.Popen([path, "--show"], cwd=os.path.dirname(path))
        return True
    except OSError as e:
        print(f"[トレイアイコン] skeliy's tools を開けませんでした: {e}")
        return False


def remember_agent():
    """skeliy's tools が、止まっている PC Status を始められるように、始め方をレジストリに書いておく。"""
    if sys.platform != "win32":
        return
    try:
        import winreg

        exe = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
        if not os.path.isfile(exe):
            exe = sys.executable
        script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent.py")
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"Software\SkeliysTools") as key:
            winreg.SetValueEx(key, "agent", 0, winreg.REG_SZ, f"{exe}|{script}")
    except OSError as e:
        print(f"[skeliy's tools] 始め方を書けませんでした: {e}")


def _hold_icon_mark():
    """アイコンを出している間だけ持つ印。このプログラムが終わると、Windows が自動で消す。"""
    if sys.platform != "win32":
        return None
    try:
        import ctypes

        create = ctypes.windll.kernel32.CreateMutexW
        create.restype = ctypes.c_void_p
        return create(None, False, TOOLS_ICON_MARK)
    except Exception:
        return None


_shown = {"icon": None}


def quit_agent():
    """skeliy's tools の画面のスイッチから止められた時。右下のアイコンを残さずに終わる。"""
    try:
        if _shown["icon"] is not None:
            _shown["icon"].stop()
            time.sleep(0.3)
    except Exception:
        pass
    os._exit(0)


def _follow_tools(icon, label):
    """skeliy's tools が入っている間は、そのアプリのアイコンとして名前も合わせる。"""
    while True:
        title = "skeliy's tools" if find_tools_app() else label
        try:
            if icon.title != title:
                icon.title = title
        except Exception:
            pass
        time.sleep(10)


def open_schedule(config, opener=webbrowser.open, get=None):
    """予定表(ハブ)をブラウザーで開く。サーバーにつながらない時は、開かずに False を返す。"""
    url = (config.get("dashboard_url") or "").strip() or fetch_dashboard_url(config)
    if not url:
        return False
    try:
        if get is None:
            import requests

            get = requests.get
        if get(url, timeout=15).status_code >= 400:
            return False
    except Exception:
        return False
    opener(url)
    return True


def local_ui_url(config):
    return f"http://127.0.0.1:{config.get('local_ui_port', 8787)}/"


BACKGROUND_TOOL = "背景を変える.pyw"


def find_background_tool(config):
    """Discord の背景を変えるツールの場所を探す。見つからなければ None。

    順番: config.json の background_tool → ツールを開いた時に書き残された場所 → 隣の discord-background フォルダ
    """
    candidates = [os.path.expanduser((config.get("background_tool") or "").strip())]
    try:
        note = os.path.join(os.environ.get("APPDATA", ""), "discord-background", "path.txt")
        with open(note, "r", encoding="utf-8") as f:
            candidates.append(f.read().strip())
    except OSError:
        pass
    here = os.path.dirname(os.path.abspath(__file__))
    candidates.append(os.path.join(here, "..", "..", "discord-background", BACKGROUND_TOOL))
    for path in candidates:
        if path and os.path.basename(path) == BACKGROUND_TOOL and os.path.isfile(path):
            return os.path.normpath(path)
    return None


def open_background_tool(config):
    path = find_background_tool(config)
    if path:
        # 黒い画面を出さないように、pythonw.exe があればそちらで開く
        pythonw = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
        exe = pythonw if os.path.isfile(pythonw) else sys.executable
        try:
            subprocess.Popen([exe, path], cwd=os.path.dirname(path))
            return
        except OSError as e:
            message = f"背景を変えるツールを開けませんでした。\n{e}"
    else:
        message = f"背景を変えるツールが見つかりません。\n「{BACKGROUND_TOOL}」を一度ダブルクリックで開くと、次からここで開けます。"
    print(f"[トレイアイコン] {message}")
    if sys.platform == "win32":
        import ctypes

        ctypes.windll.user32.MessageBoxW(None, message, "Discordの背景を変える", 0x40 | 0x10000)


def make_icon_image():
    """トレイに表示する小さな円のアイコン画像を作る(外部の画像ファイル不要)。"""
    size = 64
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.ellipse((4, 4, size - 4, size - 4), fill=(79, 124, 255, 255))
    draw.ellipse(
        (size // 2 - 11, size // 2 - 11, size // 2 + 11, size // 2 + 11),
        fill=(255, 255, 255, 255),
    )
    return img


ICON_SIZE = 64   # メニューバー/通知領域ではこれが小さく縮められる(Retina でもぼやけない大きさ)
IMAGE_NAMES = ("tray_image.gif", "tray_image.png", "tray_image.jpg", "tray_image.jpeg")


def find_custom_image(config):
    """好きな絵の場所(config.json の tray_image、なければこのフォルダの tray_image.*)。なければ None。"""
    here = os.path.dirname(os.path.abspath(__file__))
    want = (config.get("tray_image") or "").strip()
    if want:
        path = os.path.expanduser(want)
        if not os.path.isabs(path):
            path = os.path.join(here, path)
        return path if os.path.isfile(path) else None
    for name in IMAGE_NAMES:
        path = os.path.join(here, name)
        if os.path.isfile(path):
            return path
    return None


def _fit_square(frame):
    """絵を正方形に収める(はみ出さないように縮め、余りは透明)。"""
    frame = frame.convert("RGBA")
    frame.thumbnail((ICON_SIZE, ICON_SIZE), Image.LANCZOS)
    square = Image.new("RGBA", (ICON_SIZE, ICON_SIZE), (0, 0, 0, 0))
    square.paste(frame, ((ICON_SIZE - frame.width) // 2, (ICON_SIZE - frame.height) // 2), frame)
    return square


def load_custom_frames(path):
    """[(画像, 表示する秒数), ...] を返す。静止画は1コマ。読めなければ None。"""
    try:
        from PIL import ImageSequence

        img = Image.open(path)
        frames = []
        for f in ImageSequence.Iterator(img):
            ms = f.info.get("duration", img.info.get("duration", 100)) or 100
            frames.append((_fit_square(f), max(ms, 50) / 1000.0))   # 速すぎるコマは 0.05 秒にそろえる
            if len(frames) >= 600:   # 長すぎる GIF は最初の 600 コマだけ
                break
        return frames or None
    except Exception as e:
        print(f"[トレイアイコン] 絵を読めませんでした({path}): {e}")
        return None


def _twice_as_fast(frames):
    """元の GIF の2倍の速さにする。細かいコマは1つおきに飛ばすので、書き換える回数は増えない。"""
    if len(frames) >= 4 and all(sec <= 0.1 for _, sec in frames):
        return frames[::2]
    return [(im, max(sec / 2, 0.05)) for im, sec in frames]


def _animate(icon, frames):
    """GIF のコマを順番にアイコンへ入れていく(ずっと繰り返す)。"""
    set_icon = lambda im: setattr(icon, "icon", im)
    if sys.platform == "darwin":
        try:   # Mac では画面の書き換えはメインスレッドでする決まりなので、そちらに頼む
            from PyObjCTools import AppHelper

            set_icon = lambda im: AppHelper.callAfter(setattr, icon, "icon", im)
        except Exception:
            pass
    while True:
        for im, sec in frames:
            try:
                set_icon(im)
            except Exception:
                pass
            time.sleep(sec)


def start_tray_icon(config, music=None, run=True):
    """トレイアイコンをバックグラウンドスレッドで起動する。
    pystray/Pillowが使えない環境では何もせず None を返す(agent.py本体は止めない)。
    run=False の時は作るだけで動かさない(Mac 用。呼んだ側がメインスレッドで icon.run() する)。
    """
    if not TRAY_AVAILABLE:
        print("[トレイアイコン] pystray/Pillowが無いため表示をスキップします(pip install -r requirements.txt で追加できます)")
        return None

    fetched = {"url": None}

    def open_main(icon=None, item=None):
        # アイコンを押した時: skeliy's tools があればその画面(いちばん上に予定表)、なければ今まで通り予定表
        if not open_tools_app():
            open_dashboard()

    def open_dashboard(icon=None, item=None):
        if (config.get("dashboard_url") or "").strip():
            webbrowser.open(dashboard_target_url(config))
            return
        # dashboard_url を書いていない PC: 中継サーバーから URL をもらって開く(1回もらったら覚えておく)
        def run():
            url = fetched["url"] or fetch_dashboard_url(config)
            if url:
                fetched["url"] = url
                webbrowser.open(url)
            else:
                webbrowser.open(local_ui_url(config))  # 中継サーバーに繋がらない時だけ、今まで通り
        threading.Thread(target=run, daemon=True).start()

    def open_local_ui(icon=None, item=None):
        webbrowser.open(local_ui_url(config))

    def quit_app(icon, item=None):
        icon.stop()
        import os

        os._exit(0)

    items = [
        # 押した時の動き。skeliy's tools が後から入ることもあるので、文字も動きも押すたびに決める
        pystray.MenuItem(lambda item: "skeliy's tools を開く" if find_tools_app() else "予定表を開く", open_main, default=True),
        pystray.MenuItem("予定表を開く", open_dashboard, visible=lambda item: bool(find_tools_app())),
        pystray.MenuItem("カスタムステータス設定を開く", open_local_ui),
    ]
    if music is not None:
        # 文字は開くたびに変わる(「リクエストする」/「取り消す」/「終了する」)
        items.append(pystray.MenuItem(lambda item: music.status_text(), lambda icon, item: music.toggle()))
    if sys.platform == "win32" or find_background_tool(config):
        items.append(pystray.MenuItem(
            "Discordの背景を変える",
            lambda icon, item: threading.Thread(target=open_background_tool, args=(config,), daemon=True).start()))
    items += [pystray.Menu.SEPARATOR, pystray.MenuItem(lambda item: "PC Statusを終了" if find_tools_app() else "終了", quit_app)]
    menu = pystray.Menu(*items)

    frames = None
    custom = find_custom_image(config)
    if custom:
        frames = load_custom_frames(custom)
        if frames:
            kind = f"動く絵 {len(frames)} コマ" if len(frames) > 1 else "絵"
            print(f"[トレイアイコン] {os.path.basename(custom)} を使います({kind})")

    icon = pystray.Icon(
        "pc_status_agent",
        icon=frames[0][0] if frames else make_icon_image(),
        title=config.get("pc_label", "PCステータス"),
        menu=menu,
    )

    if frames and len(frames) > 1:
        threading.Thread(target=_animate, args=(icon, _twice_as_fast(frames)), name="tray-anim", daemon=True).start()

    if not run:
        try:   # Mac: Dock にアイコンを出さず、メニューバーだけに出す
            import AppKit

            AppKit.NSApplication.sharedApplication().setActivationPolicy_(1)   # Accessory
        except Exception:
            pass
        return icon

    thread = threading.Thread(target=icon.run, daemon=True)
    thread.start()
    icon.tools_mark = _hold_icon_mark()
    _shown["icon"] = icon
    threading.Thread(target=_follow_tools, args=(icon, config.get("pc_label", "PCステータス")), daemon=True).start()
    return icon
