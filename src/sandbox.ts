import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import { run, RunError } from './run.ts';

export const IMAGE = process.env.YOMI_IMAGE ?? 'yomi-indexer';
/** 動かしているプロセスの番号を値にして付ける。いきなり落ちたときに、残りを探して消すため */
const JOB = 'dev.yomi.job', LABEL = `${JOB}=${process.pid}`;
const MIN = 60_000;

/** ネットワークの isolated（ホストにも届かせない）が使える版 */
const MIN_DOCKER = 28;

/** 依存の取得で通す宛先。ここ以外へは出られない */
const ALLOW = ['index.crates.io:443', 'static.crates.io:443', 'github.com:443'];

export type Limits = { memory: string; cpus: string; fetchMs: number; indexMs: number; maxIndexBytes: number };
export const LIMITS: Limits = {
  memory: process.env.YOMI_MEMORY ?? '6g',
  cpus: process.env.YOMI_CPUS ?? '2',
  fetchMs: 10 * MIN,
  indexMs: 20 * MIN,
  maxIndexBytes: 500_000_000,
};

export type Step = 'fetching' | 'indexing';
export class IndexError extends Error {
  constructor(readonly step: Step, message: string, readonly detail = '') {
    super(message);
  }
}

const docker = (args: string[], o?: Parameters<typeof run>[2]) => run('docker', args, o);
const quiet = (args: string[]) => docker(args, { timeoutMs: MIN, cleanup: true }).catch(() => undefined);

/** 片付ける間もなく落ちたプロセスが残したものを消す */
export async function sweep(pid: number): Promise<void> {
  for (const [list, remove] of [[['ps', '-aq'], ['rm', '-f']], [['network', 'ls', '-q'], ['network', 'rm']], [['volume', 'ls', '-q'], ['volume', 'rm', '-f']]] as const) {
    const ids = (await quiet([...list, '--filter', `label=${JOB}=${pid}`]))?.toString().split('\n').filter(Boolean) ?? [];
    if (ids.length) await quiet([...remove, ...ids]);
  }
}

/** すべてのコンテナに付ける制限。ホストのファイルは一切渡さない */
export function hardened(l: Pick<Limits, 'memory' | 'cpus'>): string[] {
  return [
    '--rm', '--init', '--read-only',
    '--user', '1000:1000',
    '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--pids-limit=512', `--memory=${l.memory}`, `--memory-swap=${l.memory}`, `--cpus=${l.cpus}`,
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=1g',
    '--log-driver=none', '--pull=never',
  ];
}

/**
 * 1回の索引作り。取り込んだコードは信用せず、使い捨てのコンテナの中だけで動かす。
 * ボリュームもネットワークも、終わったら（失敗しても）消す。
 */
export class Sandbox {
  readonly id = `yomi-${randomBytes(6).toString('hex')}`;
  private readonly inner = `${this.id}-net`;
  private readonly egress = `${this.id}-egress`;

  constructor(private readonly limits: Limits = LIMITS, private readonly image = IMAGE) {}

  /** コンテナで1つのコマンドを動かす */
  private exec(name: string, net: string[], cmd: string[], o: Parameters<typeof run>[2] & { env?: never; vars?: Record<string, string>; ro?: boolean } = {}) {
    const { vars = {}, ro, ...rest } = o;
    const cname = `${this.id}-${name}`;
    return docker(
      [
        'run', ...hardened(this.limits), ...(o.input ? ['-i'] : []),
        '--name', cname, '--label', LABEL, ...net,
        '--mount', `type=volume,src=${this.id},dst=/work${ro ? ',readonly' : ''}`,
        ...Object.entries({ HOME: '/work/home', CARGO_HOME: '/work/cargo', ...vars }).flatMap(([k, v]) => ['--env', `${k}=${v}`]),
        this.image, ...cmd,
      ],
      { ...rest, onKill: () => void quiet(['kill', cname]) },
    );
  }

