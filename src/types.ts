/** サーバーと画面で共有する型 */

export type RepoRes = { id: number; slug: string; sha: string; status: 'cloning' | 'fetching' | 'indexing' | 'ready' | 'fallback' | 'failed'; error: string | null };
export type TreeRes = { files: string[] };

/** 行の中の範囲 [先頭, 末尾の次, 種類]。c:コメント s:文字列 k:予約語 n:タップできる名前 d:定義の名前 */
export type Mark = [number, number, 'c' | 's' | 'k' | 'n' | 'd'];
export type CodeRes = { from: number; total: number; lines: { text: string; marks: Mark[] }[] };

/** 名前の付いた範囲（関数や構造体）。いる場所の表示に使う */
export type Scope = { label: string; line: number; from: number; to: number };
export type FileRes = { path: string; indexed: boolean; widths: [indent: number, width: number][]; scopes: Scope[] };

export type Place = {
  path: string; line: number; col: number; text: string; scope: string;
  /** 定義のときだけ：説明のコメントから終わりまでの範囲 */
  body?: [from: number, to: number];
};
export type DefItem = {
  symbol: string; name: string; kind: string; owner: string; signature: string; doc: string;
  /** 使用箇所の行数 */
  refs: number;
  /** タップしたところが定義そのもの */
  here: boolean;
  defs: Place[];
  external: { crate: string; url: string } | null;
};
export type DefRes = { kind: 'exact' | 'external' | 'none'; reason?: 'no_index' | 'file_not_indexed' | 'not_in_index' | 'no_definition'; items: DefItem[] };
export type RefsRes = { places: Place[]; next: number | null };
