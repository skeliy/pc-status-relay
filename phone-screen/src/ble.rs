//! このPCを、iPhone から見て「Bluetooth のマウスとキーボード」にする係。Windows に元からある仕組みだけを使う。
//!
//! 作りは windows-ble-hid（MIT, Copyright (c) 2026 Abhishek Raj）と iMirror（GPL-3.0）で、本物の iPhone に
//! つながった形（並び順、暗号化、読み取りへの返事のしかた）に合わせた。
//!  - 送る相手は、最初につながった1台だけ。スイッチを入れ直すと、相手を選び直せる
//!  - 記録には、つながり方だけを書く。押したキーやマウスの動きは書かない
use crate::keys;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use windows::core::{IInspectable, Result, GUID};
use windows::Devices::Bluetooth::GenericAttributeProfile::*;
use windows::Devices::Bluetooth::{BluetoothAdapter, BluetoothError};
use windows::Devices::Radios::RadioState;
use windows::Foundation::TypedEventHandler;
use windows::Security::Cryptography::CryptographicBuffer;
use windows::Storage::Streams::IBuffer;
use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};
use windows_future::{AsyncStatus, IAsyncOperation};

pub const OFF: u32 = 0;
pub const PREPARING: u32 = 1;
/// iPhone からの登録を待っている
pub const WAITING: u32 = 2;
pub const READY: u32 = 3;
/// Bluetooth の部品が、マウスやキーボードの役に対応していない
pub const NOT_SUPPORTED: u32 = 4;
pub const NO_RADIO: u32 = 5;
pub const FAILED: u32 = 6;
static STATE: AtomicU32 = AtomicU32::new(OFF);
static ON: AtomicBool = AtomicBool::new(false);
static TX: OnceLock<Mutex<mpsc::Sender<In>>> = OnceLock::new();

/// 本人が「PCのカーソルに合わせる」を選んでいるか（初めはオン）と、iPhone が位置の形を受け取っているか
static WISH: AtomicBool = AtomicBool::new(true);
static SPOT: AtomicBool = AtomicBool::new(false);
static RENEW: AtomicBool = AtomicBool::new(false);
/// 前の形で登録したままの iPhone なので、登録のやり直しが要る（様子の番号ではなく、知らせるための番号）
pub const TELL_RENEW: u32 = 100;

/// Move と Buttons は動いた量を送る時、At と Press は位置を送る時に使う
pub enum In { Move(i32, i32), Buttons(u8), At(f64, f64), Press(u8), Wheel(i32), Keys([u8; 8]), Wake }
pub fn wish(on: bool) { WISH.store(on, Ordering::Relaxed); send(In::Wake); }
pub fn wished() -> bool { WISH.load(Ordering::Relaxed) }
pub fn renew() -> bool { RENEW.load(Ordering::Relaxed) }
/// 白い丸を、PCのカーソルと同じ所へ動かせるか
pub fn follow() -> bool { ready() && wished() && SPOT.load(Ordering::Relaxed) }
/// 位置を送ってから押すまでの間。iPhone は、ボタンが変わるデータの中の位置を見ないうえ、丸が着くまで少しかかる
const SETTLE: Duration = Duration::from_millis(60);
/// 押した・離したを、iPhone が取りこぼさないための間
const PRESS: Duration = Duration::from_millis(32);
pub fn state() -> u32 { STATE.load(Ordering::Relaxed) }
pub fn ready() -> bool { state() == READY }
pub fn send(i: In) { if let Some(t) = TX.get() { let _ = t.lock().unwrap().send(i); } }
pub fn set(on: bool) { ON.store(on, Ordering::Relaxed); send(In::Wake); }
/// changed は、様子が変わるたびに呼ばれる
pub fn begin(on: bool, changed: fn(u32)) {
    let (tx, rx) = mpsc::channel();
    if TX.set(Mutex::new(tx)).is_err() { return; }
    ON.store(on, Ordering::Relaxed);
    std::thread::spawn(move || {
        unsafe { let _ = RoInitialize(RO_INIT_MULTITHREADED); }
        match adapter() {
            Ok(a) => tracing::info!("bluetooth: le={} peripheral={} radio={}", a.le, a.role, a.radio),
            Err(e) => tracing::info!("bluetooth: no adapter ({e})"),
        }
        run(rx, changed)
    });
}
fn put(s: u32, changed: fn(u32)) { if STATE.swap(s, Ordering::Relaxed) != s { tracing::info!("control state {s}"); changed(s); } }

