/** Rust のソースを、コメント・文字列・それ以外に分ける。意味は見ない */

export const KEYWORDS = new Set(
  'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while union macro_rules'.split(' '),
);
export const PRIMITIVES = new Set('bool char str u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize f32 f64'.split(' '));

export type Span = { from: number; to: number; type: 'comment' | 'string' };

export function* scan(src: string): Generator<Span> {
  let i = 0;
  while (i < src.length) {
    const two = src.slice(i, i + 2);
    let z = -1;
    let type: Span['type'] = 'string';
    if (two === '//') {
      type = 'comment';
      z = src.indexOf('\n', i);
      if (z < 0) z = src.length;
    } else if (two === '/*') {
      type = 'comment';
      let depth = 1;
      for (z = i + 2; z < src.length && depth; ) {
        const t = src.slice(z, z + 2);
        if (t === '/*') { depth++; z += 2; } else if (t === '*/') { depth--; z += 2; } else z++;
      }
    } else if (src[i] === '"') {
      for (z = i + 1; z < src.length && src[z] !== '"'; z++) if (src[z] === '\\') z++;
      z++;
    } else if (src[i] === "'") {
      // 閉じていなければライフタイム（'a）なので、文字列とみなさない
      const m = /^'(\\(x[0-9a-fA-F]{2}|u\{[^}]*\}|.)|[^\\'\n])'/u.exec(src.slice(i, i + 16));
      if (m) z = i + m[0].length;
    } else if (/[A-Za-z0-9_]/.test(src[i]!)) {
      const w = /^\w+/.exec(src.slice(i, i + 300))![0];
      const raw = /^(b|c)?r$/.test(w) ? /^(#*)"/.exec(src.slice(i + w.length, i + w.length + 40)) : null;
      if ((w === 'b' || w === 'c') && /["']/.test(src[i + 1] ?? '')) z = i + 1;
      else if (raw) {
        const end = `"${raw[1]}`, e = src.indexOf(end, i + w.length + raw[0].length);
        z = e < 0 ? src.length : e + end.length;
      } else {
        i += w.length;
        continue;
      }
    }
    if (z < 0) i++;
    else {
      z = Math.min(z, src.length);
      yield { from: i, to: z, type };
      i = z;
    }
  }
}

/** コメントと文字列を、位置を変えずに空白にする */
export function mask(src: string): string {
  let out = '', at = 0;
  for (const s of scan(src)) {
    out += src.slice(at, s.from) + src.slice(s.from, s.to).replace(/[^\n]/g, ' ');
    at = s.to;
  }
  return out + src.slice(at);
}
