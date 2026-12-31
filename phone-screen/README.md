# iPhoneの画面（PhoneScreen）

iPhone の「画面ミラーリング」（AirPlay）を受け取って、Windows に映す小さなツールです。skeliy's tools から入れて使います。

PC に Bluetooth があれば、映している画面をクリックして、マウスとキーボードで iPhone を操作することもできます（お試し）。PC が Bluetooth のマウスとキーボードとして iPhone につながる仕組みで、iPhone の AssistiveTouch を使います。入力を受け取るのは、窓をクリックしてから Esc を押すまでの間だけです。

- ライセンス: GPL-3.0-or-later（`LICENSE`）
- 受信の部分は [RustPlay](https://github.com/alvarilloo/rustplay) 0.2.0（コミット fc01f62）の `crates/core` と `crates/rx`。もとになった作品は `rustplay/NOTICE` にあります。
- RustPlay から変えた所: 設定を置くフォルダーの名前、窓の題名、録画と画像の名前、試験の時はネットワークに名前を出さないこと、窓に届いた知らせを先に見られるようにしたこと（`presenter.rs` の `set_window_hook`）（2026-12-30）。
- Bluetooth の部分（`src/ble.rs`、`src/keys.rs`）は、[windows-ble-hid](https://github.com/abhishek-raj/windows-ble-hid)（MIT）と [iMirror](https://github.com/phh235/iphone-mirror-windows)（GPL-3.0）を参考にしました。表示は `NOTICE` にあります。
- 使わない部分（動画のアドレスの受け取り、写真、送信、画面、自動更新）は、オフにするか、入れていません。

ビルド: `cargo build --release --target x86_64-pc-windows-gnu`

## 窓の大きさ（1.2.0）
- 窓の端を引っぱると、画面の比率を保ったまま大きさが変わる。画面からはみ出す大きさにはならない
- 操作していない時は Ctrl + ホイールでも変えられる
- 「カーソルに合わせる」をオフにして操作している間は、Alt を長押しして、マウスを動かすかホイールを回す。短く押した Alt は、そのまま iPhone に届く
- 大きさは `%APPDATA%\SkeliysPhoneScreen\size` に残り、次に映した時も同じ大きさになる

## 白い丸の合わせ方（1.3.0）
- 初めは「カーソルに合わせる」がオン。窓の中のPCのカーソルの場所（0〜32767）を、そのまま iPhone に送る。カーソルは閉じ込めない
- iPhone は、ボタンが変わるデータの中の位置を見ない。だから、位置を送って60ミリ秒待ってから押す（`ble.rs` の `Dot`）
- ホイールは、動いた量を送る前からの形で送る
- オフにすると、動いた量で動かす前の形になる（クリックで始まり、Esc で終わる）。選んだ形は `%APPDATA%\SkeliysPhoneScreen\pointer`
- 1.2.0 までに登録した iPhone は、データの形を覚えているので、登録のやり直しが要る
- 横向きの画面での向きは、本物の iPhone で確かめていない
- 位置の形と番号（7）は iPhoneMirror（GPL-3.0）を参考にした
