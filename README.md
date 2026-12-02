# Best Album Maker

音楽アプリのライブラリ（またはスクリーンショット）を読み込み、聴いたアルバムを5項目×10点で採点して、ベストアルバムのランキング画像を作るウェブアプリです。

https://charonteardrop-coder.github.io/best-album-maker/

- データはすべてブラウザ内（localStorage）に保存され、サーバーには送られません
- ジャケット画像は iTunes / Deezer / MusicBrainz・Cover Art Archive / Wikipedia から検索します
- スクリーンショットの文字読み取りは端末内（Tesseract.js）で行います
