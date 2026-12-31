import Database from 'better-sqlite3';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coverage } from '../src/coverage.ts';
import { parseSlug, Repo } from '../src/git.ts';
import { ingest, type Indexer } from '../src/ingest.ts';
import { run } from '../src/run.ts';
import { mask } from '../src/rust.ts';
import { IndexError } from '../src/sandbox.ts';
import { parseSymbol } from '../src/scip.ts';
import { Store } from '../src/store.ts';
import { gitRepo, tmp } from './fixture.ts';
import { scip, type Doc } from './scip-writer.ts';

const S = (d: string) => `rust-analyzer cargo demo 0.1.0 ${d}`;
const LIB = `/// 足す
pub fn add(a: u32) -> u32 {
    let 和 = "🚀"; add(1); 和.len() as u32
}
use core::fmt;
`;
const fake = (docs: Doc[]): Indexer => ({
  async index(source, out, on) {
    source.resume();
    on?.('fetching');
    on?.('indexing');
    writeFileSync(out, scip(docs));
  },
});
const failing: Indexer = { index: (s) => { s.destroy(); return Promise.reject(new IndexError('indexing', '時間切れになりました', 'stderr')); } };

const byte = (line: string, name: string, nth = 0) => {
  let i = -1;
  for (let k = 0; k <= nth; k++) i = line.indexOf(name, i + 1);
  const a = Buffer.byteLength(line.slice(0, i));
  return [a, a + Buffer.byteLength(name)] as const;
};
const L2 = LIB.split('\n')[2]!;
const DOC: Doc = {
  path: 'src/lib.rs',
  encoding: 1,
  occ: [
    { range: [1, 7, 10], symbol: S('lib/add().'), def: true, body: [0, 0, 3, 1] },
    { range: [2, ...byte(L2, '和')], symbol: 'local 0', def: true },
    { typed: [2, ...byte(L2, 'add')], range: [0, 0, 1], symbol: S('lib/add().') },
    { range: [2, ...byte(L2, '和', 1)], symbol: 'local 0' },
    { range: [4, 10, 13], symbol: 'rust-analyzer cargo core https://github.com/rust-lang/rust/library/core fmt/' },
  ],
  symbols: [{ symbol: S('lib/add().'), name: 'add', kind: 17, signature: 'pub fn add(a: u32) -> u32', doc: '足す' }],
};

async function setup(docs: Doc[], files: Record<string, string> = {}) {
  const store = new Store(tmp()), url = gitRepo({ 'Cargo.toml': '', 'src/lib.rs': LIB, ...files });
  const r = await ingest(store, 'demo/demo', { url, indexer: fake(docs) });
  const db = r.row.status === 'ready' ? new Database(store.indexFile(r.row), { readonly: true }) : null;
  return { store, url, r, db: db! };
}

