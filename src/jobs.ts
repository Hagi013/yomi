import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { sweep } from './sandbox.ts';
import type { RepoRow, Store } from './store.ts';

/** これだけ続けて途中で落ちたら、あきらめる */
const TRIES = 3;
/** 止めるように言ってから、後始末を待つ時間（main.ts の打ち切りより短くする） */
const GRACE = 8000;

/** 取り込みを受け付けるところ。サーバーから見えるのはこれだけ */
export type Queue = { add(slug: string): RepoRow };

/**
 * 画面から頼まれた取り込みを、1つずつ、別のプロセスで動かす。索引の変換は重く、同じプロセスだと読む画面まで止まるため。
 * 頼まれたことは yomi.db に残すので、途中で入れ替わっても、次の版が最初からやり直す。
 */
export class Jobs implements Queue {
  private child: ChildProcess | null = null;
  private stopping = false;

  constructor(private readonly store: Store, private readonly root: string, private readonly cli = ['--import', 'tsx', 'src/cli.ts']) {}

  add(slug: string): RepoRow {
    const row = this.store.request(slug);
    this.pump();
    return row;
  }

  pump(): void {
    if (this.child || this.stopping) return;
    const job = this.store.nextJob();
    if (!job) return;
    if (job.tries >= TRIES) {
      this.store.giveUp(job.slug, '取り込みが何度も途中で止まりました。サーバーのログ（make logs）を確かめてください');
      return this.pump();
    }
    const c = (this.child = spawn(process.execPath, [...this.cli, 'add', job.slug, ...(job.force ? ['--force'] : [])], {
      cwd: this.root, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, YOMI_DATA: path.resolve(this.store.dataDir), YOMI_JOB: '1' },
    }));
    let over = false;
    const done = async () => {
      if (over) return;
      over = true;
      // 終わった取り込みは、自分で job を消している。残っていれば、途中で落ちたということ
      if (!this.stopping && c.pid && this.store.jobs().some((j) => j.slug === job.slug && j.pid === c.pid)) await sweep(c.pid);
      this.child = null;
      if (this.stopping) return;
      this.store.release(job.slug, c.pid ?? null);
      this.pump();
    };
    c.on('error', (e) => {
      console.error(e);
      this.store.giveUp(job.slug, '取り込みを始められませんでした');
      void done();
    });
    c.on('exit', () => void done());
  }

  /** 途中の取り込みに後始末をさせて止める。続きは、次に起動したときにやる */
  async stop(): Promise<void> {
    this.stopping = true;
    const c = this.child;
    if (!c || c.exitCode !== null || c.signalCode !== null) return;
    await new Promise<void>((ok) => {
      const t = setTimeout(() => c.kill('SIGKILL'), GRACE);
      c.on('exit', () => { clearTimeout(t); ok(); });
      c.kill('SIGTERM');
    });
  }
}
