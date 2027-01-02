# yomi v0.1 設計書

スマホでOSSのコードを歩き回り、予想しながら読んで、理解を育てる個人用ツール。

## 1. 目的と範囲

中心の流れは「読む → 予想する → 飛んで確かめる → 外れた理由を残す」。

**v0.1で作る**
- GitHubの公開リポジトリの取り込み（コミットを固定）
- ファイル一覧、ファイル名・シンボル名の検索、全文検索
- 定義へのジャンプ、使用箇所の一覧、来た道を戻る
- 予想（自信・判定・根拠の行・外れた理由）とメモ

**v0.1で作らない**
- AIの機能すべて（v0.2以降）
- PR・Issueの表示、図
- 固定したコミットの更新、非公開リポジトリ、複数ユーザー、オフラインでの閲覧
- Rust以外の正確なジャンプ（文字一致での代用はする）

**設計の原則**
1. ジャンプは待たせない。予想を強制しない。
2. 間違った場所へ黙って飛ばさない。候補が複数なら並べ、推定なら「推定」と出す。
3. 取り込んだリポジトリは信用しない。

## 2. 確かめたこと（2026-12-31）

rust-analyzer 0.3.3170（2026-12-28版）、Rust 1.100.1、2コア・メモリ7GBのLinux（aarch64）で、下の「隔離」の条件のまま実測した。

| | smoltcp | tokio |
|---|---|---|
| Rustの行数（全体） | 約6.2万 | 約19.8万 |
| 取り込み全体 | 約22秒 | 約44秒 |
| 索引DB | 8.5MB | 22MB |

最大メモリは、隔離せず標準の機能だけで試したとき、smoltcpが約1.35GB、tokioが約2.2GB。

本体コード（テスト以外）に出てくる名前のうち、定義そのものを除いた内訳（`npm run coverage`）：

| | smoltcp | tokio |
|---|---|---|
| リポジトリ内の定義へ飛べる | 75% | 45% |
| 標準ライブラリ・外部クレート | 22% | 32% |
| 索引にない | 3% | 23% |

tokioで索引にないのは、マクロの中、Windows専用、`tokio_unstable` のコード。

> 最初の調査では、索引に一度も現れないファイルを数え漏らし、「索引にない」を実際より小さく見積もっていた（smoltcp 6%、tokio 15%）。同じ条件で数え直すと15%と24%。その後、機能をすべて有効にして上の値になった。

**設計を左右した発見**

1. **標準ライブラリのソース（rust-src）が必須。** ないと型推論が崩れ、索引にない名前が約6倍に増える（smoltcp）。エラーにはならないので、気づきにくい。
2. **機能（feature）はすべて有効にする。** 標準で無効な機能のファイルは、丸ごと索引から抜ける。smoltcpでは全体の12.8%が2.5%に減った。
3. **設定ではビルドスクリプトの実行を止められない。** `cargo.buildScripts.enable` と `procMacro.enable` を `false` にしても `build.rs` は動いた。`scip` サブコマンドの実装で有効に固定されている。隔離は必須。
4. **依存を先に取得しておけば、通信を切った状態で索引を作れる。** 標準ライブラリの依存も要る。
5. `tcp.rs` は1万行を超える。ファイル全体を一度に描画しない。

**まだ確かめていないこと**
- 自宅マシン（とくにDocker Desktop）での動作
- iPhone実機での表示と操作感

## 3. 構成

```
スマホ (PWA)
   |  Tailscale
自宅マシン
   server (Node/TypeScript)
     |-- repos/   git の bare clone（表示するコードの出どころ）
     |-- yomi.db  予想・メモ・続きの位置（消してはいけない）
     |-- index/   コミットごとの索引 .db（作り直せる）
     `-- 索引ジョブ --> 使い捨てコンテナ