describe('取り込み', () => {
  it('URL や owner/repo を読み、おかしなものは断る', () => {
    for (const s of ['smoltcp-rs/smoltcp', 'https://github.com/Smoltcp-rs/smoltcp', 'https://github.com/smoltcp-rs/smoltcp.git', 'https://github.com/smoltcp-rs/smoltcp/blob/main/src/lib.rs#L1'])
      expect(parseSlug(s)).toBe('smoltcp-rs/smoltcp');
    for (const s of ['', 'a', 'a/..', '../x/y', '--upload-pack=x/y', 'https://example.com/a/b', 'a/b c', 'ext::sh -c x/y']) expect(() => parseSlug(s), s).toThrow();
  });

  it('桁を UTF-16 に直し、表示する行の同じ文字を指す', async () => {
    const { db, r } = await setup([DOC]);
    expect(r.stats).toMatchObject({ files: 1, occurrences: 5, dropped: 0 });
    const rows = db.prepare('SELECT o.line, o.col, o.end_col, o.is_def, s.name FROM occurrence o JOIN symbol s ON s.id = o.symbol_id ORDER BY line, col').all() as any[];
    const text = LIB.split('\n');
    expect(rows.map((x) => text[x.line - 1]!.slice(x.col, x.end_col))).toEqual(['add', '和', 'add', '和', 'fmt']);
  });

  it('定義の範囲と説明を持ち、外部の名前にはクレート名を付ける', async () => {
    const { db } = await setup([DOC]);
    expect(db.prepare("SELECT kind, signature, doc, external FROM symbol WHERE name = 'add'").get()).toEqual({ kind: 'fn', signature: 'pub fn add(a: u32) -> u32', doc: '足す', external: null });
    expect(db.prepare('SELECT body_from, body_to FROM occurrence WHERE body_from IS NOT NULL').all()).toEqual([{ body_from: 1, body_to: 4 }]);
    expect(db.prepare('SELECT name, external FROM symbol WHERE external IS NOT NULL').all()).toEqual([{ name: 'fmt', external: 'core' }]);
  });

  it('local は、別のファイルの同じ番号と混ざらない', async () => {
    const { db } = await setup([DOC, { path: 'src/b.rs', occ: [{ range: [0, 0, 1], symbol: 'local 0', def: true }] }], { 'src/b.rs': 'x\n' });
    expect(db.prepare("SELECT key FROM symbol WHERE key LIKE '%#local 0' ORDER BY key").all()).toHaveLength(2);
  });

  it('コミットにないファイル、範囲の外、リンクを指すものは捨てる', async () => {
    const bad = (p: string, range: number[]) => ({ path: p, occ: [{ range, symbol: S('x.') }] });
    const { r, db } = await setup([DOC, bad('../../etc/passwd', [0, 0, 1]), bad('/etc/passwd', [0, 0, 1]), bad('src/none.rs', [0, 0, 1]), bad('Cargo.lock', [0, 0, 1]), bad('src/b.rs', [99, 0, 1]), bad('src/b.rs', [0, 0, 1])], { 'src/b.rs': 'x\n' });
    expect(r.stats).toMatchObject({ files: 2, dropped: 6 });
    expect(db.prepare('SELECT path FROM file ORDER BY path').pluck().all()).toEqual(['src/b.rs', 'src/lib.rs']);
  });

  it('索引に失敗しても、理由を残して読めるようにする。やり直すと直る', async () => {
    const store = new Store(tmp()), url = gitRepo({ 'src/lib.rs': LIB });
    const seen: string[] = [];
    const a = await ingest(store, 'demo/demo', { url, indexer: failing, onStatus: (s) => seen.push(s) });
    expect(a.row).toMatchObject({ status: 'fallback', error: '時間切れになりました' });
    expect(seen).toEqual(['cloning', 'fallback']);
    expect((await new Repo(store.repoDir('demo/demo')).show(a.row.sha, 'src/lib.rs')).toString()).toBe(LIB);
    const b = await ingest(store, 'demo/demo', { url, indexer: fake([DOC]) });
    expect(b.row).toMatchObject({ id: a.row.id, sha: a.row.sha, status: 'ready', error: null });
  });

  it('壊れた索引や空の索引でも落ちず、途中のファイルを残さない', async () => {
    const store = new Store(tmp()), url = gitRepo({ 'src/lib.rs': LIB });
    const junk: Indexer = { async index(s, out) { s.resume(); writeFileSync(out, Buffer.from([0x12, 0xff, 0xff, 0x01, 1, 2])); } };
    for (const indexer of [junk, fake([])]) {
      const r = await ingest(store, 'demo/demo', { url, indexer, force: true });
      expect(r.row.status).toBe('fallback');
      expect(existsSync(`${store.indexFile(r.row)}.tmp`)).toBe(false);
    }
  });

  it('取り込み済みならそのまま使い、--force ではコミットを変えずに作り直す', async () => {
    const { store, url, r } = await setup([DOC]);
    let calls = 0;
    const counting: Indexer = { index: (...a) => { calls++; return fake([DOC]).index(...a); } };
    expect((await ingest(store, 'demo/demo', { url, indexer: counting })).stats).toBeUndefined();
    expect(calls).toBe(0);
    expect((await ingest(store, 'demo/demo', { url, indexer: counting, force: true })).row).toMatchObject({ id: r.row.id, sha: r.row.sha, status: 'ready' });
    expect(calls).toBe(1);
    store.close();
    expect(new Store(store.dataDir).list()).toHaveLength(1);
  });

  it('取ってこられないリポジトリは failed にする', async () => {
    const store = new Store(tmp());
    const r = await ingest(store, 'demo/none', { url: `file://${tmp()}/none`, indexer: failing });
    expect(r.row).toMatchObject({ status: 'failed', sha: '' });
  });

  it('.gitattributes で隠したり変えたりしたファイルも、そのまま索引に渡す', async () => {
    const dir = path.join(tmp(), 'r.git');
    const repo = await Repo.clone(dir, gitRepo({ '.gitattributes': 'a.rs export-ignore\nb.rs export-subst text eol=crlf\n', 'a.rs': 'a\n', 'b.rs': '$Format:%H$\n' }));
    const sha = await repo.head();
    // 読み始めるのが遅れても、中身が消えないこと
    const tar = repo.archive(sha);
    await new Promise((r) => setTimeout(r, 300));
    const out = (await run('tar', ['-xO', '-f', '-', 'a.rs', 'b.rs'], { input: tar })).toString();
    expect(out).toBe('a\n$Format:%H$\n');
  });
});

describe('読み取りと計測', () => {
  it('SCIP のシンボルから、クレートと名前を取り出す', () => {
    expect(parseSymbol(S('lib/wire/impl#[`Repr<\'a>`]emit().'))).toEqual({ local: false, package: 'demo', version: '0.1.0', name: 'emit' });
    expect(parseSymbol('rust-analyzer cargo a  b 1 x/`y z`#')).toMatchObject({ package: 'a b', version: '1', name: 'y z' });
    expect(parseSymbol('local 3').local).toBe(true);
  });

  it('コメントと文字列だけを消し、位置とライフタイムは残す', () => {
    const src = `a /* x /* y */ z */ b "q\\"r" c // d\n'e' 'f fn r#"g"h"# i b'j' '\\'' k`;
    const m = mask(src);
    expect(m).toHaveLength(src.length);
    expect(m.match(/'?\w+/g)).toEqual(['a', 'b', 'c', "'f", 'fn', 'i', 'k']);
  });

  it('索引にないファイルの名前も、「ない」と数える', async () => {
    const { store, r } = await setup([DOC], { 'src/off.rs': 'fn hidden() { other(); }\n', 'tests/t.rs': 'fn t() {}\n' });
    const c = await coverage(store.indexFile(r.row), new Repo(store.repoDir('demo/demo')), r.row.sha);
    expect(c.files).toContainEqual(['src/off.rs', 2]);
    expect(c.files.map((f) => f[0])).not.toContain('tests/t.rs');
    expect(c.names).toBe(c.def + c.inRepo + c.many + c.external + c.missing);
  });

  it('出力が大きすぎるときと、時間切れのときは、止めて失敗にする', async () => {
    await expect(run('yes', [], { maxBytes: 1000 })).rejects.toMatchObject({ reason: 'too_big' });
    await expect(run('sleep', ['9'], { timeoutMs: 100 })).rejects.toMatchObject({ reason: 'timeout' });
    await expect(run('yomi-no-such-command', [])).rejects.toMatchObject({ reason: 'spawn' });
  });
});
