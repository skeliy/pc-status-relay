//! 映している窓の上で、マウスとキーボードを受け取って iPhone に送る。
//!
//! 初めの設定（カーソルに合わせる）では、窓の中のPCのカーソルの場所を、そのまま iPhone に送る。カーソルは
//! 閉じ込めないので、窓の外へはいつでも出られる。キーボードは、窓をクリックしてから、Esc かほかの窓に移るまで。
//! 「動いた量で動かす」にした時と、前の形で登録した iPhone では、次の決まりになる。
//! 受け取るのは、本人が窓をクリックしてから Esc を押すまで（操作中）だけ。ほかの窓に移った時、
//! 窓を閉じた時、Bluetooth が切れた時は、すぐにやめる。PC 全体のキー入力を見る仕組みは使わない。
use crate::{ble::{self, In}, keys::{self, Key}};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};
use std::sync::Mutex;
use rustplay_core::media::video::{picture_point, zoom_by};
use windows::core::*;
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Dwm::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::SystemInformation::GetTickCount64;
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::Input::Ime::{ImmAssociateContext, HIMC};
use windows::Win32::UI::Input::KeyboardAndMouse::{ReleaseCapture, SetCapture, SetFocus};
use windows::Win32::UI::Input::*;
use windows::Win32::UI::WindowsAndMessaging::*;

/// PC で動かした量のうち、iPhone に送る割合。iPhone の側でも速くなるので、そのままだと速すぎる
const SPEED: f32 = 0.3;
const T_WATCH: usize = 0x7701;
const T_HINT: usize = 0x7702;
const T_ALT: usize = 0x7703;
const HELP: &str = "操作しています（Escで終わる、Alt長押しで大きさ）";

static ACTIVE: AtomicBool = AtomicBool::new(false);
/// Alt を長押ししていて、マウスで窓の大きさを変えている間
static SIZING: AtomicBool = AtomicBool::new(false);
static HINT: AtomicIsize = AtomicIsize::new(0);
static TOLD: AtomicU64 = AtomicU64::new(0);
static TEXT: Mutex<&'static str> = Mutex::new("");
struct Held { buttons: u8, mods: u8, keys: Vec<u8>, last: Option<(i32, i32)>, rest: (f32, f32), wheel: i32, ime: isize, follow: bool }
static HELD: Mutex<Held> = Mutex::new(Held { buttons: 0, mods: 0, keys: vec![], last: None, rest: (0.0, 0.0), wheel: 0, ime: 0, follow: false });

/// 操作を終わった時刻。終わる時の Esc が、窓の側の「全画面をやめる」にもならないようにする
static ENDED: AtomicU64 = AtomicU64::new(0);
pub fn active() -> bool { ACTIVE.load(Ordering::Relaxed) }

