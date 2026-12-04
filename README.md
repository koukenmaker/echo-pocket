# EchoPocket

クラウド（Google Drive / OneDrive / pCloud / iCloud Drive）に置いた英語学習音声を iPhone 端末内に保存し、オフラインで快適に再生できる無料 PWA プレイヤーです。

**公開URL（GitHub Pages）**: https://koukenmaker.github.io/echo-pocket/

## 主な機能

- **クラウド連携取り込み（認証・サーバー不要）**: iPhone 標準の「ファイル」画面経由で Google Drive / OneDrive / pCloud 等の音声ファイル（MP3 / M4A / WAV / AAC / FLAC 等）を端末内（IndexedDB）へ直接保存
- **ZIP ファイル一括取り込み**: 教材フォルダをまとめた `.zip` を選択すると、アプリ内で省メモリ展開して自動的にプレイリスト化（日本語 Shift_JIS / UTF-8 両対応、`__MACOSX` 自動除外、自然順ソート）
- **5秒戻し/進み ＋ 曲送り/曲戻し**: アプリ画面上で両方同時にワンタップ操作可能（設定で 3秒 / 5秒 / 10秒 / 15秒 に変更可能）
- **iPhone ロック画面ボタンの役割切替**: Media Session API により、ロック画面の左右ボタンを「秒スキップ（5秒戻し/進み）」⇄「曲送り/曲戻し」でワンタップ切替
- **再生速度変更**: 0.5x 〜 2.0x（プリセット＋0.05x 刻み微調整、ピッチ維持）
- **前回の再生位置を自動記憶**: トラックごと＋アプリ全体の最後の再生位置を保存し、次回起動時に続きから即再開
- **A-B リピート**: 区間指定リピート＋A点/B点の ±0.5秒 微調整
- **スリープタイマー**: 5分〜60分 または「このトラックの終了後」で自動停止
- **iOS Safari 向けオフライン最適化**: Service Worker による HTTP `206 Partial Content`（Range リクエスト）配信＋ホーム画面追加（PWA）で 7日自動削除を回避

## iPhone でのセットアップ手順

1. iPhone の **Safari** で https://koukenmaker.github.io/echo-pocket/ を開く
2. 画面下部の共有ボタン（四角に上矢印）→ **「ホーム画面に追加」** をタップ
3. iPhone に Google Drive / OneDrive / pCloud アプリを入れ、iPhone 標準の **「ファイル」** アプリ →「ブラウズ」→ 右上「…」→「編集」から各クラウドを **ON** にする
4. ホーム画面の **EchoPocket** を開き、「音声を追加」または「ZIP一括追加」から取り込む

## ローカル開発・テスト

```bash
npm test   # ユニットテスト（Range解析・ZIP解凍・自然順ソート等）
npm run dev # ローカル確認サーバー起動 (http://127.0.0.1:4173/)
```