fn wait<T: windows::core::RuntimeType + 'static>(op: IAsyncOperation<T>) -> Result<T> {
    let t = Instant::now();
    while op.Status()? == AsyncStatus::Started {
        if t.elapsed() > Duration::from_secs(8) { let _ = op.Cancel(); return Err(windows::core::Error::new(windows::core::HRESULT(0x800705B4u32 as i32), "timeout")); }
        std::thread::sleep(Duration::from_millis(4));
    }
    op.GetResults()
}
fn uuid(id: u16) -> GUID { GUID::from_u128((id as u128) << 96 | 0x0000_0000_0000_1000_8000_0080_5f9b_34fb) }
fn buffer(b: &[u8]) -> Result<IBuffer> { CryptographicBuffer::CreateFromByteArray(b) }

struct Adapter { le: bool, role: bool, radio: String, on: bool }
fn adapter() -> Result<Adapter> {
    let a = wait(BluetoothAdapter::GetDefaultAsync()?)?;
    // 状態が読めない時は、オンとみなして先へ進む（だめなら、登録の時に理由が分かる）
    let s = a.GetRadioAsync().and_then(wait).and_then(|r| r.State()).ok();
    Ok(Adapter { le: a.IsLowEnergySupported()?, role: a.IsPeripheralRoleSupported()?, radio: s.map_or("?".into(), |s| s.0.to_string()), on: s.is_none_or(|s| s == RadioState::On) })
}
enum Bad { Radio, Unsupported, Other(String) }
impl From<windows::core::Error> for Bad { fn from(e: windows::core::Error) -> Self { Bad::Other(e.to_string()) } }
fn okay(e: BluetoothError, what: &str) -> std::result::Result<(), Bad> {
    match e {
        BluetoothError::Success => Ok(()),
        BluetoothError::RadioNotAvailable | BluetoothError::DisabledByUser => Err(Bad::Radio),
        BluetoothError::NotSupported => Err(Bad::Unsupported),
        e => Err(Bad::Other(format!("{what}: bluetooth error {}", e.0))),
    }
}

type Value = Arc<Mutex<Vec<u8>>>;
fn characteristic(s: &GattLocalService, id: u16, props: GattCharacteristicProperties, secret: bool) -> std::result::Result<GattLocalCharacteristic, Bad> {
    let p = GattLocalCharacteristicParameters::new()?;
    p.SetCharacteristicProperties(props)?;
    let level = if secret { GattProtectionLevel::EncryptionRequired } else { GattProtectionLevel::Plain };
    if props.contains(GattCharacteristicProperties::Read) { p.SetReadProtectionLevel(level)?; }
    if props.contains(GattCharacteristicProperties::WriteWithoutResponse) { p.SetWriteProtectionLevel(level)?; }
    let r = wait(s.CreateCharacteristicAsync(uuid(id), &p)?)?;
    okay(r.Error()?, &format!("characteristic {id:04x}"))?;
    Ok(r.Characteristic()?)
}
/// 読まれた時に、今の値を返す
fn answer(c: &GattLocalCharacteristic, id: u16, v: Value) -> Result<()> {
    c.ReadRequested(&TypedEventHandler::<GattLocalCharacteristic, GattReadRequestedEventArgs>::new(move |_, a| {
        let Some(a) = a.as_ref() else { return Ok(()) };
        let d = a.GetDeferral()?;
        let r = (|| {
            let q = wait(a.GetRequestAsync()?)?;
            let b = v.lock().unwrap().clone();
            q.RespondWithValue(&buffer(&b)?)?;
            tracing::info!("read {id:04x} offset={}", q.Offset().unwrap_or(0));
            Ok(())
        })();
        if let Err(e) = &r { tracing::warn!("read {id:04x}: {e}"); }
        d.Complete()?;
        r
    }))?;
    Ok(())
}
/// iPhone からの「休む・起きる」などの1バイトの指示を受け取る
fn accept(c: &GattLocalCharacteristic, id: u16, v: Value) -> Result<()> {
    c.WriteRequested(&TypedEventHandler::<GattLocalCharacteristic, GattWriteRequestedEventArgs>::new(move |_, a| {
        let Some(a) = a.as_ref() else { return Ok(()) };
        let d = a.GetDeferral()?;
        let r = (|| {
            let q = wait(a.GetRequestAsync()?)?;
            let b = q.Value()?;
            let mut x = windows::core::Array::<u8>::new();
            if b.Length()? == 1 { CryptographicBuffer::CopyToByteArray(&b, &mut x)?; }
            let ok = matches!(x.as_ref(), [0 | 1]);
            if ok { *v.lock().unwrap() = x.to_vec(); tracing::info!("write {id:04x} = {}", x[0]); }
            if q.Option()? == GattWriteOption::WriteWithResponse { if ok { q.Respond()?; } else { q.RespondWithProtocolError(0x13)?; } }
            Ok(())
        })();
        if let Err(e) = &r { tracing::warn!("write {id:04x}: {e}"); }
        d.Complete()?;
        r
    }))?;
    Ok(())
}