/// 映している窓に届いた知らせを、先に見る。Some なら、窓の側では何もしない
pub fn hook(w: HWND, m: u32, wp: WPARAM, lp: LPARAM) -> Option<LRESULT> {
    let zero = Some(LRESULT(0));
    // Ctrl を押しながらのホイールは、操作中でなければいつでも大きさを変える
    if m == WM_MOUSEWHEEL && !active() && wp.0 & 8 != 0 { zoom_by(w, ((wp.0 >> 16) as u16 as i16 as f64 / 120.0 * 0.08).exp()); return zero; }
    if ble::follow() || (active() && HELD.lock().unwrap().follow && ble::ready()) { return follow(w, m, wp, lp); }
    if !active() {
        if m == WM_KEYDOWN && wp.0 == 0x1b && unsafe { GetTickCount64() }.saturating_sub(ENDED.load(Ordering::Relaxed)) < 400 { return zero; }
        if !ble::ready() { return None; }
        return match m {
            WM_LBUTTONDOWN | WM_LBUTTONDBLCLK => { start(w); zero }
            WM_MOUSEMOVE => {
                let now = unsafe { GetTickCount64() };
                if now.saturating_sub(TOLD.load(Ordering::Relaxed)) > 60_000 || TOLD.load(Ordering::Relaxed) == 0 { TOLD.store(now, Ordering::Relaxed); hint(w, "クリックすると、PCから操作できます", 4000); }
                None
            }
            WM_TIMER if wp.0 == T_HINT => { hide(w); zero }
            _ => None,
        };
    }
    match m {
        WM_INPUT => { input(w, HRAWINPUT(lp.0 as _)); None }
        WM_SETCURSOR => { unsafe { SetCursor(None); } Some(LRESULT(1)) }
        WM_KILLFOCUS | WM_CLOSE | WM_DESTROY | WM_CAPTURECHANGED => { stop(w); None }
        WM_ACTIVATE if wp.0 & 0xffff == 0 => { stop(w); None }
        WM_ACTIVATEAPP if wp.0 == 0 => { stop(w); None }
        WM_SIZE if wp.0 == SIZE_MINIMIZED as usize => { stop(w); None }
        WM_TIMER if wp.0 == T_WATCH => { if !ble::ready() { stop(w); hint(w, "iPhoneとのBluetoothが切れました", 4000); } else { clip(w); } zero }
        WM_TIMER if wp.0 == T_HINT => { hide(w); zero }
        WM_TIMER if wp.0 == T_ALT => {
            unsafe { let _ = KillTimer(Some(w), T_ALT); }
            let mut s = HELD.lock().unwrap();
            // Alt だけを押し続けている時。ほかのキーやボタンと一緒なら、iPhone への操作とみなす
            if s.mods == 0x04 && s.keys.is_empty() && s.buttons == 0 {
                s.mods = 0;
                ble::send(In::Keys(keys::board(0, &[])));
                SIZING.store(true, Ordering::Relaxed);
                drop(s);
                hint(w, "マウスを動かすと、大きさが変わります", 60_000);
            }
            zero
        }
        // 操作中は、窓の側のショートカットや、つかんで動かす操作をさせない
        WM_MOUSEMOVE | WM_LBUTTONDOWN | WM_LBUTTONUP | WM_LBUTTONDBLCLK | WM_RBUTTONDOWN | WM_RBUTTONUP | WM_RBUTTONDBLCLK | WM_MBUTTONDOWN | WM_MBUTTONUP | WM_MBUTTONDBLCLK | WM_MOUSEWHEEL | WM_CONTEXTMENU
        | WM_KEYDOWN | WM_KEYUP | WM_CHAR | WM_DEADCHAR | WM_SYSKEYDOWN | WM_SYSKEYUP | WM_SYSCHAR => zero,
        WM_SYSCOMMAND if wp.0 & 0xfff0 == SC_KEYMENU as usize => zero,
        _ => None,
    }
}
const HELP_FOLLOW: &str = "キーボードもiPhoneに届きます（Escで止める）";
/// 窓の中の場所を、iPhone の画面の中の場所（0〜1）に直す
fn place(w: HWND, x: i32, y: i32) -> (f64, f64) {
    picture_point(w, x, y).unwrap_or_else(|| {
        let mut r = RECT::default();
        let _ = unsafe { GetClientRect(w, &mut r) };
        (x as f64 / r.right.max(1) as f64, y as f64 / r.bottom.max(1) as f64)
    })
}
/// PCのカーソルの場所に、白い丸を合わせる時の動き
fn follow(w: HWND, m: u32, wp: WPARAM, lp: LPARAM) -> Option<LRESULT> {
    let zero = Some(LRESULT(0));
    let here = || place(w, lp.0 as i16 as i32, (lp.0 >> 16) as i16 as i32);
    let press = |bit: u8| {
        let (x, y) = here();
        if !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) { return; } // 画面の外の黒い所
        begin(w, true);
        let b = { let mut s = HELD.lock().unwrap(); s.buttons |= bit; s.buttons };
        unsafe { SetCapture(w); }
        ble::send(In::At(x, y));
        ble::send(In::Press(b));
    };
    let release = |bit: u8| {
        let b = { let mut s = HELD.lock().unwrap(); if s.buttons & bit == 0 { return; } s.buttons &= !bit; s.buttons };
        let (x, y) = here();
        ble::send(In::At(x, y));
        ble::send(In::Press(b));
        if b == 0 { unsafe { let _ = ReleaseCapture(); } }
    };
    match m {
        WM_MOUSEMOVE => {
            let (x, y) = here();
            let held = HELD.lock().unwrap().buttons != 0;
            if held || ((0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y)) { ble::send(In::At(x, y)); }
            zero
        }
        WM_LBUTTONDOWN | WM_LBUTTONDBLCLK => { press(1); zero }
        WM_LBUTTONUP => { release(1); zero }
        WM_RBUTTONDOWN | WM_RBUTTONDBLCLK => { press(2); zero }
        WM_RBUTTONUP => { release(2); zero }
        WM_MBUTTONDOWN | WM_MBUTTONDBLCLK => { tap(&HELD.lock().unwrap(), keys::CMD, keys::KEY_H); zero }
        WM_MOUSEWHEEL => {
            let d = (wp.0 >> 16) as u16 as i16 as i32;
            if wp.0 & 8 != 0 { zoom_by(w, (d as f64 / 120.0 * 0.08).exp()); return zero; }
            let n = { let mut s = HELD.lock().unwrap(); s.wheel += d; let n = s.wheel / 120; s.wheel -= n * 120; n };
            if n != 0 { ble::send(In::Wheel(n)); }
            zero
        }
        WM_SETCURSOR if lp.0 as u32 & 0xffff == HTCLIENT => { unsafe { SetCursor(LoadCursorW(None, IDC_ARROW).ok()); } Some(LRESULT(1)) }
        WM_CAPTURECHANGED if lp.0 != w.0 as isize => {
            // 押している途中で、ほかの窓に取られた時。押したままにしない
            let b = std::mem::take(&mut HELD.lock().unwrap().buttons);
            if b != 0 { ble::send(In::Press(0)); }
            None
        }
        WM_INPUT => { if active() { input(w, HRAWINPUT(lp.0 as _)); } None }
        WM_KILLFOCUS | WM_CLOSE | WM_DESTROY => { stop(w); None }
        WM_ACTIVATE if wp.0 & 0xffff == 0 => { stop(w); None }
        WM_SIZE if wp.0 == SIZE_MINIMIZED as usize => { stop(w); None }
        WM_KEYDOWN if wp.0 == 0x1b && unsafe { GetTickCount64() }.saturating_sub(ENDED.load(Ordering::Relaxed)) < 400 => zero,
        WM_KEYDOWN | WM_KEYUP | WM_CHAR | WM_DEADCHAR | WM_SYSKEYDOWN | WM_SYSKEYUP | WM_SYSCHAR if active() => zero,
        WM_SYSCOMMAND if active() && wp.0 & 0xfff0 == SC_KEYMENU as usize => zero,
        WM_CONTEXTMENU => zero,
        WM_TIMER if wp.0 == T_WATCH => zero,
        WM_TIMER if wp.0 == T_HINT => { hide(w); zero }
        _ => None,
    }
}
fn device(usage: u16, flags: RAWINPUTDEVICE_FLAGS, w: HWND) -> RAWINPUTDEVICE { RAWINPUTDEVICE { usUsagePage: 1, usUsage: usage, dwFlags: flags, hwndTarget: w } }
/// 矢印が窓の外へ出て、ほかの物を押さないようにする
fn clip(w: HWND) {
    unsafe {
        let mut r = RECT::default();
        if GetClientRect(w, &mut r).is_err() { return; }
        let mut p = POINT { x: r.right / 2, y: r.bottom / 2 };
        let _ = ClientToScreen(w, &mut p);
        let to = RECT { left: p.x, top: p.y, right: p.x + 1, bottom: p.y + 1 };
        // かけ直すと矢印が動いたことになる環境があるので、外れていた時だけにする
        let mut now = RECT::default();
        if GetClipCursor(&mut now).is_ok() && now == to { return; }
        let _ = ClipCursor(Some(&to));
    }
}
fn start(w: HWND) { begin(w, false) }
/// follow なら、受け取るのはキーボードだけ。マウスは窓に届くものをそのまま使う
fn begin(w: HWND, follow: bool) {
    if active() { return; }
    unsafe {
        let _ = SetForegroundWindow(w);
        let _ = SetFocus(Some(w));
        let f = RAWINPUTDEVICE_FLAGS(0); // この窓が前にある間だけ届く
        let both = [device(6, f, w), device(2, f, w)];
        if RegisterRawInputDevices(&both[..if follow { 1 } else { 2 }], size_of::<RAWINPUTDEVICE>() as u32).is_err() { tracing::warn!("raw input: {}", Error::from_thread()); return; }
        let ime = ImmAssociateContext(w, HIMC::default()); // PC の日本語入力に取られないようにする
        *HELD.lock().unwrap() = Held { buttons: 0, mods: 0, keys: vec![], last: None, rest: (0.0, 0.0), wheel: 0, ime: ime.0 as isize, follow };
        ACTIVE.store(true, Ordering::Relaxed);
        if !follow { SetCapture(w); SetCursor(None); clip(w); }
        SetTimer(Some(w), T_WATCH, 500, None);
    }
    tracing::info!("control: start (follow={follow})");
    hint(w, if follow { HELP_FOLLOW } else { HELP }, 4000);
}
pub fn stop(w: HWND) {
    if !ACTIVE.swap(false, Ordering::Relaxed) { return; }
    ENDED.store(unsafe { GetTickCount64() }, Ordering::Relaxed);
    SIZING.store(false, Ordering::Relaxed);
    // 押したままになるのを防ぐ
    let f = { let mut s = HELD.lock().unwrap(); (s.buttons, s.mods) = (0, 0); s.keys.clear(); s.follow };
    ble::send(if f { In::Press(0) } else { In::Buttons(0) });
    ble::send(In::Keys(keys::board(0, &[])));
    unsafe {
        let none = HWND::default();
        let both = [device(6, RIDEV_REMOVE, none), device(2, RIDEV_REMOVE, none)];
        let _ = RegisterRawInputDevices(&both[..if f { 1 } else { 2 }], size_of::<RAWINPUTDEVICE>() as u32);
        if !f { let _ = ClipCursor(None); }
        let _ = ReleaseCapture();
        let _ = KillTimer(Some(w), T_WATCH);
        let _ = KillTimer(Some(w), T_ALT);
        let ime = std::mem::take(&mut HELD.lock().unwrap().ime);
        if ime != 0 { ImmAssociateContext(w, HIMC(ime as _)); }
        SetCursor(LoadCursorW(None, IDC_ARROW).ok());
    }
    hide(w);
    tracing::info!("control: stop");
}
fn input(w: HWND, h: HRAWINPUT) {
    let mut r = RAWINPUT::default();
    let mut n = size_of::<RAWINPUT>() as u32;
    if unsafe { GetRawInputData(h, RID_INPUT, Some(&mut r as *mut _ as _), &mut n, size_of::<RAWINPUTHEADER>() as u32) } == u32::MAX { return; }
    if r.header.dwType == RIM_TYPEMOUSE.0 {
        let m = unsafe { r.data.mouse };
        let b = unsafe { m.Anonymous.Anonymous };
        pointer(w, m.usFlags.0 & 1 != 0, m.lLastX, m.lLastY, b.usButtonFlags as u32, b.usButtonData as i16 as i32);
    } else if r.header.dwType == RIM_TYPEKEYBOARD.0 {
        let k = unsafe { r.data.keyboard };
        if key(w, k.MakeCode, k.Flags as u32, k.VKey) { stop(w); }
    }
}
fn pointer(w: HWND, absolute: bool, x: i32, y: i32, flags: u32, data: i32) {
    let mut s = HELD.lock().unwrap();
    let (dx, dy) = if absolute {
        // 遠隔操作のソフトなどは、動いた量ではなく画面の中の位置を送ってくる。前との差に直す
        let (sw, sh) = unsafe { (GetSystemMetrics(SM_CXSCREEN) as i64, GetSystemMetrics(SM_CYSCREEN) as i64) };
        let p = ((x as i64 * sw / 65535) as i32, (y as i64 * sh / 65535) as i32);
        s.last.replace(p).map_or((0, 0), |l| (p.0 - l.0, p.1 - l.1))
    } else { (x, y) };
    if SIZING.load(Ordering::Relaxed) {
        // 右か上へ動かすと大きく、左か下へ動かすと小さくなる
        let mut k = (dx - dy) as f64 * 0.0025;
        if flags & 0x400 != 0 { k += data as f64 / 120.0 * 0.08; }
        if k != 0.0 { zoom_by(w, k.exp()); }
        return;
    }
    if dx != 0 || dy != 0 {
        let (a, b) = (s.rest.0 + dx as f32 * SPEED, s.rest.1 + dy as f32 * SPEED);
        s.rest = (a.fract(), b.fract());
        if a.trunc() != 0.0 || b.trunc() != 0.0 { ble::send(In::Move(a.trunc() as i32, b.trunc() as i32)); }
    }
    let old = s.buttons;
    for (down, up, bit) in [(1, 2, 1u8), (4, 8, 2)] { if flags & down != 0 { s.buttons |= bit; } if flags & up != 0 { s.buttons &= !bit; } }
    if s.buttons != old { ble::send(In::Buttons(s.buttons)); }
    // まん中のボタンは、ホーム画面に戻る（Command + H）
    if flags & 0x10 != 0 { tap(&s, keys::CMD, keys::KEY_H); }
    if flags & 0x400 != 0 {
        s.wheel += data;
        let n = s.wheel / 120;
        s.wheel -= n * 120;
        if n != 0 { ble::send(In::Wheel(n)); }
    }
}
fn tap(s: &Held, mods: u8, k: u8) {
    ble::send(In::Keys(keys::board(mods, &[k])));
    ble::send(In::Keys(keys::board(s.mods, &s.keys)));
}
/// true なら、操作を終わる
fn key(w: HWND, code: u16, flags: u32, vk: u16) -> bool {
    let (up, e0) = (flags & 1 != 0, flags & 2 != 0);
    if flags & 4 != 0 { return false; }
    if code == 1 && !e0 { return !up; } // Esc
    if code == 0x38 && !e0 {
        if up && SIZING.swap(false, Ordering::Relaxed) { clip(w); hint(w, HELP, 2500); return false; }
        if SIZING.load(Ordering::Relaxed) { return false; } // 押している間、同じ信号が続けて来る
        // カーソルに合わせている時は、窓の端をそのまま引っぱれるので、Alt は iPhone に送るだけ
        if !up && { let s = HELD.lock().unwrap(); !s.follow && s.mods & 0x04 == 0 } { unsafe { SetTimer(Some(w), T_ALT, 350, None); } }
        if up { unsafe { let _ = KillTimer(Some(w), T_ALT); } }
    } else if SIZING.load(Ordering::Relaxed) { return false; }
    let mut s = HELD.lock().unwrap();
    match keys::key(code, e0, vk) {
        Key::Mod(b) => { let o = s.mods; if up { s.mods &= !b } else { s.mods |= b } if s.mods == o { return false; } }
        Key::Plain(k) => {
            let has = s.keys.contains(&k);
            if up == !has { return false; } // 押したままの間、同じ信号が何度も来る
            if up { s.keys.retain(|x| *x != k) } else { s.keys.push(k) }
        }
        Key::Lang => { if !up { tap(&s, keys::CTRL, keys::SPACE); } return false; }
        Key::None => return false,
    }
    ble::send(In::Keys(keys::board(s.mods, &s.keys)));
    false
}