```

- デプロイは `make deploy`。待ち受けをsystemdのソケットに持たせ、入れ替えの間も通信を切らない。版ごとのフォルダに組み立て、データの写しで試してから切り替え、だめなら戻す。
- 言語はTypeScript。サーバーは `127.0.0.1` だけで待ち受け、`tailscale serve` で自分の端末に公開する。
- SQLiteは `better-sqlite3` を使う。索引と予想・メモは別ファイルにし、索引だけを消して作り直せるようにする。
- 表示するコードは必ず `git show <sha>:<path>` から読む。コンテナが書き換えたファイルは表示しない。
- keikoとは別リポジトリにする。

## 4. 取り込みと索引

状態は `cloning → fetching → indexing → ready`。索引に失敗したら `fallback` とし、読むことはできるようにする。

1. **clone**：ホストで bare clone（履歴なし）し、既定ブランチの先頭のSHAに固定する。フックやサブモジュールは動かさず、自分の認証情報も使わない。履歴はv0.2で足す。
2. **作業用コピー**：`git archive <sha>` を、ジョブ専用の一時ボリュームに展開する。`.gitattributes` での除外や変換は無効にする。
3. **依存の取得**（コンテナ、決めた宛先だけ通信可）：`cargo fetch`。標準ライブラリの依存も取る
4. **索引作り**（コンテナ、通信なし）：`rust-analyzer scip`。機能はすべて有効にする
5. **変換**（ホスト）：SCIPを読んで索引DBに入れ、一時ボリュームを消す。

**画面から頼まれた取り込み**（`src/jobs.ts`）
- 1つずつ、サーバーとは別のプロセス（`cli.ts add`）で動かす。変換が重く、同じプロセスでは読む画面まで止まるため。
- 頼まれたことは `job` に残す。デプロイや再起動で止めるときは、コンテナを片付けてから手放し、次に起動した版が最初からやり直す。
- いきなり落ちたら、残ったコンテナを消してやり直す。3回続いたらあきらめる。
- 直下に `Cargo.toml` がなければ、コンテナを使わずに `fallback` にする。

**コンテナの条件**（3と4の両方）
- 一般ユーザーで実行し、`--cap-drop=ALL`、`--security-opt=no-new-privileges`、`--read-only` を付ける
- 渡すのは一時ボリュームだけ。ホームディレクトリ、SSH鍵、GitHubのトークン、Claudeの認証情報、Dockerのソケットは渡さない
- 4では `--network=none` と `CARGO_NET_OFFLINE=true`
- 上限：メモリ6GB、CPU 2、プロセス数512、20分
- `RUSTUP_TOOLCHAIN` を固定し、リポジトリの `rust-toolchain.toml` を無視させる
- イメージにはRust、rust-src、rust-analyzerを版を固定して入れる。起動時にrust-srcの有無を確かめ、なければ失敗にする

3でも、リポジトリのコードが動く余地が残る（`.cargo/config.toml` でrustcを差し替えられるため）。そこで3のコンテナは外に出られないネットワークに置き、出口を小さなプロキシ（`container/egress.rs`）1つにする。通すのは `index.crates.io`、`static.crates.io`、`github.com` の443番だけ。ホスト自身や自宅LANには届かない（Docker 28以降の `gateway_mode_ipv4=isolated` を使う）。

制限の一覧は `src/sandbox.ts` が正。破れないことは `test/sandbox.docker.test.ts` で確かめる。

**変換の注意**
- 出力も信用しない。500MBを超えるもの、固定したコミットにないパス、範囲外の行は捨てる。
- 位置は `range`（3要素か4要素）と `typed_range` の両方を読む。今のrust-analyzerは前者だけを出す。
- 桁はUTF-8のバイト位置で来る。取り込み時にUTF-16の位置へ変換する。
- `local 12` のようなシンボルはファイル内だけで有効。ファイルのパスを前に付けて区別する。
- 同じシンボルに定義が複数あることがある（同じ型への複数の `From` 実装など）。1件に絞らず、候補を並べる。

## 5. データ構造

索引DB（`index/<owner>/<repo>/<sha>.db`）

```sql
CREATE TABLE file (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  lines INTEGER NOT NULL
);
CREATE TABLE symbol (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,       -- SCIPのシンボル。localはパスを前に付ける
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  signature TEXT NOT NULL DEFAULT '',
  doc TEXT NOT NULL DEFAULT '',
  external TEXT                   -- リポジトリ外ならクレート名
);
CREATE TABLE occurrence (
  file_id INTEGER NOT NULL REFERENCES file(id),
  line INTEGER NOT NULL,          -- 1始まり
  col INTEGER NOT NULL,           -- 0始まり、UTF-16
  end_col INTEGER NOT NULL,
  symbol_id INTEGER NOT NULL REFERENCES symbol(id),
  is_def INTEGER NOT NULL,
  body_from INTEGER,              -- 定義全体の範囲（定義のときだけ）
  body_to INTEGER
);
CREATE INDEX occ_pos ON occurrence(file_id, line);
CREATE INDEX occ_sym ON occurrence(symbol_id, is_def);
CREATE INDEX sym_name ON symbol(name);
```

本体DB（`yomi.db`）

```sql
CREATE TABLE repo (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL,             -- smoltcp-rs/smoltcp
  sha TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('cloning','fetching','indexing','ready','fallback','failed')),
  error TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (slug, sha)
);
-- コードの1か所。後でコミットを更新しても付け直せるよう、行の本文も持つ
CREATE TABLE anchor (
  id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL REFERENCES repo(id),
  path TEXT NOT NULL,
  line INTEGER NOT NULL,
  symbol_key TEXT,
  line_text TEXT NOT NULL
);
CREATE TABLE prediction (
  id INTEGER PRIMARY KEY,
  anchor_id INTEGER NOT NULL REFERENCES anchor(id),
  target_key TEXT,                -- 予想の対象にしたシンボル
  target_name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('what','why','break')),
  body TEXT NOT NULL,
  confidence TEXT NOT NULL CHECK (confidence IN ('high','mid','low')),
  parked INTEGER NOT NULL DEFAULT 0,  -- 後回しにした
  verdict TEXT CHECK (verdict IN ('hit','partial','miss','dropped')),
  evidence_id INTEGER REFERENCES anchor(id),
  lesson TEXT,                    -- 外れた理由
  created_at TEXT NOT NULL,
  judged_at TEXT,
  CHECK (verdict IS NULL OR verdict = 'dropped' OR evidence_id IS NOT NULL)
);
-- 答え合わせを待つ予想は、同時に1つだけ
CREATE UNIQUE INDEX prediction_active ON prediction(parked) WHERE verdict IS NULL AND parked = 0;
CREATE TABLE note (
  id INTEGER PRIMARY KEY,
  anchor_id INTEGER NOT NULL REFERENCES anchor(id),
  kind TEXT NOT NULL CHECK (kind IN ('got','question','improve')),
  body TEXT NOT NULL DEFAULT '',
  resolved_at TEXT,
  created_at TEXT NOT NULL
);
-- リポジトリごとの、最後に読んでいた所
CREATE TABLE position (
  repo_id INTEGER PRIMARY KEY REFERENCES repo(id),
  path TEXT NOT NULL,
  line INTEGER NOT NULL,
  label TEXT NOT NULL,            -- いた関数など
  at TEXT NOT NULL
);
-- 頼まれたか、動いている取り込み。終わったら消す
CREATE TABLE job (
  slug TEXT PRIMARY KEY,
  force INTEGER NOT NULL DEFAULT 0,
  tries INTEGER NOT NULL DEFAULT 0,
  pid INTEGER,                    -- 動かしているプロセス。待っている間は空
  beat_at TEXT,
  created_at TEXT NOT NULL
);
```

## 6. API

| | 内容 |
|---|---|
| `GET /api/repos` | 一覧。状態、取り込みの様子、続きの位置、未判定の予想と未解決の疑問の数 |
| `POST /api/repos` | URLを受け取り、取り込みの順番に入れる |
| `POST /api/repos/:id/position` | 読んでいる所を覚える |
| `GET /api/repos/:id` | 状態と、失敗の理由 |
| `GET /api/repos/:id/tree` | ファイル一覧 |
| `GET /api/repos/:id/file?path` | 行ごとの幅（高さの見積もり用）と、関数などの範囲 |
| `GET /api/repos/:id/code?path&from&to` | コードと、各行のタップできる名前（最大400行） |
| `GET /api/repos/:id/def?path&line&col` | 定義の候補 |
| `GET /api/repos/:id/refs?symbol&near&cursor` | 使用箇所。行ごとに1件、60件ずつ。読んでいるファイル（near）を先に出す |
| `GET /api/repos/:id/search?q&type` | `file` / `symbol` / `text`。80件まで |
| `GET /api/repos/:id/log` | 予想とメモの全部。絞り込みは画面で行う |
| `GET /api/active` | 答え合わせを待っている予想 |
| `POST /api/repos/:id/predictions`、`PATCH /api/predictions/:id` | 予想する。判定する、後回しにする |
| `POST /api/repos/:id/notes`、`PATCH`・`DELETE /api/notes/:id` | メモを残す。解決する、消す |

行の本文は画面から受け取らず、コミットから取る。

書き込みは、JSONで、`Origin` が開いている画面と同じものだけを受ける。`Host` は localhost、IPアドレス、点のない名前、`*.ts.net`、`YOMI_HOSTS` に書いた名前だけを受ける。ほかのサイトを開いたブラウザから書き込まれるのを防ぐため。

定義の答え方は4種類に分ける。
- `exact`：索引で見つかった（複数なら全部返す）
- `guess`：文字の一致で見つけた。画面に「推定」と出し、そうした理由（索引がない、など）も伝える
- `external`：リポジトリの外。クレート名と、公式ドキュメントへのリンクを出す
- `none`：見つからない

## 7. 画面

**入口**：前回の続き、リポジトリ一覧、URLの追加。開いたら1タップで続きに戻れる。取り込みの間は、様子を2秒ごとに描き直す。読んでいる所は、3秒止まったときと、画面を離れるときに送る。

**探す**：名前、ファイル、中身の3つ。打つたびに探す。
- 名前は、完全一致、先頭一致、それ以外の順。テストは後ろ。`Socket::process` のように持ち主も書ける。
- ファイルは、空白で区切った言葉を全部含むもの。中身は、大文字を含めて打ったときだけ、大文字と小文字を区別する。コード、テスト、文書の順。
- 言葉はURLに残す。結果から飛んで戻ると、同じ結果と位置に戻る。

**読む画面**

```
< 戻る   tcp.rs                 [探す]
impl Socket > process    2033 / 10633
----------------------------------------
  self.set_state(State::SynReceived);
  self.timer.set_for_idle(cx.now(),
    self.keep_alive);
