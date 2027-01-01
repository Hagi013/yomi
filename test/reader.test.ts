import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ingest, type Indexer } from '../src/ingest.ts';
import { overlay, owner } from '../src/reader.ts';
import { IndexError } from '../src/sandbox.ts';
import { createServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import type { CodeRes, DefRes, FileRes, Mark, RefsRes, RepoRes } from '../src/types.ts';
import { gitRepo, tmp } from './fixture.ts';
import { scip, type Doc, type Occ } from './scip-writer.ts';

const S = (d: string) => `rust-analyzer cargo demo 0.1.0 ${d}`;
const A = `//! 説明
struct Sock;
impl Sock {
    /* 複数行の
       コメント */
    fn step(&self) { let s = "🚀和"; s.len(); self.step(); make(); }
}
trait Go { fn go(&self) {} }
impl Go for Sock { fn go(&self) { hidden!(); } }
`;
const B = `use crate::Sock;
fn run(s: Sock) { s.step(); s.step(); }
fn other(s: Sock) {
    s.step();
}
`;
const files: Record<string, string> = { 'src/a.rs': A, 'src/b.rs': B, 'src/off.rs': 'fn off() {}\n', 'README.md': '# "x" fn\n', 'x.bin': 'a\0b', 'Cargo.toml': '' };

/** 名前の n 番目の出現を、バイトの桁で指す */
const at = (f: string, line: number, name: string, symbol: string, o: Partial<Occ> & { nth?: number } = {}): Occ => {
  const l = files[f]!.split('\n')[line - 1]!;
  let i = -1;
  for (let k = 0; k <= (o.nth ?? 0); k++) i = l.indexOf(name, i + 1);
  const a = Buffer.byteLength(l.slice(0, i));
  return { range: [line - 1, a, a + Buffer.byteLength(name)], symbol, ...o };
};
const STEP = S('lib/impl#[Sock]step().'), SOCK = S('lib/Sock#'), LEN = 'rust-analyzer cargo core u str/impl#[str]len().';
const DOCS: Doc[] = [
  { path: 'src/a.rs', occ: [
    at('src/a.rs', 2, 'Sock', SOCK, { def: true, body: [1, 0, 12] }),
    at('src/a.rs', 6, 'step', STEP, { def: true, body: [5, 4, 5, 70] }),
    at('src/a.rs', 6, 's', 'local 0', { def: true, nth: 3 }),
    at('src/a.rs', 6, 'len', LEN),
    at('src/a.rs', 6, 'step', STEP, { nth: 1 }),
    at('src/a.rs', 6, 'make', S('lib/make().')), at('src/a.rs', 2, 'Sock', S('lib/make().'), { def: false }),
    at('src/a.rs', 8, 'go', S('lib/Go#go().'), { def: true }),
  ], symbols: [{ symbol: STEP, name: 'step', kind: 26, signature: 'fn step(&self)' }, { symbol: SOCK, name: 'Sock', kind: 49 }] },
  { path: 'src/b.rs', occ: [
    at('src/b.rs', 2, 'run', S('lib/run().'), { def: true, body: [1, 0, 1, 38] }),
    at('src/b.rs', 2, 'step', STEP), at('src/b.rs', 2, 'step', STEP, { nth: 1 }),
    at('src/b.rs', 3, 'other', S('lib/other().'), { def: true, body: [2, 0, 4, 1] }),
    at('src/b.rs', 4, 'step', STEP),
    // 同じシンボルに定義が2つ
    at('src/b.rs', 3, 'other', S('lib/twin().'), { def: true }), at('src/b.rs', 2, 'run', S('lib/twin().'), { def: true }), at('src/b.rs', 4, 's', S('lib/twin().')),
  ], symbols: [{ symbol: S('lib/other().'), name: 'other', kind: 17 }] },
];
const good: Indexer = { async index(s, out) { s.resume(); writeFileSync(out, scip(DOCS)); } };
const bad: Indexer = { async index(s) { s.resume(); throw new IndexError('indexing', '時間切れになりました'); } };

const store = new Store(tmp()), server = createServer(store, tmp());
let base = '';
async function api<T>(p: string, q: Record<string, unknown> = {}, repo = 1): Promise<T & { status: number; error?: string }> {
  const r = await fetch(`${base}/api/repos/${repo}/${p}?${new URLSearchParams(q as Record<string, string>)}`);
  return { ...(await r.json() as T), status: r.status };
}
const col = (f: string, line: number, name: string, nth = 0) => {
  const l = files[f]!.split('\n')[line - 1]!;
  let i = -1;
  for (let k = 0; k <= nth; k++) i = l.indexOf(name, i + 1);
  return { path: f, line, col: i };
};

beforeAll(async () => {
  const url = gitRepo(files);
  expect((await ingest(store, 'demo/good', { url, indexer: good })).row.status).toBe('ready');
  expect((await ingest(store, 'demo/bad', { url, indexer: bad })).row.status).toBe('fallback');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => void server.close());

describe('コードを返す', () => {
  it('色分けの範囲と、タップできる名前の範囲が、文字とずれない', async () => {
    const c = await api<CodeRes>('code', { path: 'src/a.rs', from: 1, to: 99 });
    expect(c.lines.map((l) => l.text).join('\n')).toBe(A.trimEnd());
    const cut = (n: number) => c.lines[n - 1]!.marks.map(([a, z, k]) => `${k}:${c.lines[n - 1]!.text.slice(a, z)}`);
    expect(cut(1)).toEqual(['c://! 説明']);
    expect(cut(4)).toEqual(['c:/* 複数行の']);
    expect(cut(5)).toEqual(['c:       コメント */']);
    expect(cut(6)).toEqual(['k:fn', 'd:step', 'k:self', 'k:let', 's:"🚀和"', 'd:s', 'n:len', 'k:self', 'n:step', 'n:make']);
  });

  it('Rust 以外は色分けせず、一度に返す行数に上限がある', async () => {
    expect((await api<CodeRes>('code', { path: 'README.md', from: 1, to: 5 })).lines).toEqual([{ text: '# "x" fn', marks: [] }]);
    expect((await api<CodeRes>('code', { path: 'src/a.rs', from: 100, to: 200 })).lines).toEqual([]);
  });

  it('文字列の中の名前や、続いた名前も重ねられる', () => {
    const base: Mark[] = [[0, 2, 'k'], [4, 12, 's']], names: Mark[] = [[2, 3, 'n'], [6, 8, 'n'], [8, 9, 'n'], [14, 15, 'n']];
    expect(overlay(base, names)).toEqual([[0, 2, 'k'], [2, 3, 'n'], [4, 6, 's'], [6, 8, 'n'], [8, 9, 'n'], [9, 12, 's'], [14, 15, 'n']]);
    expect(overlay([[0, 4, 'k']], [[0, 4, 'd']])).toEqual([[0, 4, 'd']]);
  });

  it('関数の範囲に、持ち主の名前を付ける', async () => {
    const f = await api<FileRes>('file', { path: 'src/b.rs' });
    expect(f).toMatchObject({ indexed: true, scopes: [{ label: 'fn other', line: 3, from: 3, to: 5 }] });
    expect(f.widths[3]).toEqual([4, 13]);
    expect(await api<FileRes>('file', { path: 'src/off.rs' })).toMatchObject({ indexed: false });
    expect(owner("rust-analyzer cargo a 1 lib/tcp/impl#[`Socket<'a>`][`Into<X>`]process().")).toBe("impl Into<X> for Socket<'a>");
    expect(owner(S('lib/Go#go().'))).toBe('Go');
    expect(owner(S('lib/run().'))).toBe('');
    expect(owner('src/a.rs#local 3')).toBe('');
  });
});

describe('定義と使用箇所', () => {
  it('別のファイルの定義へ飛べる。名前のどこをタップしても同じ', async () => {
    for (const d of [0, 3]) {
      const p = col('src/b.rs', 4, 'step');
      expect(await api<DefRes>('def', { ...p, col: p.col + d })).toMatchObject({ kind: 'exact', items: [{ name: 'step', owner: 'impl Sock', here: false, refs: 3, defs: [{ path: 'src/a.rs', line: 6, scope: 'impl Sock › step' }] }] });
    }
    expect((await api<DefRes>('def', col('src/a.rs', 6, 'step'))).items[0]).toMatchObject({ here: true });
  });

  it('候補が複数なら全部返す', async () => {
    const d = await api<DefRes>('def', col('src/b.rs', 4, 's'));
    expect(d.items[0]!.defs.map((p) => p.line)).toEqual([2, 3]);
  });

  it('外部の名前、索引にない名前、索引にないファイル、索引なしを、区別して伝える', async () => {
    expect(await api<DefRes>('def', col('src/a.rs', 6, 'len'))).toMatchObject({ kind: 'external', items: [{ external: { crate: 'core', url: 'https://doc.rust-lang.org/core/?search=len' }, defs: [] }] });
    expect(await api<DefRes>('def', col('src/a.rs', 9, 'hidden'))).toMatchObject({ kind: 'none', reason: 'not_in_index' });
    expect(await api<DefRes>('def', col('src/a.rs', 6, 'make'))).toMatchObject({ kind: 'none', reason: 'no_definition' });
    expect(await api<DefRes>('def', col('src/off.rs', 1, 'off'))).toMatchObject({ kind: 'none', reason: 'file_not_indexed' });
    expect(await api<DefRes>('def', col('src/a.rs', 6, 'step'), 2)).toMatchObject({ kind: 'none', reason: 'no_index' });
  });

  it('使用箇所は、読んでいるファイルを先に、行ごとに1つずつ返す', async () => {
    const r = await api<RefsRes>('refs', { symbol: STEP, near: 'src/b.rs' });
    expect(r.places.map((p) => `${p.path}:${p.line} ${p.scope}`)).toEqual(['src/b.rs:2 ', 'src/b.rs:4 fn other', 'src/a.rs:6 impl Sock › step']);
    expect(r.next).toBeNull();
  });
});

describe('サーバー', () => {
  it('索引がなくても読める', async () => {
    expect(await (await fetch(`${base}/api/repos`)).json() as RepoRes[]).toMatchObject([{ slug: 'demo/good', status: 'ready' }, { slug: 'demo/bad', status: 'fallback', error: '時間切れになりました' }]);
    expect((await api<CodeRes>('code', { path: 'src/a.rs', from: 2, to: 2 }, 2)).lines[0]!.marks).toEqual([[0, 6, 'k']]);
  });

  it('おかしな指定は、理由を付けて断る', async () => {
    expect(await api('code', { path: '../../etc/passwd', from: 1, to: 1 })).toMatchObject({ status: 404 });
    expect(await api('code', { path: 'x.bin', from: 1, to: 1 })).toMatchObject({ status: 422 });
    expect(await api('code', { path: 'src/a.rs', from: 'x', to: 1 })).toMatchObject({ status: 400 });
    expect(await api('def', { line: 1, col: 1 })).toMatchObject({ status: 400 });
    expect(await api('tree', {}, 99)).toMatchObject({ status: 404 });
    expect((await fetch(`${base}/api/repos`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${base}/..%2fpackage.json`)).status).toBe(404);
  });

  it('索引を作り直したら、新しいほうを読む', async () => {
    const fixed: Indexer = { async index(s, out) { s.resume(); writeFileSync(out, scip(DOCS)); } };
    await ingest(store, 'demo/bad', { indexer: fixed });
    expect(await api<DefRes>('def', col('src/b.rs', 4, 'step'), 2)).toMatchObject({ kind: 'exact' });
  });
});
