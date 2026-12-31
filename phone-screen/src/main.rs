//! iPhoneの画面を、このPCに映すツール。skeliy's tools から入れて動かす。
//!
//! 受け取る部分は RustPlay（GPL-3.0、rustplay/ の中）。ここでは、その受信だけを、安全側の設定に固定して使う:
//!  - 初めてつなぐ機器には、画面に出した4桁の番号を必ず入れてもらう（同じネットワークの他人が映せないように）
//!  - 動画のアドレスや写真を受け取る機能は使わない。インターネットには出ない
//!  - iPhone からこの PC を操作する機能はない
//!  - PC から iPhone を操作する機能（ble.rs、control.rs）は、本人がスイッチを入れた時だけ動く
#![windows_subsystem = "windows"]
use rustplay_core::media::video;
mod ble;
mod control;
mod keys;
use rustplay_rx::{KeepWindow, MirrorTexts, PinConfig, Receiver, ReceiverConfig, RxEvent, WindowOptions};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use windows::core::*;
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Dwm::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::DataExchange::COPYDATASTRUCT;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::CreateMutexW;
use windows::Win32::UI::HiDpi::*;
use windows::Win32::UI::WindowsAndMessaging::*;

/// skeliy's tools から聞かれる今の様子。返事は STATE の値
const WM_ASK: u32 = WM_APP + 40;
const WM_PIN: u32 = WM_APP + 41;
/// PC から操作する機能の、入切（wParam = 1 / 0）と、今の様子（返事は ble の値）
const WM_CONTROL: u32 = WM_APP + 42;
const WM_CONTROL_ASK: u32 = WM_APP + 43;
/// 答え: 1 = 動いた量で動かす設定、2 = 登録のやり直しが要る
const WM_POINTER_ASK: u32 = WM_APP + 44;
/// 0=準備中 1=待っている 2=映している 3=始められなかった
static STATE: AtomicU32 = AtomicU32::new(0);
static MAIN: AtomicIsize = AtomicIsize::new(0);
static PIN: Mutex<String> = Mutex::new(String::new());
static END: AtomicBool = AtomicBool::new(false);

fn main_wnd() -> HWND { HWND(MAIN.load(Ordering::Relaxed) as _) }
fn show_pin(s: &str) {
    *PIN.lock().unwrap() = s.into();
    unsafe { let _ = PostMessageW(Some(main_wnd()), WM_PIN, WPARAM(0), LPARAM(0)); }
}
/// 知らせは、skeliy's tools に出してもらう
fn say(s: &str) {
    unsafe {
        let Ok(w) = FindWindowW(w!("SkeliysToolsMain"), None) else { return };
        let d = COPYDATASTRUCT { dwData: 0x50484f, cbData: s.len() as u32, lpData: s.as_ptr() as _ };
        SendMessageTimeoutW(w, WM_COPYDATA, WPARAM(0), LPARAM(&d as *const _ as isize), SMTO_ABORTIFHUNG, 1000, None);
    }
}

/// 操作のスイッチを、次に動かす時まで覚えておく場所（アンインストールすると、フォルダーごと消える）
fn control_file() -> std::path::PathBuf { std::path::PathBuf::from(std::env::var_os("APPDATA").unwrap_or_default()).join("SkeliysPhoneScreen").join("control") }
/// 本人が決めた窓の大きさ（自動の大きさの何倍か、1000分のいくつ）
fn size_file() -> std::path::PathBuf { control_file().with_file_name("size") }
/// 白い丸の合わせ方。このファイルに relative とあれば、動いた量で動かす
fn pointer_file() -> std::path::PathBuf { control_file().with_file_name("pointer") }
/// この形（位置のマウス）で登録する版を使い始めた印
fn map_file() -> std::path::PathBuf { control_file().with_file_name("map") }
const AGAIN: &str = "白い丸がPCのカーソルと同じ場所に来るようになりました。使うには、iPhoneの「設定」の「Bluetooth」でこのPCの登録を消して、もう一度登録してください。";
fn control_changed(s: u32) {
    match s {
        ble::READY => say("iPhoneとつながりました。映している画面の上で、マウスをそのまま使えます。"),
        ble::TELL_RENEW => say(AGAIN),
        ble::NOT_SUPPORTED => say("このPCのBluetoothは、iPhoneの操作に対応していません。映すことはできます。"),
        _ => {}
    }
}

