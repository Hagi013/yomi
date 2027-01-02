#!/usr/bin/env bash
# 本物の systemd で、デプロイを通しで試す。CI でだけ動かす（systemd に yomi を登録するため）。
set -euo pipefail
[ -n "${CI:-}" ] || { echo 'CI 専用です' >&2; exit 2; }
cd "$(dirname "$0")/.."
URL=http://127.0.0.1:8790
version() { curl -fsS "$URL/api/health" | sed -E 's/.*"version":"([^"]*)".*/\1/'; }
expect() { [ "$1" = "$2" ] || { echo "NG：$3（期待 $2、実際 $1）" >&2; exit 1; }; echo "OK：$3"; }
commit() { git -c user.name=t -c user.email=t@example.com commit -qam "$1"; git rev-parse --short=12 HEAD; }

echo '--- 手で起動したものが残っている所から、準備する'
npm ci --no-audit --no-fund --loglevel=error; npm run --silent build
nohup npm start > /tmp/manual.log 2>&1 &
for _ in $(seq 50); do curl -fs "$URL/api/health" >/dev/null && break; sleep 0.2; done
expect "$(version)" dev '手で起動した版が動いている'
first=$(git rev-parse --short=12 HEAD)
REF=HEAD make setup
expect "$(version)" "$first" '準備が済み、最初の版が動いている'
make status >/dev/null; make list >/dev/null

echo '--- 取り込んで、予想を1つ残す'
make add REPO=smoltcp-rs/smoltcp
curl -fsS -H 'content-type: application/json' -d '{"at":{"path":"src/lib.rs","line":1},"kind":"what","body":"残るはず","confidence":"high"}' "$URL/api/repos/1/predictions" >/dev/null

echo '--- 画面から取り込みを頼み、途中で起動し直しても、最後まで終わる'
state() { curl -fsS "$URL/api/repos/2" | node -pe 'const r = JSON.parse(require("fs").readFileSync(0)); `${r.status} ${r.job} ${r.error}`'; }
curl -fsS -H 'content-type: application/json' -d '{"url":"https://github.com/tokio-rs/mio"}' "$URL/api/repos" >/dev/null
for _ in $(seq 100); do [[ $(state) != 'indexing run'* ]] || break; sleep 0.2; done
[[ $(state) == 'indexing run'* ]] || { echo "NG：取り込みが始まらない（$(state)）" >&2; exit 1; }
make restart
for _ in $(seq 180); do [[ $(state) == *' run '* || $(state) == *' wait '* ]] || break; sleep 1; done
expect "$(state)" 'ready null null' '再起動をまたいで、取り込みが終わった'
expect "$(docker ps -q --filter label=dev.yomi.job | wc -l)" 0 '取り込みのコンテナが残っていない'

echo '--- 読み続けながら、新しい版を出す'
( n=0; bad=0; while [ ! -e /tmp/stop ]; do n=$((n+1)); curl -fs --max-time 20 "$URL/api/repos/1/code?path=src/lib.rs&from=1&to=50" >/dev/null || bad=$((bad+1)); done; echo "$n $bad" > /tmp/result ) &
load=$!
echo '<!-- v2 -->' >> web/index.html; second=$(commit v2)
REF=HEAD make deploy
expect "$(version)" "$second" '新しい版に切り替わった'
make restart
touch /tmp/stop; wait "$load"; read -r n bad < /tmp/result
echo "通信 $n 回、失敗 $bad 回"
[ "$n" -gt 50 ] || { echo 'NG：試した回数が少なすぎる' >&2; exit 1; }
expect "$bad" 0 '入れ替えと再起動の間、通信が1つも切れない'
[[ $(curl -fsS "$URL/api/active") == *残るはず* ]]; echo 'OK：予想が残っている'

echo '--- 起動しない版は、切り替える前に止める'
echo 'throw new Error("壊れた版");' >> src/main.ts; commit broken >/dev/null
if REF=HEAD make deploy; then echo 'NG：壊れた版が通った' >&2; exit 1; fi
expect "$(version)" "$second" '前の版のまま動いている'

echo '--- systemd の下でだけ起動しない版は、自動で戻す'
git -c user.name=t -c user.email=t@example.com revert --no-edit HEAD >/dev/null
sed -i 's/^const given = .*/if (process.env.LISTEN_FDS) process.exit(1);\n&/' src/main.ts; commit broken2 >/dev/null
if REF=HEAD make deploy; then echo 'NG：壊れた版が通った' >&2; exit 1; fi
expect "$(version)" "$second" '自動で前の版に戻った'

echo '--- 1つ前に戻す'
make rollback
expect "$(version)" "$first" '最初の版に戻った'
ls data/backups/yomi-*.db >/dev/null; echo 'OK：デプロイの前の写しがある'
[[ $(curl -fsS "$URL/api/active") == *残るはず* ]]; echo 'OK：戻しても予想が残っている'
make stop; if curl -fs "$URL/api/health"; then exit 1; fi; make restart
expect "$(version)" "$first" '止めてから動かせる'