  async index(source: Readable, outFile: string, onStep: (s: Step) => void = () => {}): Promise<void> {
    try {
      await this.preflight();
      onStep('fetching');
      await this.step('fetching', async () => {
        await docker(['volume', 'create', '--label', LABEL, this.id], { timeoutMs: MIN });
        await this.exec('unpack', ['--network=none'], ['sh', '-c', 'mkdir -p src home cargo && exec tar -x --no-same-owner --no-same-permissions -C src -f -'], { input: source, timeoutMs: 5 * MIN });
        await this.openEgress();
        await this.exec('fetch', ['--network', this.inner], ['sh', '-c', FETCH], {
          timeoutMs: this.limits.fetchMs,
          vars: { HTTPS_PROXY: 'http://egress:3128', CARGO_HTTP_PROXY: 'http://egress:3128' },
        });
      });
      await this.closeEgress();
      onStep('indexing');
      await this.step('indexing', async () => {
        await this.exec('index', ['--network=none'], ['sh', '-c', INDEX], { timeoutMs: this.limits.indexMs, vars: { CARGO_NET_OFFLINE: 'true' } });
        await this.exec('copy', ['--network=none'], ['cat', '/work/index.scip'], { outFile, maxBytes: this.limits.maxIndexBytes, timeoutMs: 5 * MIN, ro: true });
      });
    } finally {
      source.destroy();
      await this.cleanup();
    }
  }

  /** 始める前に、Docker の版とイメージを確かめる。途中で失敗すると、本当の理由が分かりにくいため */
  private async preflight() {
    let version: string;
    try {
      version = (await docker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: MIN })).toString().trim();
    } catch (e) {
      if (!(e instanceof RunError)) throw e;
      throw new IndexError('fetching', e.reason === 'spawn' ? 'docker コマンドが見つかりません' : 'Docker につながりません。起動しているか確かめてください', e.stderr);
    }
    const major = Number(/^(\d+)\./.exec(version)?.[1] ?? NaN);
    if (major < MIN_DOCKER) throw new IndexError('fetching', `Docker ${MIN_DOCKER} 以降が必要です（いまは ${version}）。索引作りを隔離する機能が、古い版にありません`);
    try {
      await docker(['image', 'inspect', '--format', '{{.Id}}', this.image], { timeoutMs: MIN });
    } catch (e) {
      if (!(e instanceof RunError)) throw e;
      throw new IndexError('fetching', '索引用のイメージがありません。先に `npm run image` を実行してください', e.stderr);
    }
  }

  private async step(step: Step, f: () => Promise<void>) {
    try {
      await f();
    } catch (e) {
      if (!(e instanceof RunError)) throw e;
      const msg =
        e.reason === 'timeout' ? '時間切れになりました'
        : e.reason === 'too_big' ? '索引が大きすぎます'
        : e.reason === 'spawn' ? 'docker を実行できません'
        : e.code === 97 ? 'イメージに標準ライブラリのソース（rust-src）がありません。`npm run image` で作り直してください'
        : e.code === 98 ? 'リポジトリの直下に Cargo.toml がありません'
        : e.code === 137 ? 'メモリが足りないか、途中で止められました'
        : step === 'fetching' ? '依存を取得できませんでした' : '索引を作れませんでした';
      throw new IndexError(step, msg, e.stderr);
    }
  }

  /** 外に出られないネットワークと、その唯一の出口を作る */
  private async openEgress() {
    // isolated：このネットワークから、ホスト自身にも届かないようにする（Docker 28以降）
    await docker(['network', 'create', '--internal', '-o', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', '--label', LABEL, this.inner], { timeoutMs: MIN });
    await docker(
      ['run', '-d', ...hardened({ memory: '128m', cpus: '1' }), '--name', this.egress, '--label', LABEL, '--network', this.inner, '--network-alias', 'egress',
        '--env', `EGRESS_ALLOW=${ALLOW.join(',')}`, this.image, 'egress'],
      { timeoutMs: MIN },
    );
    await docker(['network', 'connect', 'bridge', this.egress], { timeoutMs: MIN });
  }

  private async closeEgress() {
    await quiet(['rm', '-f', this.egress]);
    await quiet(['network', 'rm', this.inner]);
  }

  private async cleanup() {
    for (const s of ['unpack', 'fetch', 'index', 'copy']) await quiet(['rm', '-f', `${this.id}-${s}`]);
    await this.closeEgress();
    await quiet(['volume', 'rm', '-f', this.id]);
  }
}

const SYSROOT_SRC = '"$(rustc --print sysroot)/lib/rustlib/src/rust/library"';
// 標準ライブラリの依存も取っておく。通信を切った後の索引作りで要る
const FETCH = `cd src && test -f Cargo.toml || exit 98
test -d ${SYSROOT_SRC}/core || exit 97
RUSTC_BOOTSTRAP=1 cargo fetch --manifest-path ${SYSROOT_SRC}/Cargo.toml --locked && exec cargo fetch`;
// 機能（feature）は全部有効にする。無効な機能のファイルは、丸ごと索引から抜けてしまう
const INDEX = `test -d ${SYSROOT_SRC}/core || exit 97
echo '{"cargo":{"features":"all"}}' > ra.json
exec rust-analyzer scip /work/src --output /work/index.scip --config-path ra.json`;
