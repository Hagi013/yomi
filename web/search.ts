import type { SearchRes, SearchType } from '../src/types.ts';
import { esc } from './code.ts';

export const SEARCH: Record<SearchType, string> = { symbol: '名前', file: 'ファイル', text: '中身' };
export const SEARCH_HINT: Record<SearchType, string> = { symbol: '例：process、Socket::process', file: '例：tcp.rs、socket tcp', text: 'コードやコメントの中の文字' };

/** 探した言葉を目立たせる */
function mark(s: string, words: string[]): string {
  const re = words.map((w) => w.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')).filter(Boolean).join('|');
  if (!re) return esc(s);
  return s.split(new RegExp(`(${re})`, 'giu')).map((t, i) => (i % 2 ? `<mark>${esc(t)}</mark>` : esc(t))).join('');
}

const NONE: Record<SearchType, string> = { symbol: 'その名前の定義はありません。「中身」なら、使っている所やコメントからも探せます。', file: 'その名前のファイルはありません。', text: 'どこにもありません。' };

export function hitsHTML(r: SearchRes, slug: string, q: string): string {
  if (!r.hits.length) return `<p class="msg">${NONE[r.type]}</p>`;
  const words = r.type === 'text' ? [q.trim()] : r.type === 'file' ? q.trim().split(/\s+/) : [q.split(/::|\.|#/).filter(Boolean).at(-1)?.trim() ?? q];
  const open = (path: string, line: number) => `class="hitrow" data-act="${line ? 'goto' : 'file'}" data-slug="${esc(slug)}" data-path="${esc(path)}" data-line="${line}"`;
  let h = r.guess ? '<p class="guess"><b>推定</b>索引がないので、定義らしい行を探しました。</p>' : '';
  if (r.type === 'text') {
    const files = new Map<string, typeof r.hits>();
    for (const x of r.hits) files.set(x.path, [...(files.get(x.path) ?? []), x]);
    for (const [path, xs] of files)
      h += `<h2 class="hfile">${esc(path)}</h2>${xs.map((x) => `<button ${open(path, x.line)}><span class="num">${x.line}</span><code>${mark(x.text, words)}</code></button>`).join('')}`;
  } else if (r.type === 'file') {
    h += r.hits.map((x) => `<button ${open(x.path, 0)}><code>${mark(x.path, words)}</code></button>`).join('');
  } else h += r.hits.map((x) => `<button ${open(x.path, x.line)}><span class="hsym"><code class="hname">${mark(x.label, words)}</code><code class="hsig">${esc(x.text)}</code><span class="hat">${esc(x.path)}：${x.line}</span></span></button>`).join('');
  return `${h}${r.more ? '<p class="msg">多いので、はじめの分だけ出しています。言葉を足すと絞れます。</p>' : ''}`;
}
