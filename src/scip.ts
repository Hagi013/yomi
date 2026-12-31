import protobuf from 'protobufjs/minimal.js';

/** SCIP の索引のうち、使うところだけを読む。形式：https://github.com/scip-code/scip/blob/main/scip.proto */

/** 0始まり。桁は、そのファイルの文字コードの単位（rust-analyzer は UTF-8 のバイト） */
export type Range = { line: number; col: number; endLine: number; endCol: number };
export type Occurrence = { range: Range; symbol: string; isDef: boolean; body: Range | null };
export type SymbolInfo = { symbol: string; kind: number; name: string; signature: string; doc: string };
export type Document = { path: string; encoding: number; occurrences: Occurrence[]; symbols: SymbolInfo[] };

type Reader = protobuf.Reader;
const DEFINITION = 1;

/** ファイル（Document）を1つずつ返す。全体を一度に展開しない */
export function* readDocuments(buf: Uint8Array): Generator<Document> {
  const r = protobuf.Reader.create(buf);
  while (r.pos < r.len) {
    const tag = r.uint32();
    if (tag >>> 3 === 2) yield document(protobuf.Reader.create(r.bytes()));
    else r.skipType(tag & 7);
  }
}

function each(r: Reader, f: (field: number, wire: number) => boolean) {
  while (r.pos < r.len) {
    const tag = r.uint32();
    if (!f(tag >>> 3, tag & 7)) r.skipType(tag & 7);
  }
}
const sub = (r: Reader) => protobuf.Reader.create(r.bytes());

function document(r: Reader): Document {
  const d: Document = { path: '', encoding: 0, occurrences: [], symbols: [] };
  each(r, (n) => {
    if (n === 1) d.path = r.string();
    else if (n === 2) {
      const o = occurrence(sub(r));
      if (o) d.occurrences.push(o);
    } else if (n === 3) d.symbols.push(symbol(sub(r)));
    else if (n === 6) d.encoding = r.int32();
    else return false;
    return true;
  });
  return d;
}

function occurrence(r: Reader): Occurrence | null {
  let symbol = '', roles = 0;
  const old: number[] = [], oldBody: number[] = [];
  let typed: Range | null = null, typedBody: Range | null = null;
  each(r, (n, wire) => {
    if (n === 1) ints(r, wire, old);
    else if (n === 2) symbol = r.string();
    else if (n === 3) roles = r.int32();
    else if (n === 7) ints(r, wire, oldBody);
    else if (n === 8) typed = single(sub(r));
    else if (n === 9) typed = multi(sub(r));
    else if (n === 10) typedBody = single(sub(r));
    else if (n === 11) typedBody = multi(sub(r));
    else return false;
    return true;
  });
  // 両方あるときは、新しい形式（typed）を優先する決まり
  const range = typed ?? fromInts(old);
  return range && symbol ? { range, symbol, isDef: (roles & DEFINITION) !== 0, body: typedBody ?? fromInts(oldBody) } : null;
}

function ints(r: Reader, wire: number, out: number[]) {
  if (wire !== 2) return void out.push(r.int32());
  const end = r.uint32() + r.pos;
  while (r.pos < end) out.push(r.int32());
}

function fromInts(a: number[]): Range | null {
  if (a.length === 3) return { line: a[0]!, col: a[1]!, endLine: a[0]!, endCol: a[2]! };
  if (a.length === 4) return { line: a[0]!, col: a[1]!, endLine: a[2]!, endCol: a[3]! };
  return null;
}

function fields(r: Reader): number[] {
  const v = [0, 0, 0, 0, 0];
  each(r, (n) => {
    if (n < 1 || n > 4) return false;
    v[n] = r.int32();
    return true;
  });
  return v;
}
const single = (r: Reader): Range => {
  const [, line, col, endCol] = fields(r) as [number, number, number, number, number];
  return { line, col, endLine: line, endCol };
};
const multi = (r: Reader): Range => {
  const [, line, col, endLine, endCol] = fields(r) as [number, number, number, number, number];
  return { line, col, endLine, endCol };
};

function symbol(r: Reader): SymbolInfo {
  const s: SymbolInfo = { symbol: '', kind: 0, name: '', signature: '', doc: '' };
  const doc: string[] = [];
  each(r, (n) => {
    if (n === 1) s.symbol = r.string();
    else if (n === 3) doc.push(r.string());
    else if (n === 5) s.kind = r.int32();
    else if (n === 6) s.name = r.string();
    else if (n === 7) {
      const d = sub(r);
      each(d, (m) => {
        if (m !== 5) return false;
        s.signature = d.string();
        return true;
      });
    } else return false;
    return true;
  });
  s.doc = doc.join('\n\n');
  return s;
}

const KINDS: Record<number, string> = {
  3: 'associated type', 8: 'const', 11: 'enum', 12: 'variant', 15: 'field', 17: 'fn', 25: 'macro', 26: 'method',
  29: 'mod', 37: 'param', 44: 'self', 49: 'struct', 53: 'trait', 55: 'type', 58: 'type param', 59: 'union', 61: 'variable',
  70: 'trait method', 79: 'static field', 80: 'fn', 82: 'static', 4: 'attribute', 21: 'interface', 7: 'class', 54: 'type',
};
export const kindName = (k: number) => KINDS[k] ?? '';

export type ParsedSymbol = { local: boolean; package: string; version: string; name: string };

/** `rust-analyzer cargo smoltcp 0.14.0 lib/wire/Repr#emit().` を読む。空白は2つ重ねて書かれる */
export function parseSymbol(s: string): ParsedSymbol {
  if (s.startsWith('local ')) return { local: true, package: '', version: '', name: '' };
  const parts: string[] = [];
  let i = 0;
  while (parts.length < 4 && i < s.length) {
    let cur = '';
    for (; i < s.length; i++) {
      if (s[i] !== ' ') cur += s[i];
      else if (s[i + 1] === ' ') { cur += ' '; i++; }
      else break;
    }
    i++;
    parts.push(cur);
  }
  const desc = s.slice(i);
  const m = [...desc.matchAll(/`((?:[^`]|``)+)`|([\w+$-]+)/g)].at(-1);
  return { local: false, package: parts[2] ?? '', version: parts[3] ?? '', name: m?.[1]?.replaceAll('``', '`') ?? m?.[2] ?? '' };
}
