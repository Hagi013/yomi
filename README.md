# yomi

スマホでOSSのコードを歩き回り、予想しながら読んで、理解を育てる個人用ツール。

設計は [docs/DESIGN.md](docs/DESIGN.md)。v0.1 の範囲（読む、飛ぶ、探す、予想とメモ）まで動く。

## 準備

- systemd のある Linux（Ubuntu など）、`make`、`git`、`curl`
- Node 22以降（コンパイラは要らない）
- Docker 28以降（索引作りの隔離に使う）
- コンテナで使えるメモリ4GB以上（tokioの索引作りで2GB強使った）
- Tailscale（スマホから開くため）

```sh
make setup        # 確認、自動起動の登録、デプロイ、Tailscale への公開まで
```

リポジトリは、開いた画面の「取り込む」から足せる（`make add REPO=smoltcp-rs/smoltcp` でもよい）。正確なジャンプは Rust だけで、ほかの言語は文字の一致による推定になる。

足りないものがあれば、理由を出して止まる（`make doctor` だけでも確かめられる）。

## 使い方

```sh
make              # 一覧
make deploy       # main の最新を出す
make deploy REF=ブランチ名   # マージ前の版を試す（手元のコミットは REF=HEAD）
make rollback     # 1つ前の版に戻す
make status
make logs
```

`make deploy` がすること：

1. 版ごとのフォルダ（`.deploy/releases/`）に組み立てる。動いている版には触らない
2. 予想とメモを `data/backups/` に写す（新しい10個を残す）
3. 写しを使って別のポートで動かし、正しく答えるかを確かめる
4. 切り替えて起動し直す。答えなければ、自動で前の版に戻す

待ち受けはsystemd（`yomi.socket`）が持っているので、入れ替えの間に来た通信は少し待つだけで、切れない。動いている版は、途中の処理を終えてから止まる。

自分だけの設定は `.env` に書く（`YOMI_HOSTS=…`、`YOMI_MEMORY=3g` など）。変えたら `make restart`。

systemd のないマシン（Macなど）では、`npm install && npm run build && npm run image` のあと、`npm run add -- …` と `npm start` で動く。

データは `data/` に入る（`YOMI_DATA` で変更可）。`data/index/` は消しても作り直せる。`data/yomi.db` には予想とメモが入っているので、消さない。

ポートは `PORT` で変えられる。Tailscale 以外の独自の名前で開くときは、その名前を `YOMI_HOSTS` に書く（カンマ区切り）。コンテナの上限は `YOMI_MEMORY`（標準 `6g`）と `YOMI_CPUS`（標準 `2`）で変えられる。

## 安全について

索引を作るには、取り込んだリポジトリのビルドスクリプトやマクロが動く。そのため、使い捨てのコンテナの中だけで動かし、ホストのファイルや認証情報は渡さない。依存を取るときだけ、crates.ioとGitHubに限って通信を許す。

コンテナはカーネルをホストと共有するので、完全な壁ではない。素性の分からないリポジトリは取り込まないこと。

## テスト

```sh
npm run typecheck
npm test
npm run test:ui       # スマホの幅で画面を動かす。Chrome が要る
npm run test:docker   # 隔離の試験。取り込んだコード自身に、外へ出られるか試させる
```
