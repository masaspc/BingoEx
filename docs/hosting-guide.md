# Cloudflare で BingoEx を運用する

一つの Worker が一つの大会を扱います。全画面は同じホスト名にアクセスしてください。静的ファイルは Workers Static Assets、通信は同一オリジンの /ws、参加者・抽選・当選の保存先は Durable Object の SQLite です。別の D1 データベースや常駐サーバーは必要ありません。

## ローカル

Node.js 24 と npm を使用し、リポジトリ直下で次を実行します。

1. `npm run install:all` でルートと client の依存関係をインストールします。
2. ルートの `.dev.vars` に `HOST_PASSWORD="自分で決めたローカル用の値"` を書きます。このファイルは Git 管理外です。
3. `npm run dev` を実行します。http://localhost:8787/host にログインし、別タブで /display と /reception を確認します。参加者は / から参加します。
4. ローカルの状態は .wrangler に残ります。大会の初期化には司会者画面のリセットを使います。

## 検証

- `npm test` でビルド後に独立した Wrangler ローカル環境を起動します。抽選・当選・復帰・再起動に数分かかります。300人の接続と結果配信も試す場合は `BINGO_LOAD=1 npm test` を使います。
- `npm run check:worker` はビルドとデプロイのドライランです。
- Playwright と Chromium がある環境では、初期状態の専用ローカル大会を起動し、別ターミナルで BINGO_TEST_PASSWORD をローカル用パスワードに設定して `node tests/draw-browser.mjs` を実行できます。このテストは大会をリセットします。

## 初回公開

1. `npx wrangler login` と `npx wrangler whoami` で対象の Cloudflare アカウントを確認します。wrangler.jsonc の name が既存の別 Worker と重なる場合は事前に変更します。
2. `npm run deploy` で静的ファイル、Worker、SQLite 対応クラスの初回マイグレーションをまとめて公開します。HOST_PASSWORD が未設定の間は司会者操作を受け付けません。
3. `npx wrangler secret put HOST_PASSWORD` のプロンプトに本番専用の長いパスワードを入力します。フロント用の環境変数に含めないでください。
4. 発行された HTTPS URL の /api/health と各画面を開き、スマートフォンで受付 QR から参加して抽選・復帰を確認します。確認後にテスト大会をリセットします。
5. 独自ドメインを使う場合は Workers の設定で対象ドメインを割り当ててから QR を再確認します。参加者の認証情報はブラウザのオリジンごとに異なります。大会中に URL を変更しないでください。

旧 VPS のメモリにある大会は引き継ぎません。必要な結果は切替前に CSV 保存してください。更新時は同じ Worker 名、クラス名、オブジェクト名を維持します。大会終了後、必要な CSV を保存してリセットすると参加者・カード・当選のレコードを削除します。

## 無料枠

[Durable Objects の料金](https://developers.cloudflare.com/durable-objects/platform/pricing/)と[静的配信の料金](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)を参照してください。無料枠は他の Worker の利用状況にも左右され、上限に達すると処理が失敗する場合があります。大会前のリハーサルでダッシュボードのリクエスト数、実行時間、SQLite 読み書き、エラーを確認してください。ローカルでの接続試験だけでは本番の無料枠や回線品質は保証できません。
