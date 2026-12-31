import protobuf from 'protobufjs/minimal.js';

type W = protobuf.Writer;
const msg = (w: W, field: number, f: (w: W) => void) => {
  w.uint32((field << 3) | 2).fork();
  f(w);
  w.ldelim();
};
const packed = (w: W, field: number, v: number[]) => msg(w, field, (x) => v.forEach((n) => x.int32(n)));

export type Occ = { range?: number[]; typed?: number[]; symbol: string; def?: boolean; body?: number[] };
export type Doc = { path: string; encoding?: number; occ: Occ[]; symbols?: { symbol: string; name?: string; kind?: number; signature?: string; doc?: string }[] };

/** 試験用に、SCIP の索引を組み立てる */
export function scip(docs: Doc[]): Uint8Array {
  const w = protobuf.Writer.create();
  msg(w, 1, (m) => m.uint32((3 << 3) | 2).string('file:///work/src'));
  for (const d of docs)
    msg(w, 2, (x) => {
      x.uint32((4 << 3) | 2).string('rust');
      x.uint32((1 << 3) | 2).string(d.path);
      for (const o of d.occ)
        msg(x, 2, (y) => {
          if (o.range) packed(y, 1, o.range);
          y.uint32((2 << 3) | 2).string(o.symbol);
          if (o.def) y.uint32(3 << 3).int32(1);
          if (o.body) packed(y, 7, o.body);
          if (o.typed) msg(y, 8, (z) => o.typed!.forEach((n, i) => z.uint32((i + 1) << 3).int32(n)));
        });
      for (const s of d.symbols ?? [])
        msg(x, 3, (y) => {
          y.uint32((1 << 3) | 2).string(s.symbol);
          if (s.doc) y.uint32((3 << 3) | 2).string(s.doc);
          if (s.kind) y.uint32(5 << 3).int32(s.kind);
          if (s.name) y.uint32((6 << 3) | 2).string(s.name);
          if (s.signature) msg(y, 7, (z) => z.uint32((5 << 3) | 2).string(s.signature!));
        });
      if (d.encoding) x.uint32(6 << 3).int32(d.encoding);
    });
  return w.finish();
}
