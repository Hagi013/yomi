import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ingest } from '../src/ingest.ts';
import { createServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import type { CodeRes, DefRes, FileRes } from '../src/types.ts';
import { gitRepo, tmp } from './fixture.ts';

/* Rust 以外は索引がないので、文字の一致だけで読む */
const files: Record<string, string> = {
  'a.go': `package a

// Route は道。func Fake() ではない
type Route struct {
	name string
	size int
}

func (r *Route) Name(
	prefix string,
) string {
	s := "func Hidden() {"
	if prefix != "" {
		s = prefix
	}
	return s + r.name
}

func Other(s int) int {
	return s + Limit
}
const Limit = 3

var (
	ErrBig = New(1)
	other int
)

func Use() {
	check(ErrBig, Red)
}
`,
  'e.ts': 'enum Color {\n  Red,\n  Blue = 2,\n}\nconst c = Color.Blue;\n',
  'b_test.go': 'package a\n\nfunc Limit() {}\n',
  'c.py': `class Box:
    def __init__(
        self,
        width: int,
    ):
        # この function は width を使う
        self.width = width

    def area(self, k):
        if k:
            n = 1
        return n * self.width

def area(width): return width
`,
  'd.ts': `export class Cart {
  private items = [];
  add(item: string, n: number) {
    this.items.push(item);
    return this.items.map((x) => x + n);
  }
}
const make = (size: number) => new Cart(size);
`,
};
const store = new Store(tmp()), server = createServer(store, tmp());
let base = '';
const api = async <T>(p: string, q: Record<string, unknown>) => (await (await fetch(`${base}/api/repos/1/${p}?${new URLSearchParams(q as Record<string, string>)}`)).json()) as T;
/** その行の、n 番目の名前をタップした結果 */
const def = async (path: string, line: number, name: string, nth = 0) => {
  const l = files[path]!.split('\n')[line - 1]!, at = [...l.matchAll(new RegExp(`\\b${name}\\b`, 'g'))][nth]!.index;
  const d = await api<DefRes>('def', { path, line, col: at });
  return [d.kind, ...d.items.flatMap((i) => i.defs.map((p) => `${p.path}:${p.line}`))].join(' ');
};
beforeAll(async () => {
  const r = await ingest(store, 'demo/go', { url: gitRepo(files) });
  // Cargo.toml がなければ、コンテナを動かさずに読める状態にする
  expect(r.row).toMatchObject({ status: 'fallback', error: expect.stringContaining('Cargo.toml') });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => void server.close());

describe('索引のない言語', () => {
  it('型、定数、フィールドの定義を見つける。テストより本体を先にする', async () => {
    expect(await def('a.go', 9, 'Route')).toBe('guess a.go:4');
    expect(await def('a.go', 16, 'name')).toBe('guess a.go:5');
    expect(await def('a.go', 20, 'Limit')).toBe('guess a.go:22 b_test.go:3');
    expect(await def('d.ts', 8, 'Cart')).toBe('guess d.ts:1');
    expect(await def('a.go', 30, 'ErrBig')).toBe('guess a.go:25');
    expect(await def('e.ts', 5, 'Blue')).toBe('guess e.ts:3');
  });
  it('変数と引数は、いる関数の中だけで探す。何行にも分かれた引数も分かる', async () => {
    expect(await def('a.go', 16, 's')).toBe('guess a.go:12');
    expect(await def('a.go', 20, 's')).toBe('guess a.go:19');
    expect(await def('a.go', 13, 'prefix')).toBe('guess a.go:10');
    expect(await def('a.go', 16, 'r')).toBe('guess a.go:9');
    expect(await def('c.py', 7, 'width', 1)).toBe('guess c.py:4');
    expect(await def('c.py', 12, 'n')).toBe('guess c.py:11');
    expect(await def('c.py', 12, 'width')).toBe('guess c.py:7');
    expect(await def('d.ts', 4, 'item')).toBe('guess d.ts:3');
    expect(await def('d.ts', 5, 'n')).toBe('guess d.ts:3');
    expect(await def('d.ts', 5, 'x', 1)).toBe('guess d.ts:5');
    expect(await def('d.ts', 8, 'size', 1)).toBe('guess d.ts:8');
  });
  it('定義そのものを押したら、ここだと答える。コメントや文字列の中は、定義とみなさない', async () => {
    const d = await api<DefRes>('def', { path: 'a.go', line: 9, col: 16 });
    expect(d).toMatchObject({ kind: 'guess', items: [{ name: 'Name', here: true, defs: [{ body: [9, 17] }] }] });
    expect((await api<FileRes>('file', { path: 'a.go' })).scopes).toEqual([{ label: 'Route', line: 4, from: 4, to: 7 }, { label: 'Name', line: 9, from: 9, to: 17 }, { label: 'Other', line: 19, from: 19, to: 21 }, { label: 'Use', line: 29, from: 29, to: 31 }]);
    expect((await api<FileRes>('file', { path: 'c.py' })).scopes.map((s) => `${s.label} ${s.from}-${s.to}`)).toEqual(['Box 1-12', '__init__ 2-7', 'area 9-12']);
  });
  it('色分けは、言語ごとの予約語とコメントに合わせる', async () => {
    const cut = async (path: string, n: number) => { const l = (await api<CodeRes>('code', { path, from: n, to: n })).lines[0]!; return l.marks.map(([a, z, c, t]) => `${c}${t ?? ''}:${l.text.slice(a, z)}`); };
    expect(await cut('a.go', 3)).toEqual(['c:// Route は道。func Fake() ではない']);
    expect(await cut('a.go', 12)).toEqual(['g:s', 's:"func Hidden() {"']);
    expect(await cut('c.py', 6)).toEqual(['c:# この function は width を使う']);
    expect(await cut('c.py', 9)).toEqual(['k:def', 'gf:area', 'ku:self', 'g:k']);
    expect(await cut('a.go', 16)).toEqual(['k:return', 'g:s', 'g:r', 'gp:name']);
    expect(await cut('a.go', 9)).toEqual(['k:func', 'g:r', 'gt:Route', 'gf:Name']);
    expect(await cut('d.ts', 8)).toEqual(['k:const', 'g:make', 'g:size', 'xt:number', 'k:new', 'gt:Cart', 'g:size']);
    expect(await cut('a.go', 22)).toEqual(['k:const', 'gt:Limit', 'xv:3']);
  });
});