fn config(port: u16) -> ReceiverConfig {
    let (w, h) = unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
    let t = String::from;
    ReceiverConfig {
        name: std::env::var("COMPUTERNAME").ok().filter(|n| !n.is_empty()).unwrap_or_else(|| "Windows".into()),
        port,
        display_width: (w.max(1280) as u32).min(3840),
        display_height: (h.max(720) as u32).min(2160),
        max_fps: 60,
        window: WindowOptions { blur_background: false, ..Default::default() },
        texts: MirrorTexts {
            lock_title: t("iPhoneの画面が消えています"),
            lock_message: t("「{device}」の画面をつけると、続きが映ります。"),
            unknown_device: t("iPhone"),
            fullscreen: t("全画面にする"),
            exit_fullscreen: t("全画面をやめる"),
            open_app: t("開く"),
            stop: t("映すのをやめる"),
            record: t("録画する"),
            stop_recording: t("録画をやめる"),
            screenshot: t("画面を保存する"),
            toast_fullscreen: t("全画面"),
            toast_recording: t("録画"),
            toast_screenshot: t("画面を保存しました"),
            toast_mute: t("消音"),
            toast_blur: t("まわりのぼかし"),
            toast_cinema: t("枠なし"),
            toast_lock: t("位置の固定"),
            toast_stats: t("くわしい情報"),
            toast_topmost: t("いつも手前に"),
            toast_on: t("オン"),
            toast_off: t("オフ"),
            stats: t("{width}×{height}  {fps} fps  {decoder}"),
            decoder_hardware: t("GPU"),
            decoder_software: t("CPU"),
            paused_title: t("接続が切れています"),
            paused_message: t("「{device}」でもう一度「画面ミラーリング」を押すと、続きが映ります。"),
        },
        keep_window: KeepWindow::For(Duration::from_secs(60)),
        multiple_devices: false,
        app_videos: false,
        app_photos: false,
        loopback_only: cfg!(feature = "loopback"),
        pin: PinConfig { required: true, fixed: None },
        ..Default::default()
    }
}

async fn serve() {
    // ほかのアプリが同じ番号の口を使っていたら、空いている所を使う（番号は iPhone に自動で伝わる）
    let mut rx = None;
    let mut last = String::new();
    for port in [7000, 7100, 7200, 0] {
        match Receiver::start(config(port)).await { Ok(r) => { rx = Some(r); break; } Err(e) => { last = e.to_string(); tracing::warn!("port {port}: {last}"); } }
    }
    let Some(mut rx) = rx else {
        STATE.store(3, Ordering::Relaxed);
        tracing::error!("could not start: {last}");
        say("iPhoneからの接続を受け付けられませんでした。オフにしてから、もう一度オンにしてください。");
        return;
    };
    STATE.store(1, Ordering::Relaxed);
    let mut size = video::zoom();
    loop {
        let z = video::zoom();
        if z != size { size = z; let f = size_file(); let _ = std::fs::create_dir_all(f.parent().unwrap()); let _ = std::fs::write(&f, z.to_string()); }
        let ev = tokio::select! {
            e = rx.events().recv() => match e { Some(e) => e, None => break },
            _ = tokio::time::sleep(Duration::from_millis(300)) => { if END.load(Ordering::Relaxed) { break; } continue; }
        };
        match ev {
            RxEvent::PinShown { pin, .. } => show_pin(&pin),
            // iPhone は、番号を入れてもらう間に一度接続を切る。番号は、つながるか3分たつまで出しておく
            RxEvent::PinFinished { paired: true, .. } => show_pin(""),
            RxEvent::MirrorStarted { width, height, .. } => { tracing::info!("mirror {width}x{height}"); show_pin(""); STATE.store(2, Ordering::Relaxed); }
            RxEvent::MirrorStopped { .. } | RxEvent::Disconnected { .. } => { if !rx.is_mirroring() { STATE.store(1, Ordering::Relaxed); } }
            RxEvent::ScreenshotSaved { path } => say(&format!("画面を保存しました: {}", path.display())),
            RxEvent::RecordingSaved { path } => say(&format!("録画を保存しました: {}", path.display())),
            RxEvent::ScreenshotFailed { message } | RxEvent::RecordingFailed { message } => { tracing::warn!("save: {message}"); say("保存できませんでした。"); }
            _ => {}
        }
        if END.load(Ordering::Relaxed) { break; }
    }
    let _ = tokio::time::timeout(Duration::from_secs(3), rx.shutdown()).await;
}

