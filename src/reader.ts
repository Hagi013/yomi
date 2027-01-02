import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { Repo } from './git.ts';
import { KEYWORDS, PRIMITIVES, scan } from './rust.ts';
import type { RepoRow, Store } from './store.ts';
import type { Anchor, CodeRes, DefItem, DefRes, FileRes, Mark, Place, RefsRes, Scope } from './types.ts';

export class NotFound extends Error {}
/** 読めるが、画面には出せないファイル */
export class Unreadable extends Error {}

const MAX_BYTES = 3_000_000;
const MAX_CODE = 400;
const REFS_PAGE = 60;

type Source = { lines: string[]; marks: Mark[][] };

/** 1つのコミットを読む。コードは git から、つながりは索引DBから取る */
export class Reader {
  private readonly db: Database.Database | null;
  private readonly repo: Repo;
  private readonly cache = new Map<string, Promise<Source>>();
  private tree_?: Promise<Map<string, number>>;

  constructor(readonly row: RepoRow, repoDir: string, indexFile: string | null) {
    this.repo = new Repo(repoDir);
    this.db = indexFile ? new Database(indexFile, { readonly: true, fileMustExist: true }) : null;
  }

  static open(store: Store, row: RepoRow): Reader {
    const f = store.indexFile(row);
    return new Reader(row, store.repoDir(row.slug), row.status === 'ready' && existsSync(f) ? f : null);
  }

  close() {
    this.db?.close();
  }

  tree(): Promise<Map<string, number>> {
    return (this.tree_ ??= this.repo.tree(this.row.sha).then((t) => new Map(t.map((f) => [f.path, f.size]))));
  }

  private async source(path: string): Promise<Source> {
    const size = (await this.tree()).get(path);
    if (size === undefined) throw new NotFound('このコミットに、そのファイルはありません');
    if (size > MAX_BYTES) throw new Unreadable('大きすぎるので表示できません');
    let p = this.cache.get(path);
    if (p) this.cache.delete(path);
    else p = this.repo.show(this.row.sha, path).then((b) => parse(b, path));
    // 使った順に並べ直し、古いものから捨てる
    this.cache.set(path, p);
    p.catch(() => this.cache.delete(path));
    if (this.cache.size > 80) this.cache.delete(this.cache.keys().next().value!);
    return p;
  }

  /** 予想やメモを付ける場所。行の本文は、画面からではなく、コミットから取る */
  async anchor(path: string, line: number): Promise<Anchor> {
    const s = await this.source(path);
    if (line < 1 || line > s.lines.length) throw new NotFound('その行はありません');
    return { repo: this.row.id, path, line, text: s.lines[line - 1]!.trim().slice(0, 500) };
  }

  async file(path: string): Promise<FileRes> {
    const s = await this.source(path);
    const scopes = this.db
      ? this.db
          .prepare<[string], { key: string; name: string; kind: string; line: number; a: number; z: number }>(
            `SELECT s.key, s.name, s.kind, o.line, o.body_from AS a, o.body_to AS z
             FROM occurrence o JOIN file f ON f.id = o.file_id JOIN symbol s ON s.id = o.symbol_id
             WHERE f.path = ? AND o.is_def = 1 AND ${NAMED} AND s.key NOT LIKE '%#local %' ORDER BY o.body_from, o.body_to DESC`,
          )
          .all(path)
          .map((x): Scope => ({ label: label(x.key, x.name, x.kind), line: x.line, from: x.a, to: x.z }))
      : [];
    return { path, indexed: this.isIndexed(path), widths: s.lines.map((l) => [indent(l), width(l)]), scopes };
  }

  private isIndexed(path: string) {
    return !!this.db?.prepare('SELECT 1 FROM file WHERE path = ?').get(path);
  }

  async code(path: string, from: number, to: number): Promise<CodeRes> {
    const s = await this.source(path);
    const a = Math.max(1, from), z = Math.min(s.lines.length, to, a + MAX_CODE - 1);
    const names = new Map<number, Mark[]>();
    if (this.db)
      for (const o of this.db
        .prepare<[string, number, number], { line: number; col: number; end: number; def: number }>(
          `SELECT o.line, o.col, o.end_col AS end, max(o.is_def) AS def FROM occurrence o JOIN file f ON f.id = o.file_id
           WHERE f.path = ? AND o.line BETWEEN ? AND ? AND o.end_col > o.col GROUP BY o.line, o.col, o.end_col ORDER BY o.line, o.col, o.end_col`,
        )
        .iterate(path, a, z)) {
        const row = names.get(o.line) ?? [];
        // 重なる名前は、先に始まるほうだけにする
        if (!row.length || row.at(-1)![1] <= o.col) row.push([o.col, o.end, o.def ? 'd' : 'n']);
        names.set(o.line, row);
      }
    const lines = [];
    for (let n = a; n <= z; n++) lines.push({ text: s.lines[n - 1]!, marks: overlay(s.marks[n - 1]!, names.get(n) ?? []) });
    return { from: a, total: s.lines.length, lines };
  }

