# yomi

設計の正は `docs/DESIGN.md`。実装で変えたときは、同じPRで直す。

## 守ること
- 取り込んだリポジトリのコードは、`src/sandbox.ts` のコンテナの中でしか動かさない。ホストで `cargo` や `rust-analyzer` を使わない。
- コンテナに、ホストのファイル・環境変数・Dockerのソケットを渡さない。制限をゆるめるときは、先に `test/sandbox.docker.test.ts` に試験を足す。
- 表示するコードは、必ず git のコミットから読む（`Repo.show`）。コンテナから返ったものは索引だけを使い、それも検査してから入れる。
- 間違った場所へ黙って飛ばさない。候補が複数なら全部返し、推定なら推定と分かるようにする。
- 索引DB（作り直せる）と `yomi.db`（消せない）を混ぜない。`yomi.db` の変更は `src/store.ts` の `MIGRATIONS` に足す。
- 画面に出す文字は、必ず `esc` を通す。取り込んだコードも、その説明文も信用しない。
- 行の位置を保つ処理（`web/code.ts` の `keep` と `goal`）を変えたら、`npm run test:ui` を通す。
- クリックは、`document` ではなく画面の要素で受ける。WebKitではタップが届かないことがある。
- 書き込みのAPIは、必ず `guardWrite` を通す。行の本文など、サーバーで分かるものは画面から受け取らない。
- 画面は、正解率を大きく出さない。予想を強制しない。
- 依存パッケージの install スクリプトは走らせない（`.npmrc`）。それが要る依存は足さない。
- 計測では、索引にないファイルも必ず数える。
- `yomi.db` の表の変更は、前の版のコードでも読み書きできる形（足すだけ）にする。`make rollback` で、前の版が新しい表を使うことがあるため。

## 進め方
- `deploy/`、`src/main.ts` を変えたら、CIの `deploy`（本物のsystemdで通す試験）が通ることを確かめる。
- `npm run typecheck`、`npm test`。`src/sandbox.ts` か `container/` を変えたら `npm run test:docker` も、`web/` を変えたら `npm run test:ui` も通す。
- 画面を変えたPRには、幅390pxで実際に動かしたスクリーンショットを付ける。
- 文書とコメントは日本語。