// ---- 番号の画面 ----
const W: i32 = 360;
const H: i32 = 200;
fn rgb(c: u32) -> COLORREF { COLORREF((c >> 16) & 0xff | (c & 0xff00) | (c & 0xff) << 16) }
unsafe fn draw_pin(w: HWND) {
    unsafe {
        let mut ps = PAINTSTRUCT::default();
        let dc = BeginPaint(w, &mut ps);
        let k = GetDpiForWindow(w).max(96) as i32;
        let d = |v: i32| v * k / 96;
        let mut r = RECT::default();
        let _ = GetClientRect(w, &mut r);
        let b = CreateSolidBrush(rgb(0x2B2B31));
        FillRect(dc, &r, b);
        let _ = DeleteObject(b.into());
        SetBkMode(dc, TRANSPARENT);
        let text = |s: &str, size: i32, weight: i32, c: u32, y: i32, h: i32| {
            let f = CreateFontW(-d(size), 0, 0, 0, weight, 0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, 0, w!("Yu Gothic UI"));
            let old = SelectObject(dc, f.into());
            SetTextColor(dc, rgb(c));
            let mut v: Vec<u16> = s.encode_utf16().collect();
            let mut q = RECT { left: d(16), top: d(y), right: r.right - d(16), bottom: d(y + h) };
            DrawTextW(dc, &mut v, &mut q, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
            SelectObject(dc, old);
            let _ = DeleteObject(f.into());
        };
        let pin = PIN.lock().unwrap().chars().map(|c| c.to_string()).collect::<Vec<_>>().join(" ");
        text("iPhoneにこの番号を入れてください", 15, 700, 0xF5F5F8, 24, 26);
        text(&pin, 56, 700, 0xBBA8FF, 58, 76);
        text("初めてつなぐ時だけ必要です（押すと閉じます）", 13, 400, 0xC2C2CC, 148, 22);
        let _ = EndPaint(w, &ps);
    }
}
unsafe extern "system" fn pin_proc(w: HWND, m: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    unsafe {
        match m {
            WM_PAINT => { draw_pin(w); LRESULT(0) }
            WM_CLOSE | WM_LBUTTONUP | WM_TIMER => { let _ = KillTimer(Some(w), 1); let _ = ShowWindow(w, SW_HIDE); LRESULT(0) }
            _ => DefWindowProcW(w, m, wp, lp),
        }
    }
}
unsafe extern "system" fn main_proc(w: HWND, m: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    static PIN_WND: AtomicIsize = AtomicIsize::new(0);
    unsafe {
        match m {
            WM_ASK => return LRESULT(STATE.load(Ordering::Relaxed) as isize),
            WM_CONTROL_ASK => return LRESULT(ble::state() as isize),
            WM_POINTER_ASK => return LRESULT(!ble::wished() as isize | (ble::renew() as isize) << 1),
            // 2 = PCのカーソルに合わせる、3 = 動いた量で動かす
            WM_CONTROL if wp.0 >= 2 => {
                let follow = wp.0 == 2;
                let f = pointer_file();
                if follow { let _ = std::fs::remove_file(&f); } else { let _ = std::fs::create_dir_all(f.parent().unwrap()); let _ = std::fs::write(&f, "relative"); }
                tracing::info!("pointer follow={follow}");
                ble::wish(follow);
            }
            WM_CONTROL => {
                let on = wp.0 != 0;
                let f = control_file();
                if on { let _ = std::fs::create_dir_all(f.parent().unwrap()); let _ = std::fs::write(&f, "1"); let _ = std::fs::write(map_file(), "2"); } else { let _ = std::fs::remove_file(&f); }
                tracing::info!("control switch {on}");
                ble::set(on);
            }
            WM_PIN => {
                let on = !PIN.lock().unwrap().is_empty();
                let mut p = HWND(PIN_WND.load(Ordering::Relaxed) as _);
                if !on { if !p.is_invalid() { let _ = ShowWindow(p, SW_HIDE); } return LRESULT(0); }
                let k = GetDpiForSystem() as i32;
                let (pw, ph) = (W * k / 96, H * k / 96);
                if p.is_invalid() {
                    let Ok(x) = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW, w!("PhoneScreenPin"), w!("iPhoneの画面"), WS_POPUP, 0, 0, pw, ph, None, None, None, None) else { return LRESULT(0) };
                    p = x;
                    let round = DWMWCP_ROUND.0;
                    let _ = DwmSetWindowAttribute(p, DWMWA_WINDOW_CORNER_PREFERENCE, &round as *const _ as _, 4);
                    PIN_WND.store(p.0 as isize, Ordering::Relaxed);
                }
                let (sx, sy) = (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
                let _ = SetWindowPos(p, Some(HWND_TOPMOST), (sx - pw) / 2, (sy - ph) / 3, pw, ph, SWP_SHOWWINDOW | SWP_NOACTIVATE);
                let _ = InvalidateRect(Some(p), None, false);
                SetTimer(Some(p), 1, 180_000, None);
            }
            WM_CLOSE => { let _ = DestroyWindow(w); }
            WM_ENDSESSION if wp.0 != 0 => { let _ = DestroyWindow(w); }
            WM_DESTROY => PostQuitMessage(0),
            _ => return DefWindowProcW(w, m, wp, lp),
        }
        LRESULT(0)
    }
}

/// 記録。exe と同じ場所に、起動のたびに新しく書く
struct Log(Mutex<std::fs::File>);
impl std::io::Write for &Log {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        let mut f = self.0.lock().unwrap();
        if f.metadata().is_ok_and(|m| m.len() > 500_000) { return Ok(b.len()); }
        std::io::Write::write(&mut *f, b)
    }
    fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
}

