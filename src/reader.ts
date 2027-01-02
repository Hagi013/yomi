import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { Repo } from './git.ts';
import { binds, colorize, DEF_HEAD, definedName, defines, FN_HEAD, langOf, tokOf } from './lex.ts';
import { KEYWORDS, PRIMITIVES } from './rust.ts';
import type { RepoRow, Store } from './store.ts';
import type { Anchor, CodeRes, DefItem, DefRes, FileRes, Hit, Line, Mark, Place, RefsRes, Scope, SearchRes, SearchType, Tok } from './types.ts';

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
    if (!scopes.length) scopes.push(...guessScopes(s, path));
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
        .prepare<[string, number, number], { line: number; col: number; end: number; def: number; key: string; kind: string }>(
          `SELECT o.line, o.col, o.end_col AS end, max(o.is_def) AS def, s.key, s.kind FROM occurrence o JOIN file f ON f.id = o.file_id JOIN symbol s ON s.id = o.symbol_id
           WHERE f.path = ? AND o.line BETWEEN ? AND ? AND o.end_col > o.col GROUP BY o.line, o.col, o.end_col ORDER BY o.line, o.col, o.end_col`,
        )
        .iterate(path, a, z)) {
        const row = names.get(o.line) ?? [];
        // 重なる名前は、先に始まるほうだけにする
        if (!row.length || row.at(-1)![1] <= o.col) {
          const w = s.lines[o.line - 1]!.slice(o.col, o.end);
          const under = s.marks[o.line - 1]!.find(([a, z]) => a <= o.col && o.end <= z)?.[3];
          const tok: Tok | undefined =
            under === 'a' ? 'a'
            : !/\w/.test(w) ? undefined // 演算子。色を付けると、かえって読みにくい
            : w === 'self' ? 'u'
            : KEYWORDS.has(w) ? 'k'
            : PRIMITIVES.has(w) ? 't'
            : tokOf(o.key, o.kind) ?? (o.key.includes('#local ') ? undefined : under);
          row.push(tok ? [o.col, o.end, o.def ? 'd' : 'n', tok] : [o.col, o.end, o.def ? 'd' : 'n']);
        }
        names.set(o.line, row);
      }
    const lines = [];
    for (let n = a; n <= z; n++) lines.push({ text: s.lines[n - 1]!, marks: overlay(s.marks[n - 1]!, names.get(n) ?? []) });
    return { from: a, total: s.lines.length, lines };
  }

  /** その位置の名前の定義。候補が複数あれば全部返す */
  async def(path: string, line: number, col: number): Promise<DefRes> {
    if (!this.db) return this.guess(path, line, col, 'no_index');
    const rows = this.db
      .prepare<[string, number, number, number], { id: number; key: string; name: string; kind: string; signature: string; doc: string; external: string | null; def: number }>(
        `SELECT s.*, max(o.is_def) AS def FROM occurrence o JOIN file f ON f.id = o.file_id JOIN symbol s ON s.id = o.symbol_id
         WHERE f.path = ? AND o.line = ? AND o.col <= ? AND o.end_col > ? GROUP BY s.id ORDER BY s.key LIKE '%#local %', s.id`,
      )
      .all(path, line, col, col);
    if (!rows.length) return this.guess(path, line, col, this.isIndexed(path) ? 'not_in_index' : 'file_not_indexed');
    const items: DefItem[] = [];
    for (const r of rows) {
      const defs = this.db.prepare<[number], Raw>(`${PLACE} WHERE o.symbol_id = ? AND o.is_def = 1 ORDER BY f.path, o.line`).all(r.id);
      const refs = this.db.prepare<[number], number>('SELECT count(*) FROM (SELECT DISTINCT file_id, line FROM occurrence WHERE symbol_id = ? AND is_def = 0)').pluck().get(r.id)!;
      items.push({
        symbol: r.key, name: r.name, kind: r.kind, owner: owner(r.key), signature: paint(r.signature || r.name, path), doc: r.doc, refs, here: !!r.def,
        defs: await this.places(defs),
        external: r.external ? { crate: r.external, url: docUrl(r.external, r.name) } : null,
      });
    }
    const kind = items.some((i) => i.defs.length) ? 'exact' : items.some((i) => i.external) ? 'external' : 'none';
    return { kind, ...(kind === 'none' ? { reason: 'no_definition' as const } : {}), items };
  }

  /** 索引にない名前を、文字の一致で探す。違うかもしれないので、guess と分かるように返す */
  private async guess(path: string, line: number, col: number, reason: NonNullable<DefRes['reason']>): Promise<DefRes> {
    const s = await this.source(path), text = s.lines[line - 1] ?? '';
    const m = s.marks[line - 1]?.find(([a, z, cls]) => cls === 'g' && a <= col && col < z);
    if (!m) return { kind: 'none', reason, items: [] };
    const name = text.slice(m[0], m[1]), after = text.slice(m[1]);
    const call = /^\s*(::<[^>]*>)?(\(|!(?!=))/.test(after), member = /(\.|->|::)\s*$/.test(text.slice(0, m[0]));
    // 押した所が定義そのもの
    const self = new RegExp(DEF_HEAD.source + '$').test(text.slice(0, m[0]));
    const defs = self
      ? [{ path, line, col: m[0], text: text.trim().slice(0, 200), scope: '', ...(await this.guessBody(path, line)) }]
      : (!call && !member && (await this.guessLocal(path, line, name))) || (await this.guessDefs(path, name, call, member));
    if (!defs.length) return { kind: 'none', reason, items: [] };
    const here = defs.length === 1 && defs[0]!.path === path && defs[0]!.line === line;
    return { kind: 'guess', reason, items: [{ symbol: '', name, kind: '', owner: '', signature: paint(defs.length === 1 ? defs[0]!.text : name, path), doc: '', refs: 0, here, defs, external: null }] };
  }

  /** 関数の中で決めた名前か、引数なら、上に向かって探す。字下げを見て、隣の関数の中には入らない */
  private async guessLocal(path: string, line: number, name: string): Promise<Place[] | null> {
    if (!/^[a-z_]/.test(name)) return null;
    const { lines, marks } = await this.source(path), re = binds(name);
    // コメントや文字列の中にあるだけなら、数えない
    const at = (n: number) => marks[n - 1]!.find(([a, z, c]) => c === 'g' && lines[n - 1]!.slice(a, z) === name)?.[0];
    const place = (n: number): Place[] => [{ path, line: n, col: at(n)!, text: lines[n - 1]!.trim().slice(0, 200), scope: '' }];
    const keyword = (n: number) => marks[n - 1]!.find(([a, z, c]) => c === 'k' && FN_HEAD.test(lines[n - 1]!.slice(a, z)))?.[0];
    /** 関数の頭の行なら、引数を探し始める桁 */
    const head = (n: number) => keyword(n) ?? (BRACE_FN.test(path) && /^\s*(?!(if|for|while|switch|catch|else|return|do|try|with)\b)[\w$].*\(.*\{\s*$/.test(lines[n - 1]!) ? 0 : undefined);
    let cur = indent(lines[line - 1]!) + 1, loose = 0;
    for (let n = line; n > 0 && line - n < 3000; n--) {
      const t = lines[n - 1]!;
      if (!t.trim()) continue;
      const d = indent(t), from = d < cur || re.test(t) ? head(n) : undefined, fn = from !== undefined;
      if (d < cur && fn) {
        // 外側の関数。引数が何行にも分かれていても、本体が始まるまで見る
        for (let k = n; k <= lines.length && k < n + 40; k++) {
          if (at(k) !== undefined && (k > n || at(k)! > from)) return place(k);
          if (/[{:]\s*$/.test(lines[k - 1]!)) break;
        }
        if (loose) return place(loose);
        if (d === 0) return null;
      } else if (!fn && re.test(t) && at(n) !== undefined) {
        if (d <= cur) return place(n);
        // 先に閉じた塊の中。Python などでは外からも見えるので、ほかになければ使う
        loose ||= n;
      }
      // 「) -> T {」や「} else {」は塊の頭ではない。頭の行は、もっと上にある
      if (!/^\s*[)\]}]/.test(t)) cur = Math.min(cur, d);
    }
    return null;
  }

  private async guessDefs(path: string, name: string, call: boolean, member: boolean): Promise<Place[]> {
    if (this.db) {
      // 索引のほかの場所に、同じ名前の定義があれば、それが一番たしか
      const rows = this.db
        .prepare<[string], Raw & { kind: string; key: string }>(
          `SELECT o.file_id, f.path, o.line, o.col, o.body_from AS a, o.body_to AS z, s.kind, s.key FROM symbol s JOIN occurrence o ON o.symbol_id = s.id AND o.is_def = 1 JOIN file f ON f.id = o.file_id
           WHERE s.name = ? AND s.key NOT LIKE '%#local %' AND s.kind NOT IN ('param', 'self', 'type param') LIMIT 200`,
        )
        .all(name);
      const score = (r: (typeof rows)[number]) => (r.path === path ? 4 : 0) + (inTest(r.path, r.key) ? 0 : 5) + (/fn|method|macro/.test(r.kind) === call ? 3 : 0);
      if (rows.length) return this.places(rows.sort((a, b) => score(b) - score(a) || (a.path < b.path ? -1 : 1)).slice(0, GUESSES));
    }
    const ext = /\.[^./]+$/.exec(path)?.[0] ?? '';
    const all = (await this.repo.grep(this.row.sha, name, { word: true })).filter((h) => langOf(h.path)?.names);
    let hits = all.filter((h) => defines(name, h.path).test(h.text));
    if (!hits.length) hits = await this.members(name, all, member);
    const score = (h: { path: string }) => (h.path === path ? 4 : 0) + (inTest(h.path, '') ? 0 : 5) + (h.path.endsWith(ext) ? 2 : 0) + (h.path.slice(0, h.path.lastIndexOf('/')) === path.slice(0, path.lastIndexOf('/')) ? 2 : 0);
    return Promise.all(hits.sort((a, b) => score(b) - score(a)).slice(0, GUESSES).map(async (h) => ({ path: h.path, line: h.line, col: Math.max(0, h.text.indexOf(name)), text: h.text.trim().slice(0, 200), scope: '', ...(await this.guessBody(h.path, h.line)) })));
  }

  /** 構造体、enum、Go の var ( … ) などの中で、その名前を並べている行 */
  private async members(name: string, all: { path: string; line: number; text: string }[], member: boolean) {
    const re = new RegExp(`^\\s+(?:(?:pub(?:\\([^)]*\\))?|public|private|protected|readonly|static|final)\\s+)*${name}\\b\\??(?:(\\s*:|\\s+[\\w*\\[])|\\s*(?:[=,({]|$))`);
    const out: typeof all = [];
    for (const h of all.filter((x) => re.test(x.text)).slice(0, 80)) {
      const { lines } = await this.source(h.path), d = indent(h.text);
      let n = h.line - 1;
      while (n > 0 && (!lines[n - 1]!.trim() || indent(lines[n - 1]!) >= d)) n--;
      const top = n > 0 ? lines[n - 1]! : '';
      if (/\benum\b|^\s*(var|const)\s*\(/.test(top) || (member && re.exec(h.text)![1] && /\b(struct|class|interface|type|union|record)\b/.test(top))) out.push(h);
    }
    return out;
  }

  private async guessBody(path: string, line: number): Promise<Pick<Place, 'body'>> {
    const to = bodyEnd((await this.source(path)).lines, line);
    return to > line ? { body: [line, to] } : {};
  }

  /** 名前・ファイル・中身から探す */
  async search(type: SearchType, query: string): Promise<SearchRes> {
    const text = query.trim(), low = text.toLowerCase();
    const done = (hits: Hit[], guess = false): SearchRes => ({ type, hits: hits.slice(0, HITS), more: hits.length > HITS, guess });
    if (!text) return done([]);
    /** 完全一致、先頭一致、それ以外の順 */
    const rank = (name: string) => { const n = name.toLowerCase(); return name === text ? 0 : n === low ? 1 : n.startsWith(low) ? 2 : 3; };

    if (type === 'file') {
      // 空白で区切った全部を含むもの
      const words = low.split(/\s+/), base = (p: string) => p.slice(p.lastIndexOf('/') + 1);
      const files = [...(await this.tree()).keys()].filter((p) => words.every((w) => p.toLowerCase().includes(w)));
      const key = (p: string) => [Math.min(rank(base(p)), rank(base(p).replace(/\.[^.]+$/, ''))), base(p).toLowerCase().includes(words.at(-1)!) ? 0 : 1, p.length] as const;
      const keys = new Map(files.map((p) => [p, key(p)]));
      files.sort((a, b) => { const x = keys.get(a)!, y = keys.get(b)!; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || (a < b ? -1 : 1); });
      return done(files.map((path) => ({ path, line: 0, text: '', label: '' })));
    }

    if (type === 'text') {
      // 大文字を含めて打ったときだけ、大文字と小文字を区別する
      const hits = await this.repo.grep(this.row.sha, text, { ignoreCase: text === low });
      // 1つのファイルで埋まらないようにする
      const n = new Map<string, number>();
      const few = hits.filter((h) => { const k = (n.get(h.path) ?? 0) + 1; n.set(h.path, k); return k <= 20; });
      // 本体のコード、テスト、文書の順
      const order = (p: string) => (langOf(p)?.names ? (inTest(p, '') ? 1 : 0) : 2);
      few.sort((a, b) => order(a.path) - order(b.path));
      return done(few.map((h) => ({ path: h.path, line: h.line, text: h.text.trim().slice(0, 200), label: '' })));
    }

    // Socket::process のように、持ち主も書ける
    const parts = text.split(/::|\.|#/).filter(Boolean), name = parts.at(-1) ?? text, by = parts.slice(0, -1).join('::').toLowerCase();
    const nameRank = (n: string) => (n === name ? 0 : n.toLowerCase() === name.toLowerCase() ? 1 : n.toLowerCase().startsWith(name.toLowerCase()) ? 2 : 3);
    if (this.db) {
      const rows = this.db
        .prepare<[string], { key: string; name: string; kind: string; signature: string; path: string; line: number }>(
          `SELECT s.key, s.name, s.kind, s.signature, f.path, o.line FROM symbol s JOIN occurrence o ON o.symbol_id = s.id AND o.is_def = 1 JOIN file f ON f.id = o.file_id
           WHERE s.name LIKE '%' || ? || '%' ESCAPE '\\' AND s.key NOT LIKE '%#local %' AND s.kind NOT IN ('param', 'self', 'type param') LIMIT 3000`,
        )
        .all(name.replace(/[\\%_]/g, '\\$&'))
        .filter((r) => !by || owner(r.key).toLowerCase().includes(by) || r.path.toLowerCase().includes(by));
      const order = (r: (typeof rows)[number]) => nameRank(r.name) * 10 + (inTest(r.path, r.key) ? 5 : 0) + (r.kind === 'field' || r.kind === 'variant' ? 1 : 0);
      rows.sort((a, b) => order(a) - order(b) || a.name.length - b.name.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
      if (rows.length || this.row.status === 'ready') return done(rows.map((r) => ({ path: r.path, line: r.line, text: (r.signature || r.name).replace(/\s+/g, ' ').slice(0, 200), label: label(r.key, r.name, r.kind) })));
    }
    const hits = (await this.repo.grep(this.row.sha, name, { ignoreCase: true }))
      .map((h) => ({ ...h, name: langOf(h.path)?.names ? definedName(h.text) ?? '' : '' }))
      .filter((h) => h.name.toLowerCase().includes(name.toLowerCase()));
    hits.sort((a, b) => nameRank(a.name) - nameRank(b.name) || Number(inTest(a.path, '')) - Number(inTest(b.path, '')) || a.name.length - b.name.length);
    return done(hits.map((h) => ({ path: h.path, line: h.line, text: h.text.trim().slice(0, 200), label: h.name })), true);
  }

  /** その行がある関数など */
  async labelAt(path: string, line: number): Promise<string> {
    const s = (await this.file(path)).scopes.filter((x) => x.from <= line && x.to >= line);
    return (s.filter((x) => !x.label.startsWith('mod ')).at(-1) ?? s.at(-1))?.label ?? '';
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

/** 定義らしい行から、その中身の終わりを、字下げで見つける */
function bodyEnd(lines: string[], line: number): number {
  const base = indent(lines[line - 1]!);
  let last = line;
  for (let n = line + 1; n <= lines.length && n - line < 2000; n++) {
    const t = lines[n - 1]!, body = t.trim();
    if (!body) continue;
    if (indent(t) > base) { last = n; continue; }
    // 引数を何行にも分けた関数の「) -> T {」は、まだ頭の続き。「{」だけの行も同じ
    if (indent(t) === base && /^(\).*[{:]|\{)$/.test(body)) { last = n; continue; }
    return indent(t) === base && /^([}\])]|end\b)/.test(body) ? n : last;
  }
  return last;
}
/** 索引がないファイルで、いる場所の表示に使う範囲 */
function guessScopes(s: Source, path: string): Scope[] {
  const lang = langOf(path), out: Scope[] = [];
  if (!lang?.names) return out;
  s.lines.forEach((t, i) => {
    const name = definedName(t);
    if (!name || !s.marks[i]!.some(([a, z, c]) => c === 'g' && t.slice(a, z) === name)) return;
    const to = bodyEnd(s.lines, i + 1);
    if (to > i + 1) out.push({ label: name, line: i + 1, from: i + 1, to });
  });
  return out;
}
/** 署名など、短いコードの色分け */
function paint(text: string, path: string): Line[] {
  const lines = text.split('\n'), marks = colorize(text, lines, langOf(path));
  return lines.map((t, i) => ({ text: t, marks: marks[i]! }));
}

/** 関数を示す言葉がなく、形でしか分からない言語 */
const BRACE_FN = /\.(c|h|cc|cpp|cxx|hpp|hh|java|cs|[cm]?[jt]sx?)$/;
const HITS = 80, GUESSES = 8;
const inTest = (path: string, key: string) => /(^|\/)(tests?|__tests__|benches|examples|testdata|fixtures|fuzz)(\/|\.)|[._-]tests?\.\w+$/.test(path) || /\/tests?\//.test(key);

type Raw = { file_id: number; path: string; line: number; col: number; a: number | null; z: number | null };
/** 「どこにいるか」に使う定義。1行だけのものは、関数に限る（フィールドなどを除く） */
const NAMED = "(o.body_to > o.body_from OR s.kind IN ('fn', 'method', 'trait method'))";
const PLACE = 'SELECT o.file_id, f.path, o.line, o.col, o.body_from AS a, o.body_to AS z FROM occurrence o JOIN file f ON f.id = o.file_id';

function parse(buf: Buffer, path: string): Source {
  if (buf.subarray(0, 8000).includes(0)) throw new Unreadable('テキストではないので表示できません');
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const marks = colorize(text, lines, langOf(path));
  return { lines, marks };
}

/** 色分けの上に、タップできる名前を重ねる。名前のほうを優先する */
export function overlay(base: Mark[], names: Mark[]): Mark[] {
  const out: Mark[] = [];
  let j = 0;
  for (const [a, z, cls, tok] of base) {
    const rest = (x: number, y: number): Mark => (tok ? [x, y, cls, tok] : [x, y, cls]);
    let at = a;
    while (j < names.length && names[j]![0] < z) {
      const n = names[j]!;
      if (n[1] <= at && n[0] < at) { out.push(n); j++; continue; }
      if (n[0] > at) out.push(rest(at, n[0]));
      out.push(n);
      at = Math.max(at, n[1]);
      j++;
    }
    if (at < z) out.push(rest(at, z));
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
