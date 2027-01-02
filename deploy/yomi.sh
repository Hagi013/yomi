#!/usr/bin/env bash
# make から呼ぶ。使い方は Makefile を見る。
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
BASE=$ROOT/.deploy
# shellcheck source=/dev/null
if [ -f "$ROOT/.env" ]; then set -a; . "$ROOT/.env"; set +a; fi
DATA=${YOMI_DATA:-$ROOT/data}
IMAGE=${YOMI_IMAGE:-yomi-indexer}
KEEP_RELEASES=3
KEEP_BACKUPS=10
UNITS=/etc/systemd/system

PORT=${PORT:-8790}
URL=http://127.0.0.1:$PORT

say() { printf '\033[1m== %s\033[0m\n' "$*"; }
ok() { printf '  OK  %s\n' "$*"; }
warn() { printf '  注意 %s\n' "$*" >&2; }
die() { printf '\033[31m中止：%s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" != 0 ] || die 'root ではなく、普段のユーザーで実行してください（必要な所だけ sudo を使います）'

installed() { [ -f "$UNITS/yomi.service" ] && [ -f "$UNITS/yomi.socket" ]; }
need_setup() { installed || die 'まだ準備ができていません。先に make setup を実行してください'; }
release_of() { readlink "$BASE/$1" 2>/dev/null | sed 's#.*/##' || true; }

# ───────── 確かめる ─────────
doctor() {
  local bad=0 v
  say '動かすのに必要なもの'
  v=$(node -p 'process.versions.node' 2>/dev/null || echo 0)
  if [ "${v%%.*}" -ge 22 ]; then ok "Node $v"; else warn "Node 22 以降が必要です（いまは $v）"; bad=1; fi
  for c in git curl flock; do command -v "$c" >/dev/null || { warn "$c が入っていません"; bad=1; }; done

  if ! v=$(docker version --format '{{.Server.Version}}' 2>&1); then
    if [[ $v == *permission\ denied* ]]; then warn "Docker を使う権限がありません。sudo usermod -aG docker $USER のあと、ログインし直してください"
    else warn 'Docker につながりません。起動しているか確かめてください'; fi
    bad=1
  elif [ "${v%%.*}" -lt 28 ]; then warn "Docker 28 以降が必要です（いまは $v）"; bad=1
  else
    ok "Docker $v"
    if grep -qsE '"iptables"[[:space:]]*:[[:space:]]*false' /etc/docker/daemon.json; then
      warn '/etc/docker/daemon.json に "iptables": false があります。コンテナの通信と隔離が働かないので、消してください'
      bad=1
    elif timeout 60 docker run --rm busybox nslookup github.com >/dev/null 2>&1; then ok 'コンテナから外へ通信できる'
    else warn 'コンテナから外の名前を引けません。/etc/docker/daemon.json の dns を確かめてください'; bad=1; fi
  fi
  [ "$bad" = 0 ] || die '上の点を直してから、もう一度実行してください'
}

# ───────── 組み立てる ─────────
# 索引用のイメージ。container/ の中身が変わったときだけ作り直す
image() {
  local ref=$1 want have dir
  want=$(git -C "$ROOT" rev-parse "$ref:container")
  have=$(docker image inspect --format '{{index .Config.Labels "dev.yomi.container"}}' "$IMAGE" 2>/dev/null || true)
  if [ "$want" = "$have" ]; then ok '索引用のイメージは、前と同じ'; return; fi
  say '索引用のイメージを作る'
  dir=$(mktemp -d)
  git -C "$ROOT" archive "$ref:container" | tar -x -C "$dir"
  docker build -t "$IMAGE" --label "dev.yomi.container=$want" "$dir" || { rm -rf "${dir:?}"; die 'イメージを作れませんでした'; }
  rm -rf "${dir:?}"
}

# 1つの版を、独立したフォルダに組み立てる。動いている版には触らない
build() {
  local sha=$1 dir=$BASE/releases/$1
  if [ -f "$dir/RELEASE" ]; then ok "$sha は組み立て済み"; return; fi
  say "$sha を組み立てる"
  mkdir -p "$BASE/releases"
  [ ! -e "$dir" ] || rm -rf "${BASE:?}/releases/${sha:?}"
  mkdir "$dir"
  git -C "$ROOT" archive "$sha" | tar -x -C "$dir"
  (cd "$dir" && npm ci --no-audit --no-fund --loglevel=error && npm run --silent build) || die '組み立てに失敗しました。動いている版はそのままです'
  echo "$sha" > "$dir/RELEASE"
}

health() { curl -fsS --noproxy '*' --max-time "${2:-5}" "$1/api/health" 2>/dev/null || true; }

backup() {
  local code=$1 to
  [ -f "$DATA/yomi.db" ] || return 0
  mkdir -p "$DATA/backups"
  to=$DATA/backups/yomi-$(date +%Y%m%d-%H%M%S).db
  (cd "$code" && node --import tsx src/backup.ts "$DATA/yomi.db" "$to") || die '予想とメモを写し取れませんでした。動いている版はそのままです'
  # 古い写しから消す
  find "$DATA/backups" -maxdepth 1 -name 'yomi-*.db' -type f | sort | head -n -"$KEEP_BACKUPS" | while read -r f; do rm -f -- "$f"; done
  echo "$to"
}

# 本番に出す前に、データの写しを使って、別のポートで動かしてみる
rehearse() {
  local sha=$1 copy=$2 dir=$BASE/releases/$1 tmp pid at='' got=''
  say '別のポートで動かしてみる'
  tmp=$(mktemp -d)
  mkdir "$tmp/data"
  [ -z "$copy" ] || cp "$copy" "$tmp/data/yomi.db"
  (cd "$dir" && exec env PORT=0 HOST=127.0.0.1 YOMI_NO_JOBS=1 YOMI_DATA="$tmp/data" node --import tsx src/main.ts) > "$tmp/log" 2>&1 &
  pid=$!
  for _ in $(seq 50); do
    at=$(grep -oE 'http://127\.0\.0\.1:[0-9]+' "$tmp/log" | head -1 || true)
    [ -z "$at" ] || break
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.2
  done
  [ -z "$at" ] || got=$(health "$at")
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  if [ "$got" != "{\"ok\":true,\"version\":\"$sha\"}" ]; then
    sed 's/^/    /' "$tmp/log" >&2
    rm -rf "${tmp:?}"
    die "$sha は正しく動きませんでした。動いている版はそのままです"
  fi
  rm -rf "${tmp:?}"
  ok '正しく動いた'
}

# ───────── 切り替える ─────────
point() { ln -sfn "releases/$2" "$BASE/$1.new" && mv -Tf "$BASE/$1.new" "$BASE/$1"; }

restart_to() {
  local sha=$1 got=''
  sudo systemctl reset-failed yomi.service yomi.socket 2>/dev/null || true
  sudo systemctl start yomi.socket || return 1
  sudo systemctl restart yomi.service || return 1
  for _ in $(seq 20); do
    got=$(health "$URL" 2)
    [ "$got" != "{\"ok\":true,\"version\":\"$sha\"}" ] || return 0
    sleep 0.5
  done
  return 1
}

switch() {
  local sha=$1 old
  old=$(release_of current)
  say "$sha に切り替える"
  point current "$sha"
  if restart_to "$sha"; then
    [ -z "$old" ] || [ "$old" = "$sha" ] || point previous "$old"
    ok "$sha が動いています"
    return
  fi
  sudo journalctl -u yomi.service -n 20 --no-pager >&2 || true
  if [ -z "$old" ] || [ "$old" = "$sha" ]; then die "$sha が起動しません"; fi
  warn "$sha が起動しないので、$old に戻します"
  point current "$old"
  restart_to "$old" || die "$old にも戻せませんでした。make logs で確かめてください"
  die "$sha は出せませんでした。$old に戻して動いています"
}

prune() {
  local cur prev n=0 d name
  cur=$(release_of current); prev=$(release_of previous)
  while read -r d; do
    name=${d##*/}
    [[ $name =~ ^[0-9a-f]{12}$ ]] || continue
    n=$((n + 1))
    if [ "$n" -le "$KEEP_RELEASES" ] || [ "$name" = "$cur" ] || [ "$name" = "$prev" ]; then continue; fi
    rm -rf "${BASE:?}/releases/${name:?}"
  done < <(find "$BASE/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -rn | cut -d' ' -f2-)
}

deploy() {
  local ref=${REF:-origin/main} sha copy before
  need_setup
  exec 9> "$BASE/lock"
  flock -n 9 || die 'ほかのデプロイが動いています'
  say "$ref を取り込む"
  git -C "$ROOT" fetch --quiet origin || die 'GitHub から取得できませんでした'
  # main を触らずに使っているなら、手元も新しくする（このスクリプト自身も含む）
  if [ "$ref" = origin/main ] && [ "$(git -C "$ROOT" branch --show-current)" = main ] && [ -z "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ]; then
    before=$(git -C "$ROOT" rev-parse HEAD:deploy)
    git -C "$ROOT" merge --quiet --ff-only origin/main || warn '手元の main を進められませんでした。デプロイは続けます'
    if [ "$before" != "$(git -C "$ROOT" rev-parse HEAD:deploy)" ] && [ -z "${YOMI_AGAIN:-}" ]; then
      flock -u 9
      YOMI_AGAIN=1 exec "$ROOT/deploy/yomi.sh" deploy
    fi
  fi
  [ -z "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ] || warn 'コミットしていない変更は、デプロイに入りません'
  sha=$(git -C "$ROOT" rev-parse --short=12 --verify --quiet "$ref^{commit}") || die "$ref が見つかりません"
  git -C "$ROOT" cat-file -e "$sha:src/backup.ts" 2>/dev/null || die "$sha は、デプロイに対応する前の版です。main に最新のPRをマージしてください"
  ok "$sha $(git -C "$ROOT" log -1 --format=%s "$sha")"
  if [ "$sha" = "$(release_of current)" ] && [ "$(health "$URL" 3)" = "{\"ok\":true,\"version\":\"$sha\"}" ]; then
    image "$sha"
    ok 'もう動いている版です'
    return
  fi
  build "$sha"
  image "$sha"
  copy=$(backup "$BASE/releases/$sha")
  [ -z "$copy" ] || ok "予想とメモを写した：${copy#"$ROOT"/}"
  rehearse "$sha" "$copy"
  switch "$sha"
  prune
}

rollback() {
  need_setup
  exec 9> "$BASE/lock"
  flock -n 9 || die 'ほかのデプロイが動いています'
  local to
  to=$(release_of previous)
  if [ -z "$to" ] || [ ! -f "$BASE/releases/$to/RELEASE" ]; then die '戻せる版がありません'; fi
  switch "$to"
}

# ───────── 準備する ─────────
units() {
  local u changed=0
  say 'systemd に登録する'
  for u in yomi.socket yomi.service; do
    sed -e "s#@ROOT@#$ROOT#g" -e "s#@DATA@#$DATA#g" -e "s#@USER@#$USER_NAME#g" -e "s#@NODE@#$(readlink -f "$(command -v node)")#g" -e "s#@PORT@#$PORT#g" "$ROOT/deploy/$u" > "$BASE/$u"
    if ! cmp -s "$BASE/$u" "$UNITS/$u"; then sudo install -m 644 "$BASE/$u" "$UNITS/$u"; changed=1; fi
  done
  [ "$changed" = 0 ] || sudo systemctl daemon-reload
  sudo systemctl enable --quiet yomi.socket yomi.service
  ok 'マシンを再起動しても、自動で動きます'
}

# nohup などで手で起動した yomi が残っていると、ポートがふさがっているので止める
stop_manual() {
  local pid cwd
  for pid in $(pgrep -u "$(id -u)" -f 'src/main\.ts' || true); do
    cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || true)
    [ "$cwd" = "$ROOT" ] || continue
    kill -TERM "$pid" 2>/dev/null || true
    ok "手で起動していた yomi（$pid）を止めた"
  done
  for _ in $(seq 60); do
    [ -n "$(ss -ltnH "sport = :$PORT")" ] || return 0
    sleep 0.2
  done
  die "ポート $PORT を、ほかのプログラムが使っています（sudo ss -ltnp で確かめられます）"
}

expose() {
  say 'Tailscale で自分の端末に公開する'
  if ! command -v tailscale >/dev/null; then warn 'tailscale が入っていないので、飛ばします'; return; fi
  local now
  now=$(sudo tailscale serve status 2>/dev/null || true)
  if [[ $now == *"127.0.0.1:$PORT"* ]]; then ok 'もう公開してあります'
  elif [[ $now == *proxy* ]]; then
    warn 'ほかのものを公開中なので、上書きしません。別のポートで公開するには：'
    warn "  sudo tailscale serve --bg --https=8443 $PORT"
    return
  else sudo tailscale serve --bg "$PORT"; fi
  sudo tailscale serve status | grep -oE 'https://[^ ]+' | head -1 | sed 's/^/  開く：/' || true
}

setup() {
  USER_NAME=$(id -un)
  doctor
  mkdir -p "$BASE/releases" "$DATA"
  if ! systemctl is-active --quiet yomi.socket; then stop_manual; fi
  units
  deploy
  expose
}

status() {
  need_setup
  local h
  h=$(health "$URL" 5)
  echo "動いている版：$(release_of current)　$(git -C "$ROOT" log -1 --format='%s（%cd）' --date=format:'%m/%d %H:%M' "$(release_of current)" 2>/dev/null || true)"
  echo "戻せる版　　：$(release_of previous)"
  echo "応答　　　　：${h:-ありません}"
  systemctl --no-pager --lines=0 status yomi.service | sed -n '1,12p' || true
  [ -n "$h" ]
}

# 取り込みなどのコマンドは、動いている版のコードで実行する
run() {
  local dir=$BASE/current
  [ -d "$dir" ] || dir=$ROOT
  cd "$dir" && YOMI_DATA=$DATA exec node --import tsx src/cli.ts "$@"
}

cmd=${1:-}
[ $# = 0 ] || shift
case $cmd in
  setup | deploy | rollback | status | doctor | expose) "$cmd" ;;
  backup) need_setup; to=$(backup "$BASE/current"); ok "写した：$to" ;;
  restart) need_setup; restart_to "$(release_of current)" || die '起動しません。make logs で確かめてください'; ok '起動し直した' ;;
  stop) need_setup; sudo systemctl stop yomi.socket yomi.service; ok '止めた。make restart で動かせます' ;;
  logs) sudo journalctl -u yomi.service -n "${N:-100}" --no-pager ${FOLLOW:+-f} ;;
  add) [ -n "${REPO:-}" ] || die '使い方：make add REPO=smoltcp-rs/smoltcp'; run add "$REPO" ${FORCE:+--force} ;;
  list) run list ;;
  coverage) [ -n "${REPO:-}" ] || die '使い方：make coverage REPO=smoltcp-rs/smoltcp'; run coverage "$REPO" ;;
  *) die "知らないコマンドです：$cmd" ;;
esac