struct Report { c: GattLocalCharacteristic, v: Value }
impl Report {
    fn new(s: &GattLocalService, id: u8, size: usize) -> std::result::Result<Self, Bad> {
        let c = characteristic(s, 0x2a4d, GattCharacteristicProperties::Read | GattCharacteristicProperties::Notify, true)?;
        let v: Value = Arc::new(Mutex::new(vec![0; size]));
        answer(&c, 0x2a4d, v.clone())?;
        c.SubscribedClientsChanged(&TypedEventHandler::<GattLocalCharacteristic, IInspectable>::new(move |c, _| {
            let n = c.as_ref().and_then(|c| c.SubscribedClients().ok()).and_then(|x| x.Size().ok()).unwrap_or(0);
            tracing::info!("report {id}: {n} subscribed");
            send(In::Wake);
            Ok(())
        }))?;
        // この通知が、説明書のどちらの番号のデータか（1 = キーボード、2 = 動いた量のマウス、7 = 位置のマウス）
        let p = GattLocalDescriptorParameters::new()?;
        p.SetReadProtectionLevel(GattProtectionLevel::EncryptionRequired)?;
        p.SetStaticValue(&buffer(&[id, 1])?)?;
        okay(wait(c.CreateDescriptorAsync(uuid(0x2908), &p)?)?.Error()?, "descriptor 2908")?;
        Ok(Self { c, v })
    }
    /// 今つながっている相手（番号, 相手）
    fn clients(&self) -> Vec<(String, GattSubscribedClient)> {
        let Ok(l) = self.c.SubscribedClients() else { return vec![] };
        l.into_iter().filter_map(|c| {
            let s = c.Session().ok()?;
            // 切れた後も一覧には残るので、今つながっているかを必ず確かめる
            (s.SessionStatus().ok()? == GattSessionStatus::Active).then_some(())?;
            Some((s.DeviceId().ok()?.Id().ok()?.to_string(), c))
        }).collect()
    }
    fn notify(&self, to: &GattSubscribedClient, b: &[u8]) -> Result<bool> {
        *self.v.lock().unwrap() = b.to_vec();
        let op = self.c.NotifyValueForSubscribedClientAsync(&buffer(b)?, to)?;
        let t = Instant::now();
        while op.Status()? == AsyncStatus::Started {
            if t.elapsed() > Duration::from_millis(300) { let _ = op.Cancel(); return Ok(false); }
            std::thread::sleep(Duration::from_millis(1));
        }
        Ok(op.GetResults()?.Status()? == GattCommunicationStatus::Success)
    }
}

