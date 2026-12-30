# iPhoneの画面（PhoneScreen）

iPhone の「画面ミラーリング」（AirPlay）を受け取って、Windows に映す小さなツールです。skeliy's tools から入れて使います。映すだけで、iPhone の操作はできません。

- ライセンス: GPL-3.0-or-later（`LICENSE`）
- 受信の部分は [RustPlay](https://github.com/alvarilloo/rustplay) 0.2.0（コミット fc01f62）の `crates/core` と `crates/rx`。もとになった作品は `rustplay/NOTICE` にあります。
- RustPlay から変えた所: 設定を置くフォルダーの名前、窓の題名、録画と画像の名前、試験の時はネットワークに名前を出さないこと（2026-12-30）。
- 使わない部分（動画のアドレスの受け取り、写真、送信、画面、自動更新）は、オフにするか、入れていません。

ビルド: `cargo build --release --target x86_64-pc-windows-gnu`
