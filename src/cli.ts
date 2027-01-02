import { parseArgs } from 'node:util';
import { coverage } from './coverage.ts';
import { parseSlug, Repo } from './git.ts';
import { ingest } from './ingest.ts';
import { interrupt, interrupted } from './run.ts';
import { sweep } from './sandbox.ts';
import { Store } from './store.ts';

const USAGE = `使い方
  npm run add -- <owner/repo か GitHub の URL> [--force]   取り込んで索引を作る
  npm run list                                             取り込んだもの
  npm run coverage -- <owner/repo> [--max 6]               定義につながる割合を測る`;

const { values, positionals } = parseArgs({ allowPositionals: true, options: { force: { type: 'boolean' }, max: { type: 'string' } } });
const [cmd, target] = positionals;
const store = new Store(process.env.YOMI_DATA ?? 'data');
const LABEL = { cloning: '取得中', fetching: '依存を取得中', indexing: '索引を作成中', ready: '完了', fallback: '索引なしで読めます', failed: '失敗' };

const add = (slug: string, force: boolean, t: number) => ingest(store, slug, { force, onStatus: (s) => console.log(`${((Date.now() - t) / 1000).toFixed(1).padStart(6)}秒  ${LABEL[s]}`) });

async function main(): Promise<number> {
  if (cmd === 'list') {
    for (const r of store.list()) console.log(`${r.slug}\t${r.sha.slice(0, 12)}\t${LABEL[r.status]}${r.error ? `\t${r.error}` : ''}`);
    return 0;
  }
  if (!target || (cmd !== 'add' && cmd !== 'coverage')) {
    console.error(USAGE);
    return 2;
  }
  const slug = parseSlug(target);

  if (cmd === 'add') {
    const t = Date.now(), force = !!values.force;
    const old = store.jobs().find((j) => j.slug === slug)?.pid;
    store.claim(slug, force);
    // 前に動かしていたものが、マシンごと落ちるなどして残したものを消す
    if (old && old !== process.pid) await sweep(old);
    // 止めるように言われたら、コンテナを片付けてから終わる
    for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, interrupt);
    const beat = setInterval(() => store.beat(slug), 10_000);
    let r: Awaited<ReturnType<typeof ingest>>;
    try {
      r = await add(slug, force, t);
    } finally {
      clearInterval(beat);
      // サーバーが入れ替わるために止めたのなら、頼まれたことは残し、次の版に任せる
      if (interrupted() && process.env.YOMI_JOB) store.release(slug, process.pid, true);
      else store.finish(slug);
    }
    if (r.stats) console.log(`${slug}@${r.row.sha.slice(0, 12)}：ファイル ${r.stats.files}、シンボル ${r.stats.symbols}、出現 ${r.stats.occurrences}、捨てたもの ${r.stats.dropped}`);
    else if (r.row.status === 'ready') console.log(`${slug} は取り込み済みです。作り直すなら --force を付けてください`);
    if (r.row.error) console.error(`${r.row.error}\n${r.detail ?? ''}`.trim());
    return r.row.status === 'ready' ? 0 : 1;
  }

  const row = store.find(slug);
  if (row?.status !== 'ready') {
    console.error(`${slug} の索引がありません。先に npm run add -- ${slug} を実行してください`);
    return 1;
  }
  const c = await coverage(store.indexFile(row), new Repo(store.repoDir(slug)), row.sha);
  const pct = (n: number, all: number) => `${((100 * n) / Math.max(all, 1)).toFixed(1)}%`;
  const refs = c.names - c.def;
  console.log(`${slug}@${row.sha.slice(0, 12)}：本体コードの名前 ${c.names}（うち定義そのもの ${c.def}）
定義を除いた ${refs} の内訳
  リポジトリ内の定義へ飛べる  ${pct(c.inRepo + c.many, refs)}（候補が複数 ${c.many}）
  リポジトリの外              ${pct(c.external, refs)}
  索引にない                  ${pct(c.missing, refs)}
索引にない名前（全体に対して）  ${pct(c.missing, c.names)}
多いファイル  ${c.files.slice(0, 5).map(([f, n]) => `${f} ${n}`).join('、')}`);
  const max = values.max === undefined ? Infinity : Number(values.max);
  if (!((100 * c.missing) / Math.max(c.names, 1) <= max)) {
    console.error(`上限の ${values.max}% を超えています`);
    return 1;
  }
  return 0;
}

try {
  process.exitCode = await main();
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  store.close();
}