----------------------------------------
 set_state                  (タップで開く)
 fn set_state(&mut self,
              state: State)
 [ここに開く] [予想して開く] [飛ぶ]
 [使用箇所 23] [メモ]
----------------------------------------
```

- 名前をタップするとシートが開き、署名と説明が出る。名前以外の場所なら、その行の名前をボタンで並べる。
- **「ここに開く」が基本。** 押した行のすぐ下に、定義の周辺だけをセクションで開く（PRの画面のような形）。元の文脈が画面に残る。使用箇所や、複数ある候補も同じように開く。
  - 見出しを押すと畳む。見出しは上に張り付くので、読んでいる途中でも畳める。畳むと、開いた元の行に戻る。
  - 前後に20行ずつ、または関数の終わりまで広げられる。
  - セクションの中の名前から、その下にさらに開ける。2つ以上あるときは、帯に「全部たたむ」を出す。
  - 開いたものは、別のファイルへ行って戻っても残る。ページを読み込み直すと消える。
- 「飛ぶ」はファイルごと移動する。元の位置は戻る道に積み、戻るとスクロール位置も元に戻る。
- 長い行は字下げを保って折り返す。横スクロールはなし。`::` や `(`、`.` の切れ目で折り、名前の途中では折らない。
- **色は、名前の種類で分ける**：型、関数、マクロ、定数と値、フィールド、モジュール。索引の種類を使うので、形だけでは分からないもの（フィールドと変数など）も見分けられる。ローカル変数、引数、記号は地の色のままにし、よそから来た名前を目立たせる。`self` は数が多いので控えめにする。定義は太字。どの色も、背景とのコントラストを4.5以上にする。
- 索引がない所では、字句だけで色を付け（Go、TypeScript、Python、C、Javaなど）、名前を押すと文字の一致で定義を探す。変数と引数は、いる関数の中だけで探す。
- 狭い画面では、字下げの幅を半分に詰める。行番号は行の横に置かず、上の帯に出す。どちらもコードの幅をかせぐため。
- 索引にないファイルでは、行を押したときに理由を伝える。
- 上に、いまいる `impl` と関数を固定表示する。
- コードは200行ずつ、近づいたら読み込む。古いブラウザでも動くよう、`content-visibility` には頼らない。遠くなった行は捨て、上の高さが変わっても、見ている行は動かさない。
- 戻る道はブラウザの履歴に載せる。画面の端からのスワイプでも戻れる。

- 説明のコメントは「説明を読む」に畳んでおく。答えそのものなので、先に自分で考えられるようにするため。
- 名前のない行（コメントなど）にもメモを残せる。
- 予想やメモのある行には、左に小さな印を付ける。赤は外れ、黄は未解決の疑問、輪は未判定。

**記録の画面**：未判定の予想、外れ、疑問、改善案で絞り込む。「外れ」では「自信があったのに外れた」ものを先に出す。タップするとその行へ飛ぶ。

## 8. 予想の流れ

1. シートの「予想して開く」で、型を1つ選ぶ：**何をする？／なぜここで？／ないと何が壊れる？**
2. 一言書いて、自信（高・中・低）を押す。それが送信を兼ねていて、押すと行の下に定義が開く。
3. 判定するまで、画面の下に予想が残る。別の場所へ移動しても、読み込み直しても消えない。
4. 「答え合わせ」を押し、根拠になった行をタップして、「当たり・一部・外れ」を選ぶ。**根拠の行がないと判定できない**。自己採点が甘くなるのを防ぐため。
5. 一部か外れなら「何を勘違いしていた？」を一言残す（空でもよい）。一度付けた判定は変えられない。

- 答え合わせを待つ予想は、同時に1つ。新しく始めると、前の予想は自動で後回しになる。「記録」の「未判定」から戻せる。
- 保存に失敗しても、シートを閉じても、書きかけの文字は消さない。
- 正解率は大きく出さない。当てやすい予想ばかりになるのを避ける。目立たせるのは「自信が高かったのに外れた」もの。

## 9. 完了条件

**索引**（smoltcp、`e560112220f1f78fd254abddd433ced7b3fb6259`）
- [x] 本体コードの名前のうち、索引にないものが6%以下（実測2.5%。索引にないファイルの名前も数える）
- [x] 索引用コンテナから、外部への通信とホストのホームの読み取りができないことをテストで確認
- [x] `build.rs` が失敗する・終わらないリポジトリでも、止まらずに読める状態になる

**読む**
- [x] 定義、使用箇所、戻るを10回続けても、最初の行とスクロール位置に戻れる
- [ ] 「飛ぶ」を押してから表示まで、Tailscale経由で95%が500ミリ秒以内（模擬では240回すべて260ミリ秒以内。往復60ミリ秒、CPU 4分の1）
- [ ] `src/socket/tcp.rs`（10,633行）の末尾まで、引っかからずに読める（ブラウザでは確認済み。実機の感触は未確認）
- [x] 日本語や絵文字を含む行でも、タップした名前がずれない

**予想とメモ**
- [x] 予想を始めてから開くまで、文字入力を除いて4タップ以内（2タップ）
- [x] サーバーを再起動しても、索引を作り直しても、予想とメモが残る

**検索と推定**
- [x] 検索は1秒以内に返る（tokioで0.5秒以下）
- [x] 索引のないコードで、名前を無作為に押して9割以上に候補が出る（gorilla/muxの2ファイルで240か所のうち227。pallets/clickは標準ライブラリの名前が多く、120か所のうち98。正しさは目で見た範囲だけ）
- [x] 画面から頼んだ取り込みが、途中で再起動しても終わる

**使ってみての判断（2週間後）**
- 続ける：判定した予想が10件以上あり、外れを1回以上見返した
- 見直す：読んではいるが予想を使っていない → 予想の入り口を作り直す
- やめる：週に2回も開いていない

## 10. 実装の順番

| PR | 内容 |
|---|---|
| 1 | 取り込み、コンテナでの索引、SQLiteへの変換、解決率を測るコマンド |
| 2 | 読む画面、ジャンプ、使用箇所、戻る |
| 3 | 予想とメモ、記録の画面 |
| 4 | 検索、文字一致での代用、入口の画面 |

各PRには、テストの結果と、幅390pxで実際に動かしたスクリーンショットを付ける。PR 1で索引の完了条件を満たせなければ、2に進む前に設計を見直す。

## 11. 後の版

- **v0.2**：Claudeが予想に反論する。行 → コミット → PR → 議論をたどる
- **v0.3**：図。矢印ごとに根拠の行を持たせ、自分で並べた後に差分を見せる
- **v0.4**：Issueを部品ごとに集めた現状の地図
- **未定**：Goの対応、外れた予想をkeikoの復習に送る、コミットの更新とメモの付け直し
