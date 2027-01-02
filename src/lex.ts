import { KEYWORDS as RUST_KEYWORDS, PRIMITIVES as RUST_PRIMITIVES, scan as scanRust, type Span } from './rust.ts';
import type { Mark, Tok } from './types.ts';

/** 言語ごとの、コメント・文字列・予約語。意味は見ない */
export type Lang = { scan: (src: string) => Iterable<Span>; keywords: Set<string>; types: Set<string>; /** 名前をタップできるようにする */ names: boolean; rust?: boolean; /** 大文字で始まる関数がある */ upperFn?: boolean };

const set = (s: string) => new Set(s.split(' ').filter(Boolean));
function scanner(re: RegExp): Lang['scan'] {
  return function* (src) {
    for (const m of src.matchAll(re)) yield { from: m.index, to: m.index + m[0].length, type: /^(\/\/|\/\*|#|--)/.test(m[0]) ? 'comment' : 'string' };
  };
}
const C_COMMENT = String.raw`\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$(?![\s\S]))`;
const DQ = String.raw`"(?:[^"\\\n]|\\[\s\S])*"?`, SQ = String.raw`'(?:[^'\\\n]|\\[\s\S])*'?`, BQ = '`(?:[^`\\\\]|\\\\[\\s\\S])*`?';
const HASH = String.raw`(?<=^|[\s;(])#[^\n]*`;
const cLike = scanner(new RegExp(`${C_COMMENT}|${DQ}|${SQ}`, 'g'));

const RUST: Lang = { scan: scanRust, keywords: RUST_KEYWORDS, types: RUST_PRIMITIVES, names: true, rust: true };
const GO: Lang = {
  scan: scanner(new RegExp(`${C_COMMENT}|${DQ}|\`[^\`]*\`?|${SQ}`, 'g')), names: true, upperFn: true,
  keywords: set('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false iota'),
  types: set('any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr'),
};
const JS: Lang = {
  scan: scanner(new RegExp(`${C_COMMENT}|${DQ}|${SQ}|${BQ}`, 'g')), names: true,
  keywords: set('abstract as async await break case catch class const continue debugger declare default delete do else enum export extends false finally for from function get if implements import in infer instanceof interface is keyof let module namespace new null of override package private protected public readonly return satisfies set static super switch this throw true try type typeof undefined var void while with yield'),
  types: set('any bigint boolean never number object string symbol unknown'),
};
const PY: Lang = {
  scan: scanner(new RegExp(String.raw`#[^\n]*|"""[\s\S]*?(?:"""|$(?![\s\S]))|'''[\s\S]*?(?:'''|$(?![\s\S]))|${DQ}|${SQ}`, 'g')), names: true,
  keywords: set('and as assert async await break case class continue def del elif else except False finally for from global if import in is lambda match None nonlocal not or pass raise return self True try while with yield'),
  types: set('bool bytes dict float frozenset int list object set str tuple'),
};
const C: Lang = {
  scan: cLike, names: true,
  keywords: set('alignas alignof auto break case catch class concept const consteval constexpr continue decltype default define delete do else endif enum explicit export extern false final for friend goto if ifdef ifndef include inline mutable namespace new noexcept nullptr NULL operator override pragma private protected public register requires return sizeof static struct switch template this throw true try typedef typename undef union using virtual volatile while'),
  types: set('bool char double float int int8_t int16_t int32_t int64_t long short signed size_t ssize_t uint8_t uint16_t uint32_t uint64_t unsigned void wchar_t'),
};
const JVM: Lang = {
  scan: cLike, names: true,
  keywords: set('abstract as assert break by case catch class companion const continue data def default do else enum extends false final finally for fun given if implements import in init inline instanceof interface internal is lateinit lazy match native new null object open operator out override package private protected public record return sealed static super suspend switch synchronized this throw throws trait transient true try type val var volatile when where while with yield'),
  types: set('boolean byte char double float int long short void Any Boolean Byte Char Double Float Int Long Short String Unit'),
};
const RB: Lang = {
  scan: scanner(new RegExp(`${HASH}|${DQ}|${SQ}`, 'gm')), names: true,
  keywords: set('alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield attr_reader attr_accessor require'),
  types: set(''),
};
/** 設定ファイルなど。色分けだけをする */
const CONF: Lang = { scan: scanner(new RegExp(`${HASH}|${DQ}|${SQ}`, 'gm')), names: false, keywords: set('true false null'), types: set('') };
const SH: Lang = { ...CONF, keywords: set('if then else elif fi for in do done while until case esac function return exit local export set unset source trap shift readonly') };
const JSON_: Lang = { ...CONF, scan: scanner(new RegExp(DQ, 'g')) };

const BY_EXT: Record<string, Lang> = {
  rs: RUST, go: GO, ts: JS, tsx: JS, js: JS, jsx: JS, mjs: JS, cjs: JS, mts: JS, cts: JS, py: PY, pyi: PY,
  c: C, h: C, cc: C, cpp: C, cxx: C, hpp: C, hh: C, zig: C, proto: { ...C, names: true }, java: JVM, kt: JVM, kts: JVM, scala: JVM, swift: JVM, cs: JVM,
  rb: RB, toml: CONF, yaml: CONF, yml: CONF, sh: SH, bash: SH, json: JSON_,
};
export function langOf(path: string): Lang | null {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (/^(Makefile|Dockerfile)/.test(base)) return SH;
  const i = base.lastIndexOf('.');
  return i > 0 ? BY_EXT[base.slice(i + 1).toLowerCase()] ?? null : null;
}

/** 名前の形と、すぐ後ろの文字から、種類の見当を付ける */
function shape(w: string, before: string, after: string, { rust, upperFn }: Lang): Tok | undefined {
  if (rust && /^!(?!=)/.test(after)) return 'm';
  if (/^\(/.test(after) || (rust && /^::<[^>\n]*>\(/.test(after))) return /^[A-Z]/.test(w) && !upperFn ? 't' : 'f';
  if (/(^|[^.])\.$/.test(before)) return 'p';
  if (/^[A-Z][A-Z0-9_]+$/.test(w)) return 'v';
  return /^[A-Z]/.test(w) ? 't' : undefined;
}

/** 行ごとの色分け。索引の情報は、あとから上に重ねる */
export function colorize(text: string, lines: string[], lang: Lang | null): Mark[][] {
  const marks: Mark[][] = lines.map(() => []);
  if (!lang) return marks;
  let row = 0, start = 0;
  const put = (from: number, to: number, cls: Mark[2], tok?: Tok) => {
    while (row < lines.length && from > start + lines[row]!.length) start += lines[row++]!.length + 1;
    // 複数行にわたるものは、行ごとに切る
    for (let r = row, s = start; r < lines.length && s < to; s += lines[r++]!.length + 1) {
      const a = Math.max(0, from - s), z = Math.min(lines[r]!.length, to - s);
      if (z > a) marks[r]!.push(tok ? [a, z, cls, tok] : [a, z, cls]);
    }
  };
  const words = (from: number, to: number) => {
    const part = text.slice(from, to);
    // #[derive(…)] のような属性は、本文より控えめに見せる
    const attrs = lang.rust ? [...part.matchAll(/#!?\[[^\]\n]*\]?/g)].map((m) => [m.index, m.index + m[0].length] as const) : [];
    let k = 0;
    for (const m of part.matchAll(/'?\b[A-Za-z_]\w*|\b\d\w*(?:\.\d\w*)?/g)) {
      const w = m[0], a = from + m.index, z = a + w.length;
      while (k < attrs.length && attrs[k]![1] <= m.index) k++;
      if (/^\d/.test(w)) put(a, z, 'x', 'v');
      else if (w.startsWith("'")) put(a, z, 'x', 'l');
      else if (k < attrs.length && attrs[k]![0] <= m.index) put(a, z, 'x', 'a');
      else if (w === 'self' || w === 'this') put(a, z, 'k', 'u');
      else if (lang.keywords.has(w)) put(a, z, 'k');
      else if (lang.types.has(w)) put(a, z, 'x', 't');
      else if (lang.names) put(a, z, 'g', shape(w, text.slice(Math.max(0, a - 2), a), text.slice(z, z + 60), lang));
    }
  };
  let at = 0;
  for (const s of lang.scan(text)) {
    words(at, s.from);
    if (s.type === 'comment') put(s.from, s.to, 'c', lang.rust && /^(\/\/[/!]|\/\*[*!])/.test(text.slice(s.from, s.from + 3)) ? 'o' : undefined);
    else put(s.from, s.to, 's');
    at = s.to;
  }
  words(at, text.length);
  return marks;
}

const BY_KIND: Record<string, Tok> = {
  struct: 't', enum: 't', trait: 't', type: 't', union: 't', 'type param': 't', 'associated type': 't', interface: 't', class: 't',
  fn: 'f', method: 'f', 'trait method': 'f', macro: 'm', attribute: 'm', const: 'v', static: 'v', variant: 'v', 'static field': 'v', field: 'p', mod: 'q',
};
/** 索引のシンボルの種類。外部のものは種類が入っていないので、シンボルの書き方から読む */
export function tokOf(key: string, kind: string): Tok | undefined {
  if (BY_KIND[kind]) return BY_KIND[kind];
  if (kind || key.includes('#local ')) return undefined;
  if (/\)\.$/.test(key)) return 'f';
  if (/!$/.test(key)) return 'm';
  if (/#[^#/\]]+#$/.test(key)) return 'v';
  if (/#$|\]$/.test(key)) return 't';
  if (/\/$/.test(key)) return 'q';
  if (/\.$/.test(key)) return /(^|[/#\]])[A-Z][A-Z0-9_]*\.$/.test(key) ? 'v' : 'p';
  return undefined;
}

/* ───────── 文字一致で定義を探すための形 ───────── */
const q = (n: string) => n.replace(/[^\w]/g, '\\$&');
const DEF = String.raw`\b(?:fn|func|fun|function\*?|def|class|struct|enum|union|trait|interface|type|const|static|mod|module|namespace|object|record|contract|protocol|macro_rules!)\s+(?:mut\s+)?(?:\([^)]*\)\s*)?(?:self\.)?`;
/** その行が、その名前の定義らしいか */
export const defines = (n: string, path: string): RegExp => {
  const alt = [`${DEF}${q(n)}\\b`, String.raw`^\s*#\s*define\s+${q(n)}\b`, String.raw`^(?:export\s+)?(?:let|var)\s+${q(n)}\b`];
  if (/\.(c|cc|cpp|cxx|h|hpp|hh)$/.test(path)) alt.push(String.raw`^[A-Za-z_][\w\s*&:<>,]*\b${q(n)}\s*\([^;]*$`, String.raw`^\s*}\s*${q(n)}\s*;`);
  if (/\.(java|kt|scala|cs|swift)$/.test(path)) alt.push(String.raw`^\s*(?:(?:public|private|protected|internal|static|final|abstract|override|async|synchronized)\s+)+[\w<>\[\],.\s?]*\b${q(n)}\s*\(`);
  if (/\.[cm]?[jt]sx?$/.test(path)) alt.push(String.raw`^\s*(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*${q(n)}\s*\([^;]*\)\s*(?::[^;=]+)?\{\s*$`);
  if (/\.pyi?$/.test(path)) alt.push(String.raw`^${q(n)}\s*(?::[^=]+)?=[^=]`);
  if (/\.(pyi?|rb)$/.test(path)) alt.push(String.raw`\bself\.${q(n)}\s*(?::[^=]+)?=[^=]`, String.raw`^\s*@${q(n)}\s*=[^=]`);
  if (/\.[cm]?[jt]sx?$/.test(path)) alt.push(String.raw`\bthis\.${q(n)}\s*=[^=]`);
  return new RegExp(alt.join('|'));
};
/** 定義する名前の、すぐ手前まで */
export const DEF_HEAD = new RegExp(DEF);
/** 関数の始まりの行 */
export const FN_HEAD = /\b(?:fn|func|fun|function|def)\b/;
/** 定義の行から、名前を取り出す */
export const definedName = (line: string): string | null => new RegExp(`${DEF}([A-Za-z_]\\w*)`).exec(line)?.[1] ?? null;
/** 関数の中で、その名前を決めている行らしいか */
export const binds = (n: string): RegExp =>
  new RegExp(String.raw`\b(?:let|var|val|const|for|if let|while let)\b[^=;]*\b${q(n)}\b|\b${q(n)}\b[\w,\s]*:=|^\s*${q(n)}\s*(?::[^=]+)?=[^=]|\b${q(n)}\b[^=()]*\)?\s*(?::[^=]+)?=>`);