  /** その位置の名前の定義。候補が複数あれば全部返す */
  async def(path: string, line: number, col: number): Promise<DefRes> {
    if (!this.db) return { kind: 'none', reason: 'no_index', items: [] };
    const rows = this.db
      .prepare<[string, number, number, number], { id: number; key: string; name: string; kind: string; signature: string; doc: string; external: string | null; def: number }>(
        `SELECT s.*, max(o.is_def) AS def FROM occurrence o JOIN file f ON f.id = o.file_id JOIN symbol s ON s.id = o.symbol_id
         WHERE f.path = ? AND o.line = ? AND o.col <= ? AND o.end_col > ? GROUP BY s.id ORDER BY s.key LIKE '%#local %', s.id`,
      )
      .all(path, line, col, col);
    if (!rows.length) return { kind: 'none', reason: this.isIndexed(path) ? 'not_in_index' : 'file_not_indexed', items: [] };
    const items: DefItem[] = [];
    for (const r of rows) {
      const defs = this.db.prepare<[number], Raw>(`${PLACE} WHERE o.symbol_id = ? AND o.is_def = 1 ORDER BY f.path, o.line`).all(r.id);
      const refs = this.db.prepare<[number], number>('SELECT count(*) FROM (SELECT DISTINCT file_id, line FROM occurrence WHERE symbol_id = ? AND is_def = 0)').pluck().get(r.id)!;
      items.push({
        symbol: r.key, name: r.name, kind: r.kind, owner: owner(r.key), signature: r.signature, doc: r.doc, refs, here: !!r.def,
        defs: await this.places(defs),
        external: r.external ? { crate: r.external, url: docUrl(r.external, r.name) } : null,
      });
    }
    const kind = items.some((i) => i.defs.length) ? 'exact' : items.some((i) => i.external) ? 'external' : 'none';
    return { kind, ...(kind === 'none' ? { reason: 'no_definition' as const } : {}), items };
  }

  /** 使用箇所。いま読んでいるファイルを先に、行ごとに1つずつ返す */
  async refs(symbol: string, near: string, cursor: number): Promise<RefsRes> {
    const id = this.db?.prepare<[string], number>('SELECT id FROM symbol WHERE key = ?').pluck().get(symbol);
    if (!this.db || !id) throw new NotFound('その名前は索引にありません');
    const rows = this.db
      .prepare<[number, string, number, number], Raw>(`${PLACE} WHERE o.symbol_id = ? AND o.is_def = 0 GROUP BY f.id, o.line ORDER BY f.path <> ?, f.path, o.line LIMIT ? OFFSET ?`)
      .all(id, near, REFS_PAGE + 1, cursor);
    const more = rows.length > REFS_PAGE;
    return { places: await this.places(rows.slice(0, REFS_PAGE)), next: more ? cursor + REFS_PAGE : null };
  }

  private places(rows: Raw[]): Promise<Place[]> {
    const scope = this.db!.prepare<[number, number, number], { key: string; name: string; kind: string }>(
      `SELECT s.key, s.name, s.kind FROM occurrence o JOIN symbol s ON s.id = o.symbol_id
       WHERE o.file_id = ? AND o.is_def = 1 AND o.body_from <= ? AND o.body_to >= ? AND ${NAMED} AND s.key NOT LIKE '%#local %' ORDER BY o.body_from DESC, o.body_to LIMIT 1`,
    );
    return Promise.all(
      rows.map(async (r) => {
        const s = scope.get(r.file_id, r.line, r.line);
        return { path: r.path, line: r.line, col: r.col, text: ((await this.source(r.path)).lines[r.line - 1] ?? '').trim().slice(0, 200), scope: s ? label(s.key, s.name, s.kind) : '', ...(r.a && r.z ? { body: [r.a, r.z] as [number, number] } : {}) };
      }),
    );
  }
}