// ---- 窓の上に少しの間だけ出す、短い説明 ----
fn hint(w: HWND, s: &'static str, ms: u32) {
    *TEXT.lock().unwrap() = s;
    unsafe {
        let mut h = HWND(HINT.load(Ordering::Relaxed) as _);
        if h.is_invalid() || !IsWindow(Some(h)).as_bool() {
            RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(hint_proc), lpszClassName: w!("PhoneScreenHint"), ..Default::default() });
            let Ok(x) = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_LAYERED, w!("PhoneScreenHint"), w!(""), WS_POPUP, 0, 0, 10, 10, Some(w), None, None, None) else { return };
            h = x;
            let _ = SetLayeredWindowAttributes(h, COLORREF(0), 235, LWA_ALPHA);
            let round = DWMWCP_ROUND.0;
            let _ = DwmSetWindowAttribute(h, DWMWA_WINDOW_CORNER_PREFERENCE, &round as *const _ as _, 4);
            HINT.store(h.0 as isize, Ordering::Relaxed);
        }
        let k = GetDpiForWindow(w).max(96) as i32;
        let dc = GetDC(Some(h));
        let f = font(k);
        let old = SelectObject(dc, f.into());
        let mut z = SIZE::default();
        let _ = GetTextExtentPoint32W(dc, &s.encode_utf16().collect::<Vec<_>>(), &mut z);
        SelectObject(dc, old);
        let _ = DeleteObject(f.into());
        ReleaseDC(Some(h), dc);
        let mut r = RECT::default();
        let _ = GetClientRect(w, &mut r);
        let (hw, hh) = (z.cx + 32 * k / 96, 38 * k / 96);
        let mut p = POINT { x: (r.right - hw) / 2, y: 18 * k / 96 };
        let _ = ClientToScreen(w, &mut p);
        let _ = SetWindowPos(h, Some(HWND_TOPMOST), p.x, p.y, hw, hh, SWP_NOACTIVATE | SWP_SHOWWINDOW);
        let _ = InvalidateRect(Some(h), None, true);
        SetTimer(Some(w), T_HINT, ms, None);
    }
}
fn hide(w: HWND) { unsafe { let _ = KillTimer(Some(w), T_HINT); let h = HWND(HINT.load(Ordering::Relaxed) as _); if !h.is_invalid() { let _ = ShowWindow(h, SW_HIDE); } } }
unsafe fn font(k: i32) -> HFONT { unsafe { CreateFontW(-14 * k / 96, 0, 0, 0, 700, 0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, 0, w!("Yu Gothic UI")) } }
unsafe extern "system" fn hint_proc(w: HWND, m: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    unsafe {
        if m != WM_PAINT { return DefWindowProcW(w, m, wp, lp); }
        let mut ps = PAINTSTRUCT::default();
        let dc = BeginPaint(w, &mut ps);
        let mut r = RECT::default();
        let _ = GetClientRect(w, &mut r);
        let b = CreateSolidBrush(COLORREF(0x231C1C));
        FillRect(dc, &r, b);
        let _ = DeleteObject(b.into());
        SetBkMode(dc, TRANSPARENT);
        SetTextColor(dc, COLORREF(0xF8F5F5));
        let f = font(GetDpiForWindow(w).max(96) as i32);
        let old = SelectObject(dc, f.into());
        let mut v: Vec<u16> = TEXT.lock().unwrap().encode_utf16().collect();
        DrawTextW(dc, &mut v, &mut r, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
        SelectObject(dc, old);
        let _ = DeleteObject(f.into());
        let _ = EndPaint(w, &ps);
        LRESULT(0)
    }
}
