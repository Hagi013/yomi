import Database from 'better-sqlite3';
import type { Repo } from './git.ts';

/** 本体コードに出てくる名前が、どれだけ定義につながるか */
export type Coverage = { names: number; def: number; inRepo: number; many: number; external: number; missing: number; files: [string, number][] };

const KEYWORDS = new Set(
  ('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while union macro_rules ' +
    'bool char str u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize f32 f64').split(' '),
);
const TEST_PATH = /(^|\/)(tests?|benches|examples|fuzz)(\/|\.rs$)|_tests?\.rs$/;

/** コメントと文字列を、位置を変えずに空白にする */
export function mask(src: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  let out = '', i = 0;
  while (i < src.length) {
    const rest2 = src.slice(i, i + 2);
    let z = -1;
    if (rest2 === '//') {
      z = src.indexOf('\n', i);
      if (z < 0) z = src.length;
    } else if (rest2 === '/*') {
      let depth = 1;
      for (z = i + 2; z < src.length && depth; ) {
        const t = src.slice(z, z + 2);
        if (t === '/*') { depth++; z += 2; } else if (t === '*/') { depth--; z += 2; } else z++;
      }
    } else if (src[i] === '"') {
      for (z = i + 1; z < src.length && src[z] !== '"'; z++) if (src[z] === '\\') z++;
      z++;
    } else if (src[i] === "'") {
      const m = /^'(\\(x[0-9a-fA-F]{2}|u\{[^}]*\}|.)|[^\\'\n])'/u.exec(src.slice(i, i + 16));
      // 閉じていなければライフタイム（'a）なので、そのまま残す
      if (m) z = i + m[0].length;
    } else if (/[A-Za-z0-9_]/.test(src[i]!)) {
      const w = /^\w+/.exec(src.slice(i, i + 300))![0];
      const raw = /^(b|c)?r$/.test(w) ? /^(#*)"/.exec(src.slice(i + w.length, i + w.length + 40)) : null;
      if ((w === 'b' || w === 'c') && /["']/.test(src[i + 1] ?? '')) z = i + 1;
      else if (raw) {
        const end = `"${raw[1]}`, e = src.indexOf(end, i + w.length + raw[0].length);
        z = e < 0 ? src.length : e + end.length;
      } else {
        out += w;
        i += w.length;
        continue;
      }
    }
    if (z < 0) out += src[i++];
    else {
      out += blank(src.slice(i, z));
      i = Math.min(z, src.length);
    }
  }
  return out;
}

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
          if (m[0].startsWith("'") || m[0] === '_' || KEYWORDS.has(m[0])) continue;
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
