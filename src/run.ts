import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import type { Readable } from 'node:stream';

export type RunOptions = {
  /** 標準入力に流すもの */
  input?: Readable;
  /** 標準出力をこのファイルに書く。指定しなければ文字列で返す */
  outFile?: string;
  /** 標準出力の上限。超えたら止めて失敗にする */
  maxBytes?: number;
  timeoutMs?: number;
  /** 時間切れや上限超えのときに、追加で行う後始末（コンテナを止めるなど） */
  onKill?: () => void;
  env?: NodeJS.ProcessEnv;
};

export class RunError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly stderr: string,
    readonly reason: 'exit' | 'timeout' | 'too_big' | 'spawn',
  ) {
    super(message);
  }
}

const TAIL = 8000;

/** コマンドを実行する。シェルは通さない */
export function run(cmd: string, args: string[], o: RunOptions = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: [o.input ? 'pipe' : 'ignore', 'pipe', 'pipe'], env: o.env ?? process.env });
    const chunks: Buffer[] = [];
    const file = o.outFile ? createWriteStream(o.outFile) : null;
    let size = 0;
    let err = '';
    let reason: RunError['reason'] = 'exit';
    const kill = (r: RunError['reason']) => {
      if (reason !== 'exit') return;
      reason = r;
      o.onKill?.();
      p.kill('SIGKILL');
    };
    const timer = o.timeoutMs ? setTimeout(() => kill('timeout'), o.timeoutMs) : undefined;

    p.stdout!.on('data', (b: Buffer) => {
      size += b.length;
      if (o.maxBytes && size > o.maxBytes) return kill('too_big');
      if (!file) return void chunks.push(b);
      if (!file.write(b)) {
        p.stdout!.pause();
        file.once('drain', () => p.stdout!.resume());
      }
    });
    p.stderr!.on('data', (b: Buffer) => {
      err = (err + b.toString('utf8')).slice(-TAIL);
    });
    if (o.input) {
      // 相手が先に終わったときの EPIPE は、終了コードのほうで扱う
      p.stdin!.on('error', () => {});
      o.input.on('error', () => p.stdin!.destroy());
      o.input.pipe(p.stdin!);
    }
    p.on('error', (e) => {
      clearTimeout(timer);
      file?.destroy();
      reject(new RunError(`${cmd} を実行できません: ${e.message}`, null, err, 'spawn'));
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      const done = () => {
        if (code === 0 && reason === 'exit') return resolve(Buffer.concat(chunks));
        const why = { exit: `終了コード ${code}`, timeout: '時間切れ', too_big: '出力が大きすぎます', spawn: '' }[reason];
        reject(new RunError(`${cmd} ${args[0] ?? ''} が失敗しました（${why}）`, code, err, reason));
      };
      if (file) file.end(done);
      else done();
    });
  });
}