fn main() {
    if std::env::args().any(|a| a == "--check") { std::process::exit(77); } // 起動できるかを確かめているだけ
    unsafe {
        let _m = CreateMutexW(None, false, w!("SkeliysTools.PhoneScreen"));
        if GetLastError() == ERROR_ALREADY_EXISTS { return; }
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        if let Some(f) = std::env::current_exe().ok().and_then(|p| { let l = p.with_file_name("phone-log.txt"); let _ = std::fs::rename(&l, p.with_file_name("phone-log-old.txt")); std::fs::File::create(l).ok() }) {
            let l: &'static Log = Box::leak(Box::new(Log(Mutex::new(f))));
            let _ = tracing_subscriber::fmt().with_ansi(false).with_target(false).with_max_level(tracing::Level::DEBUG).with_writer(move || l).try_init();
        }
        tracing::info!(concat!("PhoneScreen ", env!("CARGO_PKG_VERSION")));
        let inst: HINSTANCE = GetModuleHandleW(None).unwrap_or_default().into();
        let reg = |c: PCWSTR, p: unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT| RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(p), hInstance: inst, lpszClassName: c, hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(), ..Default::default() });
        reg(w!("PhoneScreenMain"), main_proc);
        reg(w!("PhoneScreenPin"), pin_proc);
        let Ok(w) = CreateWindowExW(WS_EX_TOOLWINDOW, w!("PhoneScreenMain"), w!("PhoneScreen"), WS_POPUP, 0, 0, 0, 0, None, None, Some(inst), None) else { return };
        MAIN.store(w.0 as isize, Ordering::Relaxed);
        ble::wish(!std::fs::read_to_string(pointer_file()).is_ok_and(|s| s.trim() == "relative"));
        // 前の版で登録した人に、1回だけ知らせる
        if control_file().is_file() && !map_file().is_file() { let _ = std::fs::write(map_file(), "2"); say(AGAIN); }
        ble::begin(control_file().is_file(), control_changed);
        video::set_window_hook(control::hook);
        if let Some(z) = std::fs::read_to_string(size_file()).ok().and_then(|s| s.trim().parse().ok()) { video::set_zoom(z); }
        let th = std::thread::spawn(|| {
            match tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build() {
                Ok(rt) => rt.block_on(serve()),
                Err(e) => { STATE.store(3, Ordering::Relaxed); tracing::error!("runtime: {e}"); }
            }
        });
        #[cfg(feature = "demo")]
        if std::env::args().any(|a| a == "--window") {
            unsafe extern "system" fn p(w: HWND, m: u32, wp: WPARAM, lp: LPARAM) -> LRESULT { control::hook(w, m, wp, lp).unwrap_or_else(|| unsafe { DefWindowProcW(w, m, wp, lp) }) }
            reg(w!("PhoneScreenDemo"), p);
            let _ = CreateWindowExW(WINDOW_EX_STYLE(0), w!("PhoneScreenDemo"), w!("demo"), WS_OVERLAPPEDWINDOW | WS_VISIBLE, 200, 80, 420, 720, None, None, Some(inst), None);
        }
        let mut m = MSG::default();
        while GetMessageW(&mut m, None, 0, 0).0 > 0 { let _ = TranslateMessage(&m); DispatchMessageW(&m); }
        END.store(true, Ordering::Relaxed);
        ble::set(false); // Bluetooth の名乗りをやめる
        for _ in 0..40 { if th.is_finished() { break; } std::thread::sleep(Duration::from_millis(100)); }
    }
    std::process::exit(0);
}
