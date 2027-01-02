/** サーバーと画面で共有する型 */

export type RepoRes = {
  id: number; slug: string; sha: string; status: 'cloning' | 'fetching' | 'indexing' | 'ready' | 'fallback' | 'failed'; error: string | null;
  /** 取り込みの様子。wait:順番待ち run:動いている stopped:途中で止まったまま */
  job: 'wait' | 'run' | 'stopped' | null;
  /** やり直す意味があるか */
  retry: boolean;
  /** 最後に読んでいた所 */
  resume: { path: string; line: number; label: string; at: string } | null;
  /** 判定していない予想と、解決していない疑問の数 */
  open: number; questions: number;
};
export type TreeRes = { files: string[] };

/** t:型 f:関数 m:マクロ v:定数・値 p:フィールド q:モジュール l:ライフタイム a:属性 o:説明のコメント k:予約語 u:self */
export type Tok = 't' | 'f' | 'm' | 'v' | 'p' | 'q' | 'l' | 'a' | 'o' | 'k' | 'u';
/**
 * 行の中の範囲 [先頭, 末尾の次, 種類, 色分け]。
 * c:コメント s:文字列 k:予約語 x:そのほか n:タップできる名前 d:定義の名前 g:索引にないがタップできる名前（推定で探す）
 */
export type Mark = [from: number, to: number, cls: 'c' | 's' | 'k' | 'x' | 'n' | 'd' | 'g', tok?: Tok];
export type Line = { text: string; marks: Mark[] };
export type CodeRes = { from: number; total: number; lines: Line[] };

/** 名前の付いた範囲（関数や構造体）。いる場所の表示に使う */
export type Scope = { label: string; line: number; from: number; to: number };
export type FileRes = { path: string; indexed: boolean; widths: [indent: number, width: number][]; scopes: Scope[] };

export type Place = {
  path: string; line: number; col: number; text: string; scope: string;
  /** 定義のときだけ：説明のコメントから終わりまでの範囲 */
  body?: [from: number, to: number];
};
export type DefItem = {
  symbol: string; name: string; kind: string; owner: string; signature: Line[]; doc: string;
  /** 使用箇所の行数 */
  refs: number;
  /** タップしたところが定義そのもの */
  here: boolean;
  defs: Place[];
  external: { crate: string; url: string } | null;
};
/** guess は、文字の一致で見つけたもの。違うかもしれないので、画面でもそう伝える */
export type DefRes = { kind: 'exact' | 'external' | 'guess' | 'none'; reason?: 'no_index' | 'file_not_indexed' | 'not_in_index' | 'no_definition'; items: DefItem[] };
export type RefsRes = { places: Place[]; next: number | null };

export type SearchType = 'symbol' | 'file' | 'text';
export type Hit = { path: string; line: number; text: string; /** 持ち主と名前、または種類 */ label: string };
export type SearchRes = { type: SearchType; hits: Hit[]; more: boolean; /** 索引がなく、行の形だけで探した */ guess: boolean };

/** コードの1か所。text は、その行の本文 */
export type Anchor = { repo: number; path: string; line: number; text: string };
/** what:何をする？ why:なぜここで？ break:ないと何が壊れる？ */
export type PredictionKind = 'what' | 'why' | 'break';
export type Confidence = 'high' | 'mid' | 'low';
/** dropped は取り下げ */
export type Verdict = 'hit' | 'partial' | 'miss' | 'dropped';
export type Prediction = {
  id: number; at: Anchor;
  /** 予想の対象にした名前 */
  name: string;
  kind: PredictionKind; body: string; confidence: Confidence;
  /** 後回しにした */
  parked: boolean;
  verdict: Verdict | null;
  /** 判定の根拠にした行 */
  evidence: Anchor | null;
  /** 何を勘違いしていたか */
  lesson: string;
  created: string; judged: string | null;
};
export type NoteKind = 'got' | 'question' | 'improve';
export type Note = { id: number; at: Anchor; kind: NoteKind; body: string; resolved: boolean; created: string };
export type LogRes = { predictions: Prediction[]; notes: Note[] };
export type ActiveRes = { active: Prediction | null };