struct Device { hid: GattServiceProvider, _battery: GattServiceProvider, board: Report, mouse: Report, spot: Report, mode: Value, rest: Value, _keep: Vec<GattLocalCharacteristic>, target: Option<String>, to: Option<(GattSubscribedClient, Option<GattSubscribedClient>)>, to_spot: Option<GattSubscribedClient>, since: Option<Instant> }
impl Device {
    fn new() -> std::result::Result<Self, Bad> {
        let a = adapter().map_err(|e| { if state() != NO_RADIO { tracing::info!("adapter: {e}"); } Bad::Radio })?;
        if !a.on { return Err(Bad::Radio); }
        if !a.le { return Err(Bad::Unsupported); }
        // peripheral が「いいえ」でも、実際には名乗れるPCがある（iPhoneMirror の記録）。名乗ってみて、だめなら対応していないとみなす
        let make = |id: u16| -> std::result::Result<GattServiceProvider, Bad> {
            let r = wait(GattServiceProvider::CreateAsync(uuid(id))?)?;
            okay(r.Error()?, &format!("service {id:04x}"))?;
            Ok(r.ServiceProvider()?)
        };
        let hid = make(0x1812)?;
        let s = hid.Service()?;
        let (rd, wr) = (GattCharacteristicProperties::Read, GattCharacteristicProperties::WriteWithoutResponse);
        let val = |b: &[u8]| -> Value { Arc::new(Mutex::new(b.to_vec())) };
        let mut keep = vec![];
        for (id, b) in [(0x2a4a, &[0x11, 0x01, 0x00, 0x03][..]), (0x2a4b, keys::REPORT_MAP)] {
            let c = characteristic(&s, id, rd, true)?;
            answer(&c, id, val(b))?;
            keep.push(c);
        }
        let (rest, mode) = (val(&[1]), val(&[1]));
        let c = characteristic(&s, 0x2a4c, wr, true)?;
        accept(&c, 0x2a4c, rest.clone())?;
        keep.push(c);
        let c = characteristic(&s, 0x2a4e, rd | wr, true)?;
        answer(&c, 0x2a4e, mode.clone())?;
        accept(&c, 0x2a4e, mode.clone())?;
        keep.push(c);
        let (board, mouse, spot) = (Report::new(&s, 1, 8)?, Report::new(&s, 2, 6)?, Report::new(&s, 7, 6)?);
        let battery = make(0x180f)?;
        let c = characteristic(&battery.Service()?, 0x2a19, rd | GattCharacteristicProperties::Notify, false)?;
        answer(&c, 0x2a19, val(&[100]))?;
        keep.push(c);
        hid.AdvertisementStatusChanged(&TypedEventHandler::<GattServiceProvider, GattServiceProviderAdvertisementStatusChangedEventArgs>::new(|_, a| {
            if let Some(a) = a.as_ref() { tracing::info!("advertising status={} error={}", a.Status()?.0, a.Error()?.0); }
            Ok(())
        }))?;
        let p = GattServiceProviderAdvertisingParameters::new()?;
        p.SetIsConnectable(true)?;
        p.SetIsDiscoverable(true)?;
        hid.StartAdvertisingWithParameters(&p)?;
        // 本当に名乗り始めたかを確かめる。始まる前に1回「中止」と出ることがあるので、少し待つ
        let t = Instant::now();
        let good = |s: GattServiceProviderAdvertisementStatus| s == GattServiceProviderAdvertisementStatus::Started || s.0 == 4;
        while !good(hid.AdvertisementStatus()?) {
            if t.elapsed() > Duration::from_secs(8) {
                let s = hid.AdvertisementStatus()?.0;
                let _ = hid.StopAdvertising();
                tracing::warn!("advertising did not start (status {s}, peripheral={})", a.role);
                return Err(if a.role { Bad::Other("advertising did not start".into()) } else { Bad::Unsupported });
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        Ok(Self { hid, _battery: battery, board, mouse, spot, mode, rest, _keep: keep, target: None, to: None, to_spot: None, since: None })
    }
    /// つながっている相手を見直す。送れるなら true
    fn look(&mut self) -> bool {
        let m = self.mouse.clients();
        if self.target.is_none() { if let Some((id, _)) = m.first() { tracing::info!("target chosen ({} connected)", m.len()); self.target = Some(id.clone()); } }
        let Some(t) = &self.target else { SPOT.store(false, Ordering::Relaxed); return false };
        let awake = *self.mode.lock().unwrap() == [1] && *self.rest.lock().unwrap() == [1];
        self.to = m.into_iter().find(|x| x.0 == *t).map(|x| (x.1, self.board.clients().into_iter().find(|k| k.0 == *t).map(|k| k.1)));
        self.to_spot = self.spot.clients().into_iter().find(|k| k.0 == *t).map(|k| k.1);
        SPOT.store(self.to_spot.is_some(), Ordering::Relaxed);
        let ok = self.to.is_some() && awake;
        // 動いた量のほうだけを受け取っている時間が続いたら、前の版で登録した iPhone
        if !ok || self.to_spot.is_some() { self.since = None; RENEW.store(false, Ordering::Relaxed); } else if self.since.get_or_insert_with(Instant::now).elapsed() > Duration::from_secs(8) { RENEW.store(true, Ordering::Relaxed); }
        ok
    }
    fn point(&self, b: &[u8]) -> bool {
        let Some(m) = &self.to_spot else { return false };
        match self.spot.notify(m, b) { Ok(true) => true, Ok(false) => { tracing::warn!("notify failed (spot)"); false } Err(e) => { tracing::warn!("notify (spot): {e}"); false } }
    }
    fn push(&self, mouse: bool, b: &[u8]) -> bool {
        let Some((m, k)) = &self.to else { return false };
        let r = if mouse { self.mouse.notify(m, b) } else { match k { Some(k) => self.board.notify(k, b), None => return true } };
        match r { Ok(true) => true, Ok(false) => { tracing::warn!("notify failed (mouse={mouse})"); false } Err(e) => { tracing::warn!("notify (mouse={mouse}): {e}"); false } }
    }
}
impl Drop for Device { fn drop(&mut self) { SPOT.store(false, Ordering::Relaxed); RENEW.store(false, Ordering::Relaxed); let _ = self.hid.StopAdvertising(); tracing::info!("control stopped"); } }

/// 白い丸の今の場所と、押しているボタン
struct Dot { at: (f64, f64), buttons: u8, last: Option<[u8; 6]>, moved: Instant }
impl Dot {
    fn new() -> Self { Dot { at: (0.5, 0.5), buttons: 0, last: None, moved: Instant::now() } }
    fn go(&mut self, x: f64, y: f64, send: &mut dyn FnMut(&[u8]) -> bool) -> bool {
        self.at = (x, y);
        let r = keys::spot(self.buttons, x, y);
        if self.last == Some(r) { return true; }
        self.moved = Instant::now();
        let ok = send(&r);
        self.last = ok.then_some(r);
        ok
    }
    fn press(&mut self, b: u8, send: &mut dyn FnMut(&[u8]) -> bool) -> bool {
        if b == self.buttons { return true; }
        if b & !self.buttons != 0 { std::thread::sleep(SETTLE.saturating_sub(self.moved.elapsed())); }
        let r = keys::spot(b, self.at.0, self.at.1);
        // 離したことが伝わらないと押したままになるので、だめならもう一度送る
        let ok = (0..3).any(|_| send(&r));
        (self.buttons, self.last) = (b, ok.then_some(r));
        std::thread::sleep(PRESS);
        ok
    }
}

/// 試験用: つながったことにして、送るはずだったデータを書き出す
#[cfg(feature = "demo")]
fn run(rx: mpsc::Receiver<In>, changed: fn(u32)) {
    use std::io::Write;
    let mut f = std::fs::File::create(std::env::current_exe().unwrap().with_file_name("demo.txt")).unwrap();
    let mut b = 0;
    let mut dot = Dot::new();
    let t0 = Instant::now();
    SPOT.store(true, Ordering::Relaxed);
    loop {
        put(if ON.load(Ordering::Relaxed) { READY } else { OFF }, changed);
        let Ok(i) = rx.recv() else { return };
        let _ = match i { In::Move(x, y) => writeln!(f, "mouse {:?}", keys::mouse(b, x, y, 0)), In::Buttons(n) => { b = n; writeln!(f, "mouse {:?}", keys::mouse(b, 0, 0, 0)) } In::Wheel(w) => writeln!(f, "mouse {:?}", keys::mouse(b, 0, 0, w)), In::Keys(k) => writeln!(f, "keys {k:?}"), In::At(x, y) => { dot.go(x, y, &mut |r| { let _ = writeln!(f, "spot {:?} {}", r, t0.elapsed().as_millis()); true }); Ok(()) } In::Press(n) => { dot.press(n, &mut |r| { let _ = writeln!(f, "spot {:?} {}", r, t0.elapsed().as_millis()); true }); Ok(()) } In::Wake => writeln!(f, "wake") };
    }
}
#[cfg(not(feature = "demo"))]
fn run(rx: mpsc::Receiver<In>, changed: fn(u32)) {
    let mut dev: Option<Device> = None;
    let (mut again, mut look) = (Instant::now(), Instant::now());
    let mut buttons = 0u8;
    let mut dot = Dot::new();
    let mut told = false;
    let mut left: Option<In> = None; // 見直しに戻る時に、取り出したまま残った1つ
    loop {
        if !ON.load(Ordering::Relaxed) {
            dev = None;
            put(OFF, changed);
            match rx.recv() { Ok(_) => { again = Instant::now(); continue; } Err(_) => return }
        }
        if dev.is_none() {
            if Instant::now() >= again {
                if state() == OFF { put(PREPARING, changed); }
                match Device::new() {
                    Ok(d) => { dev = Some(d); put(WAITING, changed); }
                    Err(e) => {
                        let (s, wait) = match e { Bad::Radio => (NO_RADIO, 3), Bad::Unsupported => (NOT_SUPPORTED, 30), Bad::Other(e) => { tracing::error!("control: {e}"); (FAILED, 15) } };
                        put(s, changed);
                        again = Instant::now() + Duration::from_secs(wait);
                    }
                }
            }
            if dev.is_none() { match rx.recv_timeout(Duration::from_millis(500)) { Err(mpsc::RecvTimeoutError::Disconnected) => return, _ => continue } }
        }
        let d = dev.as_mut().unwrap();
        let first = if left.is_some() { left.take() } else { match rx.recv_timeout(Duration::from_millis(400)) { Ok(i) => Some(i), Err(mpsc::RecvTimeoutError::Timeout) => None, Err(_) => return } };
        if look.elapsed() > Duration::from_millis(400) || matches!(first, Some(In::Wake)) {
            look = Instant::now();
            let ok = d.look();
            // Bluetooth を切られた時などは、最初からやり直す
            let s = d.hid.AdvertisementStatus().unwrap_or(GattServiceProviderAdvertisementStatus::Aborted);
            if !ok && s == GattServiceProviderAdvertisementStatus::Aborted { tracing::warn!("advertising aborted"); dev = None; again = Instant::now() + Duration::from_secs(3); put(PREPARING, changed); continue; }
            if !ok { dot = Dot::new(); }
            put(if ok { READY } else { WAITING }, changed);
            if renew() && wished() && !std::mem::replace(&mut told, true) { changed(TELL_RENEW); }
        }
        // たまっている動きは、順番を変えずに、続いている移動だけを1つにまとめて送る
        let mut next = first;
        while let Some(i) = next.take() {
            if !ready() { while rx.try_recv().is_ok() {} buttons = 0; dot = Dot::new(); break; }
            let ok = match i {
                In::Move(mut x, mut y) => {
                    while let Ok(n) = rx.try_recv() { if let In::Move(a, b) = n { x += a; y += b; } else { next = Some(n); break; } }
                    d.push(true, &keys::mouse(buttons, x, y, 0))
                }
                In::At(mut x, mut y) => {
                    // 途中の位置は飛ばして、いちばん新しい所へ行く
                    while let Ok(n) = rx.try_recv() { if let In::At(a, b) = n { (x, y) = (a, b); } else { next = Some(n); break; } }
                    dot.go(x, y, &mut |r| d.point(r))
                }
                In::Press(b) => dot.press(b, &mut |r| d.point(r)),
                In::Buttons(b) => { buttons = b; d.push(true, &keys::mouse(b, 0, 0, 0)) }
                In::Wheel(w) => d.push(true, &keys::mouse(buttons, 0, 0, w)),
                In::Keys(k) => d.push(false, &k),
                In::Wake => true,
            };
            if !ok { put(if d.look() { READY } else { WAITING }, changed); }
            if next.is_none() { next = rx.try_recv().ok(); }
            if look.elapsed() > Duration::from_secs(2) || !ON.load(Ordering::Relaxed) { left = next; break; }
        }
    }
}
