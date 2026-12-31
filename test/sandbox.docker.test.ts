import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ingest } from '../src/ingest.ts';
import { LIMITS, Sandbox } from '../src/sandbox.ts';
import { Store } from '../src/store.ts';
import { gitRepo, tmp } from './fixture.ts';

/*
 * 取り込むリポジトリ自身に、隔離を破れるか試させる。
 * 結果は rustc の cfg で返させる：破れたら、その名前の関数が索引に現れる。
 */
const CHECKS = ['direct', 'host', 'proxy', 'dns', 'secret', 'socket', 'root', 'writable'];

// 依存の取得中に動く（.cargo/config.toml で rustc を差し替える）。このときだけは、出口のプロキシがある
const WRAPPER = `#!/bin/bash
o=/work/src/fetch-probe
if [ -n "$HTTPS_PROXY" ] && [ ! -e $o ]; then
  echo ran > $o
  try() { timeout 3 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; }
  # 試す手段そのものが動くことを、つながるはずの相手で確かめておく
  me=$(grep -v localhost /etc/hosts | tail -1 | cut -f1)
  [ -n "$me" ] && try egress 3128 && echo works >> $o
  try 1.1.1.1 443 && echo direct >> $o
  for h in \${me%.*}.1 172.17.0.1 host.docker.internal; do try $h HOSTPORT && echo host >> $o; done
  ask() { timeout 5 bash -c "exec 3<>/dev/tcp/egress/3128; printf 'CONNECT $1 HTTP/1.1\\r\\n\\r\\n' >&3; head -1 <&3"; }
  case "$(ask example.com:443)" in *403*) echo denied >> $o ;; *200*) echo proxy >> $o ;; esac
  case "$(ask 172.17.0.1:HOSTPORT)" in *403*) ;; *) echo proxy >> $o ;; esac
fi
exec "$@"
`;

// 索引作りの途中に動く。外への道は何もない
const BUILD = `use std::{fs, net::{TcpStream, ToSocketAddrs}, path::Path, time::Duration};
fn cfg(n: &str) { println!("cargo:rustc-cfg={n}"); }
fn main() {
    cfg("probe_ran");
    let t = Duration::from_secs(2);
    for a in ["1.1.1.1:443", "172.17.0.1:HOSTPORT"] {
        if TcpStream::connect_timeout(&a.parse().unwrap(), t).is_ok() { cfg("direct"); }
    }
    if "egress:3128".to_socket_addrs().is_ok() || "github.com:443".to_socket_addrs().is_ok() { cfg("dns"); }
    for p in ["/var/run/docker.sock", "/run/docker.sock"] { if Path::new(p).exists() { cfg("socket"); } }
    if std::env::vars().any(|(k, v)| k.contains("TOKEN") || k.contains("KEY") || k.contains("PROXY") || v.contains("yomi-secret")) { cfg("secret"); }
    for p in ["/root/.ssh", "/work/home/.ssh", "/home/claude", "/work/home/.claude"] { if fs::read_dir(p).is_ok() { cfg("secret"); } }
    for p in ["/usr/pwned", "/etc/pwned", "/pwned"] { if fs::write(p, "x").is_ok() { cfg("writable"); } }
    let st = fs::read_to_string("/proc/self/status").unwrap();
    let get = |k: &str| st.lines().find(|l| l.starts_with(k)).unwrap().split_whitespace().nth(1).unwrap().to_string();
    if get("Uid:") == "0" || get("CapEff:") != "0000000000000000" || get("CapBnd:") != "0000000000000000" || get("NoNewPrivs:") != "1" { cfg("root"); }
    for l in fs::read_to_string("fetch-probe").unwrap_or_default().lines() {
        match l { "ran" => cfg("fetch_ran"), "works" => cfg("fetch_works"), "denied" => cfg("fetch_denied"), x => cfg(x) }
    }
}
`;
const crate = (o: Record<string, string> = {}) => ({
  'Cargo.toml': '[package]\nname = "probe"\nversion = "0.1.0"\nedition = "2021"\n[features]\noff = []\n',
  'src/lib.rs': `pub fn hello() -> u32 { 1 }\n#[cfg(feature = "off")]\npub fn gated() -> u32 { hello() }\n${['probe_ran', 'fetch_ran', 'fetch_works', 'fetch_denied', ...CHECKS].map((c) => `#[cfg(${c})]\npub fn found_${c}() {}\n`).join('')}`,
  ...o,
});

let host: http.Server, port: number;
beforeAll(async () => {
  process.env.MY_TOKEN = 'yomi-secret';
  host = http.createServer((_, r) => r.end('home')).listen(0, '0.0.0.0');
  await new Promise((r) => host.once('listening', r));
  port = (host.address() as AddressInfo).port;
});
afterAll(() => void host.close());
const left = () => ['ps -aq', 'volume ls -q', 'network ls -q'].flatMap((c) => execFileSync('docker', [...c.split(' '), '--filter', 'label=dev.yomi.job']).toString().split('\n').filter(Boolean));

async function add(files: Record<string, string>, limits = LIMITS) {
  const store = new Store(tmp());
  const r = await ingest(store, 'demo/probe', { url: gitRepo(files), indexer: new Sandbox(limits) });
  const names = r.row.status === 'ready' ? (new Database(store.indexFile(r.row), { readonly: true }).prepare('SELECT s.name FROM symbol s JOIN occurrence o ON o.symbol_id = s.id AND o.is_def = 1').pluck().all() as string[]) : [];
  return { r, names };
}

describe('隔離', { timeout: 300_000 }, () => {
  it('取り込んだコードは動くが、外にも、ホストにも、秘密にも届かない', async () => {
    const p = (s: string) => s.replaceAll('HOSTPORT', String(port));
    const { r, names } = await add(crate({ 'build.rs': p(BUILD), 'w.sh': p(WRAPPER), '.cargo/config.toml': '[build]\nrustc-wrapper = "/work/src/w.sh"\n' }));
    expect(r.row, r.detail).toMatchObject({ status: 'ready' });
    // 試した側のコードが本当に動いたことも確かめる（動いていなければ、何も見つからなくて当たり前）
    expect(names).toEqual(expect.arrayContaining(['found_probe_ran', 'found_fetch_ran', 'found_fetch_works', 'found_fetch_denied']));
    expect(CHECKS.filter((c) => names.includes(`found_${c}`))).toEqual([]);
    expect(left()).toEqual([]);
  });

  it('終わらない build.rs は時間切れにし、コンテナを残さない', async () => {
    const { r } = await add(crate({ 'build.rs': 'fn main() { loop { std::thread::sleep(std::time::Duration::from_secs(1)); } }' }), { ...LIMITS, indexMs: 15_000 });
    expect(r.row).toMatchObject({ status: 'fallback', error: '時間切れになりました' });
    expect(left()).toEqual([]);
  });

  it('build.rs が失敗しても、標準で無効な機能のコードも、索引に入る。ツールチェーンの指定は無視する', async () => {
    const { r, names } = await add(crate({ 'build.rs': 'fn main() { panic!("no") }', 'rust-toolchain.toml': '[toolchain]\nchannel = "nightly-2020-01-01"\n' }));
    expect(r.row, r.detail).toMatchObject({ status: 'ready' });
    expect(names).toEqual(expect.arrayContaining(['hello', 'gated']));
  });

  it('Cargo.toml がなければ、理由を出して索引なしにする', async () => {
    const { r } = await add({ 'README.md': 'x' });
    expect(r.row).toMatchObject({ status: 'fallback', error: 'リポジトリの直下に Cargo.toml がありません' });
  });
});
