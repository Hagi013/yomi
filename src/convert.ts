import Database from 'better-sqlite3';
import { readFile, rename, rm } from 'node:fs/promises';
import type { Repo } from './git.ts';
import { kindName, parseSymbol, readDocuments, type Range } from './scip.ts';

const SCHEMA = `
CREATE TABLE file (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  lines INTEGER NOT NULL
);
CREATE TABLE symbol (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,       -- SCIPのシンボル。localはパスを前に付ける
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  signature TEXT NOT NULL DEFAULT '',
  doc TEXT NOT NULL DEFAULT '',
  external TEXT                   -- リポジトリ外ならクレート名
);
CREATE TABLE occurrence (
  file_id INTEGER NOT NULL REFERENCES file(id),
  line INTEGER NOT NULL,          -- 1始まり
  col INTEGER NOT NULL,           -- 0始まり、UTF-16
  end_col INTEGER NOT NULL,
  symbol_id INTEGER NOT NULL REFERENCES symbol(id),
  is_def INTEGER NOT NULL,
  body_from INTEGER,              -- 定義全体の範囲（定義のときだけ）
  body_to INTEGER
);
`;
// 入れ終わってから作るほうが速い
const INDEXES = `
CREATE INDEX occ_pos ON occurrence(file_id, line);
CREATE INDEX occ_sym ON occurrence(symbol_id, is_def);
CREATE INDEX sym_name ON symbol(name);
`;

/** SCIP の PositionEncoding */
const UTF16 = 2, UTF32 = 3;
const MAX_FILE = 20_000_000;

/** ファイルの行。桁を、索引の単位から UTF-16（JavaScript の文字列の単位）に直す */
export class Lines {
  private readonly rows: Buffer[] = [];
  constructor(buf: Buffer) {
    let a = 0;
    for (let z = buf.indexOf(10); z >= 0; z = buf.indexOf(10, a)) {
      this.rows.push(buf.subarray(a, z));
      a = z + 1;
    }
    if (a < buf.length) this.rows.push(buf.subarray(a));
  }
  get count() {
    return this.rows.length;
  }
  text(line: number) {
    return this.rows[line]?.toString('utf8') ?? '';
  }
  /** 範囲の外なら -1 */
  col(line: number, col: number, encoding: number): number {
    const row = this.rows[line];
    if (!row || col < 0) return -1;
    if (encoding === UTF16) return col <= row.toString('utf8').length ? col : -1;
    if (encoding === UTF32) {
      const cs = [...row.toString('utf8')];
      return col <= cs.length ? cs.slice(0, col).join('').length : -1;
    }
    return col <= row.length ? row.subarray(0, col).toString('utf8').length : -1;
  }
}

export type ConvertStats = { files: number; symbols: number; occurrences: number; dropped: number };

/**
 * SCIP を、引きやすい SQLite に直す。
 * 索引は信用しないコードが作ったものなので、コミットにないファイルや、範囲の外を指すものは捨てる。
 */
export async function convert(scipFile: string, repo: Repo, sha: string, dbFile: string): Promise<ConvertStats> {
  const tree = new Map((await repo.tree(sha)).map((f) => [f.path, f.size]));
  const tmp = `${dbFile}.tmp`;
  await rm(tmp, { force: true });
  const db = new Database(tmp);
  try {
    // 作り直せるので、途中で落ちたときの安全より速さを取る（できあがってから置き換える）
    db.pragma('journal_mode = OFF');
    db.pragma('synchronous = OFF');
    // シンボルは最後に入れるので、参照のずれは入れ終わってから確かめる
    db.pragma('foreign_keys = OFF');
    db.exec(SCHEMA);
    const addFile = db.prepare('INSERT INTO file (path, lines) VALUES (?, ?)');
    const addOcc = db.prepare('INSERT INTO occurrence VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const addSym = db.prepare('INSERT INTO symbol (id, key, name, kind, signature, doc, external) VALUES (?, ?, ?, ?, ?, ?, ?)');

    const ids = new Map<string, number>();
    const names = new Map<string, { name: string; kind: string; signature: string; doc: string }>();
    const defined = new Set<string>();
    const seen = new Set<string>();
    const stats: ConvertStats = { files: 0, symbols: 0, occurrences: 0, dropped: 0 };

    db.exec('BEGIN');
    for (const doc of readDocuments(await readFile(scipFile))) {
      const size = tree.get(doc.path);
      if (size === undefined || size > MAX_FILE || seen.has(doc.path)) {
        stats.dropped += doc.occurrences.length;
        continue;
      }
      seen.add(doc.path);
      // local はファイルの中だけで通じる番号なので、パスを付けて区別する
      const keyOf = (s: string) => (s.startsWith('local ') ? `${doc.path}#${s}` : s);
      const lines = new Lines(await repo.show(sha, doc.path));
      const fileId = Number(addFile.run(doc.path, lines.count).lastInsertRowid);
      stats.files++;
      for (const s of doc.symbols) names.set(keyOf(s.symbol), { name: s.name, kind: kindName(s.kind), signature: s.signature, doc: s.doc });

      for (const o of doc.occurrences) {
        const at = place(o.range, lines, doc.encoding);
        if (!at) {
          stats.dropped++;
          continue;
        }
        const key = keyOf(o.symbol);
        let id = ids.get(key);
        if (!id) ids.set(key, (id = ids.size + 1));
        if (o.isDef && !o.symbol.startsWith('local ')) defined.add(parseSymbol(o.symbol).package);
        const b = o.isDef && o.body && o.body.line >= 0 && o.body.endLine >= o.body.line && o.body.endLine < lines.count ? o.body : null;
        addOcc.run(fileId, at.line + 1, at.col, at.end, id, o.isDef ? 1 : 0, b ? b.line + 1 : null, b ? b.endLine + 1 : null);
        stats.occurrences++;
      }
    }
    for (const [key, id] of ids) {
      const n = names.get(key), local = key.includes('#local ');
      const p = local ? null : parseSymbol(key);
      addSym.run(id, key, n?.name || p?.name || '', n?.kind ?? '', n?.signature ?? '', n?.doc ?? '', p && !defined.has(p.package) ? p.package : null);
    }
    stats.symbols = ids.size;
    db.exec('COMMIT');
    db.exec(INDEXES);
    db.exec('ANALYZE');
    if ((db.pragma('foreign_key_check') as unknown[]).length) throw new Error('索引DBの参照がずれています');
    db.close();
    await rename(tmp, dbFile);
    return stats;
  } finally {
    if (db.open) db.close();
    await rm(tmp, { force: true });
  }
}

/** 名前の位置。1行に収まらないもの（ファイル全体を指す印）は、先頭の幅のない点にする */
function place(r: Range, lines: Lines, enc: number): { line: number; col: number; end: number } | null {
  const col = lines.col(r.line, r.col, enc);
  if (col < 0) return null;
  if (r.endLine !== r.line) return { line: r.line, col, end: col };
  const end = lines.col(r.line, r.endCol, enc);
  return end < col ? null : { line: r.line, col, end };
}