type Raw = { file_id: number; path: string; line: number; col: number; a: number | null; z: number | null };
/** 「どこにいるか」に使う定義。1行だけのものは、関数に限る（フィールドなどを除く） */
const NAMED = "(o.body_to > o.body_from OR s.kind IN ('fn', 'method', 'trait method'))";
const PLACE = 'SELECT o.file_id, f.path, o.line, o.col, o.body_from AS a, o.body_to AS z FROM occurrence o JOIN file f ON f.id = o.file_id';

function parse(buf: Buffer, path: string): Source {
  if (buf.subarray(0, 8000).includes(0)) throw new Unreadable('テキストではないので表示できません');
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const marks: Mark[][] = lines.map(() => []);
  if (path.endsWith('.rs')) {
    let row = 0, start = 0;
    const put = (from: number, to: number, cls: Mark[2]) => {
      while (row < lines.length && from > start + lines[row]!.length) start += lines[row++]!.length + 1;
      // 複数行にわたるものは、行ごとに切る
      for (let r = row, s = start; r < lines.length && s < to; s += lines[r++]!.length + 1) {
        const a = Math.max(0, from - s), z = Math.min(lines[r]!.length, to - s);
        if (z > a) marks[r]!.push([a, z, cls]);
      }
    };
    const words = (from: number, to: number) => {
      for (const m of text.slice(from, to).matchAll(/'?\b[A-Za-z_]\w*/g)) {
        const a = from + m.index;
        if (m[0].startsWith("'")) put(a, a + m[0].length, 'k');
        else if (KEYWORDS.has(m[0]) || PRIMITIVES.has(m[0])) put(a, a + m[0].length, 'k');
      }
    };
    let at = 0;
    for (const s of scan(text)) {
      words(at, s.from);
      put(s.from, s.to, s.type === 'comment' ? 'c' : 's');
      at = s.to;
    }
    words(at, text.length);
  }
  return { lines, marks };
}

/** 色分けの上に、タップできる名前を重ねる。名前のほうを優先する */
export function overlay(base: Mark[], names: Mark[]): Mark[] {
  const out: Mark[] = [];
  let j = 0;
  for (const [a, z, cls] of base) {
    let at = a;
    while (j < names.length && names[j]![0] < z) {
      const n = names[j]!;
      if (n[1] <= at && n[0] < at) { out.push(n); j++; continue; }
      if (n[0] > at) out.push([at, n[0], cls]);
      out.push(n);
      at = Math.max(at, n[1]);
      j++;
    }
    if (at < z) out.push([at, z, cls]);
  }
  out.push(...names.slice(j));
  return out.sort((x, y) => x[0] - y[0]);
}

const wide = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\ud83c-\ud83e][\udc00-\udfff]/g;
export const TAB = 4;
const indent = (l: string) => width(/^\s*/.exec(l)![0]);
/** 等幅で何文字ぶんか。画面の高さの見積もりに使う */
const width = (l: string) => l.length + (l.match(/\t/g)?.length ?? 0) * (TAB - 1) + (l.match(wide)?.filter((c) => c.length === 1).length ?? 0);

/** `lib/socket/tcp/impl#[`Socket<'a>`][Trait]process().` から、持ち主（impl Trait for Socket<'a>）を取り出す */
export function owner(key: string): string {
  if (key.includes('#local ')) return '';
  const id = "`((?:[^`]|``)+)`|([\\w+$-]+)";
  const m = new RegExp(`impl#\\[(?:${id})\\](?:\\[(?:${id})\\])?`).exec(key);
  if (m) {
    const [type, trait] = [m[1] ?? m[2], m[3] ?? m[4]].map((s) => s?.replaceAll('``', '`'));
    return trait ? `impl ${trait} for ${type}` : `impl ${type}`;
  }
  return new RegExp(`(?:${id})#(?=[^#]+$)`).exec(key)?.slice(1).find(Boolean) ?? '';
}

function label(key: string, name: string, kind: string): string {
  const o = owner(key);
  return o ? `${o} › ${name}` : kind ? `${kind} ${name}` : name;
}

const STD = new Set(['core', 'std', 'alloc', 'proc_macro', 'test']);
const docUrl = (crate: string, name: string) =>
  STD.has(crate) ? `https://doc.rust-lang.org/${crate}/?search=${encodeURIComponent(name)}` : `https://docs.rs/${encodeURIComponent(crate)}/latest/${crate.replaceAll('-', '_')}/?search=${encodeURIComponent(name)}`;
