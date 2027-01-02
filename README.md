# yomi

スマホでOSSのコードを歩き回り、予想しながら読んで、理解を育てる個人用ツール。

設計は [docs/DESIGN.md](docs/DESIGN.md)。いまは3段階目（予想とメモ）まで。検索はまだない。

## 準備

- Node 22以降（コンパイラは要らない）
- Docker 28以降（索引作りの隔離に使う）。`docker version --format '{{.Server.Version}}'` で確かめられる
- コンテナで使えるメモリ4GB以上（tokioの索引作りで2GB強使った）

```sh
npm install
npm run build     # 画面を作る（更新したときも）
npm run image     # 索引用のイメージを作る（最初の1回と、container/ を変えたとき）
```

## 使い方

```sh
npm run add -- smoltcp-rs/smoltcp        # 取り込んで索引を作る
npm run add -- smoltcp-rs/smoltcp --force  # 同じコミットのまま、索引だけ作り直す
npm run list
npm start                                # http://127.0.0.1:8790
npm run coverage -- smoltcp-rs/smoltcp   # 定義につながる名前の割合
```

### スマホで開く

サーバーは自分のマシンの中だけで待ち受ける。Tailscale で、自分の端末だけに公開する。

```sh
tailscale serve --bg 8790                 # 表示された https の URL を開く
tailscale serve --bg --https=8443 8790    # 443 をほかで使っているとき
```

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
