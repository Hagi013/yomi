# yomi

スマホでOSSのコードを歩き回り、予想しながら読んで、理解を育てる個人用ツール。

設計は [docs/DESIGN.md](docs/DESIGN.md)。いまは1段階目（取り込みと索引）まで。読む画面はまだない。

## 準備

- Node 22以降
- Docker 28以降（索引作りの隔離に使う）
- コンテナで使えるメモリ4GB以上（tokioの索引作りで2GB強使った）

```sh
npm install
npm run image     # 索引用のイメージを作る（最初の1回と、container/ を変えたとき）
```

## 使い方

```sh
npm run add -- smoltcp-rs/smoltcp        # 取り込んで索引を作る
npm run add -- smoltcp-rs/smoltcp --force  # 同じコミットのまま、索引だけ作り直す
npm run list
npm run coverage -- smoltcp-rs/smoltcp   # 定義につながる名前の割合
```

データは `data/` に入る（`YOMI_DATA` で変更可）。`data/index/` は消しても作り直せる。`data/yomi.db` は消さない。

コンテナの上限は `YOMI_MEMORY`（標準 `6g`）と `YOMI_CPUS`（標準 `2`）で変えられる。

## 安全について

索引を作るには、取り込んだリポジトリのビルドスクリプトやマクロが動く。そのため、使い捨てのコンテナの中だけで動かし、ホストのファイルや認証情報は渡さない。依存を取るときだけ、crates.ioとGitHubに限って通信を許す。

コンテナはカーネルをホストと共有するので、完全な壁ではない。素性の分からないリポジトリは取り込まないこと。

## テスト

```sh
npm run typecheck
npm test
npm run test:docker   # 隔離の試験。取り込んだコード自身に、外へ出られるか試させる
```
