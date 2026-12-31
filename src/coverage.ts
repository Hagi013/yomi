import Database from 'better-sqlite3';
import type { Repo } from './git.ts';
import { KEYWORDS, mask, PRIMITIVES } from './rust.ts';

/** 本体コードに出てくる名前が、どれだけ定義につながるか */
export type Coverage = { names: number; def: number; inRepo: number; many: number; external: number; missing: number; files: [string, number][] };

const TEST_PATH = /(^|\/)(tests?|benches|examples|fuzz)(\/|\.rs$)|_tests?\.rs$/;

export async function coverage(dbFile: string, repo: Repo, sha: string): Promise<Coverage> {
  const db = new Database(dbFile, { readonly: true });
  try {
    const c: Coverage = { names: 0, def: 0, inRepo: 0, many: 0, external: 0, missing: 0, files: [] };
    const at = db.prepare<[string], { line: number; col: number; is_def: number; defs: number }>(`
      SELECT o.line, o.col, o.is_def, (SELECT count(*) FROM occurrence d WHERE d.symbol_id = o.symbol_id AND d.is_def = 1) AS defs
      FROM occurrence o JOIN file f ON f.id = o.file_id WHERE f.path = ?`);
    for (const f of await repo.tree(sha)) {
      if (!f.path.endsWith('.rs') || f.path === 'build.rs' || TEST_PATH.test(f.path)) continue;
      const found = new Map<string, { def: boolean; defs: number }>();
      for (const o of at.all(f.path)) {
        const k = `${o.line}:${o.col}`, x = found.get(k) ?? { def: false, defs: 0 };
        found.set(k, { def: x.def || !!o.is_def, defs: Math.max(x.defs, o.defs) });
      }
      let missing = 0;
      const lines = mask((await repo.show(sha, f.path)).toString('utf8')).split('\n');
      const tests = lines.findIndex((l) => /^\s*(pub(\([^)]*\))?\s+)?mod tests?\s*\{/.test(l));
      lines.slice(0, tests < 0 ? undefined : tests).forEach((l, i) => {
        if (/^\s*#!?\[/.test(l)) return;
        for (const m of l.matchAll(/'?\b[A-Za-z_]\w*/g)) {
          if (m[0].startsWith("'") || m[0] === '_' || KEYWORDS.has(m[0]) || PRIMITIVES.has(m[0])) continue;
          const o = found.get(`${i + 1}:${m.index}`);
          c.names++;
          if (!o) missing++;
          else if (o.def) c.def++;
          else if (o.defs === 0) c.external++;
          else if (o.defs === 1) c.inRepo++;
          else c.many++;
        }
      });
      c.missing += missing;
      if (missing) c.files.push([f.path, missing]);
    }
    c.files.sort((a, b) => b[1] - a[1]);
    return c;
  } finally {
    db.close();
  }
}
