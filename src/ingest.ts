import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { convert, type ConvertStats } from './convert.ts';
import { Repo } from './git.ts';
import { interrupted, RunError } from './run.ts';
import { IndexError, Sandbox } from './sandbox.ts';
import type { RepoRow, Status, Store } from './store.ts';

/** やり直しても変わらないので、画面では、やり直すボタンを出さない */
export const NOT_RUST = '直下に Cargo.toml がないため（正確な索引は Rust だけ）';
const STOPPED = '途中で止められました';

export type Indexer = Pick<Sandbox, 'index'>;
export type IngestOptions = {
  /** 索引があっても作り直す。コミットは変えない */
  force?: boolean;
  indexer?: Indexer;
  url?: string;
  onStatus?: (s: Status) => void;
};
export type IngestResult = { row: RepoRow; stats?: ConvertStats; detail?: string };

/**
 * リポジトリを取り込む。取ってこられれば、索引に失敗しても読めるようにする（fallback）。
 * 例外を投げるのは、こちらの不具合のときだけ。
 */
export async function ingest(store: Store, slug: string, o: IngestOptions = {}): Promise<IngestResult> {
  const old = store.find(slug);
  if (old?.status === 'ready' && !o.force && existsSync(store.indexFile(old))) return { row: old };

  let row = store.start(slug);
  const to = (v: Parameters<Store['set']>[1]) => {
    row = store.set(row.id, v);
    if (v.status) o.onStatus?.(v.status);
  };
  o.onStatus?.('cloning');

  let repo: Repo;
  try {
    repo = await Repo.clone(store.repoDir(slug), o.url ?? `https://github.com/${slug}.git`);
    to({ sha: await repo.head() });
  } catch (e) {
    if (!(e instanceof RunError)) throw e;
    to({ status: 'failed', error: interrupted() ? STOPPED : 'リポジトリを取得できませんでした。URL と、公開されているかを確かめてください' });
    return { row, detail: e.stderr };
  }

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'yomi-'));
  try {
    // ほかの言語なら、コンテナを用意するまでもない
    if (!o.indexer && !(await repo.tree(row.sha)).some((f) => f.path === 'Cargo.toml')) throw new IndexError('fetching', NOT_RUST);
    const scip = path.join(tmp, 'index.scip'), db = store.indexFile(row);
    await (o.indexer ?? new Sandbox()).index(repo.archive(row.sha), scip, (status) => to({ status }));
    await mkdir(path.dirname(db), { recursive: true });
    const stats = await convert(scip, repo, row.sha, db);
    if (!stats.occurrences) throw new IndexError('indexing', '索引が空でした');
    to({ status: 'ready' });
    return { row, stats };
  } catch (e) {
    const known = e instanceof IndexError;
    to({ status: 'fallback', error: interrupted() ? STOPPED : known ? e.message : '索引を読み込めませんでした' });
    return { row, detail: known ? e.detail : String((e as Error).stack ?? e) };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
