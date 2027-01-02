import type { RepoRes } from '../src/types.ts';
import { esc } from './code.ts';

const STEP = { cloning: '取得しています', fetching: '依存を取得しています', indexing: '索引を作っています', ready: '', fallback: 'ジャンプは推定になります', failed: '取り込めませんでした' };

export const moving = (r: RepoRes) => r.job === 'run' || r.job === 'wait';
const readable = (r: RepoRes) => !!r.sha && r.status !== 'failed';
const fileName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/** 前回の続きと、リポジトリの一覧 */
export function homeHTML(repos: RepoRes[]): string {
  const last = repos.filter((r) => r.resume && readable(r)).sort((a, b) => (a.resume!.at < b.resume!.at ? 1 : -1))[0];
  let h = '';
  if (last) h += `<button class="resume" data-act="goto" data-slug="${esc(last.slug)}" data-path="${esc(last.resume!.path)}" data-line="${last.resume!.line}"><span class="rlab">前回の続き</span><span class="rname">${esc(last.resume!.label || fileName(last.resume!.path))}</span><span class="rat">${esc(last.slug)}　${esc(fileName(last.resume!.path))}：${last.resume!.line}</span></button>`;
  if (repos.length) h += `<h2 class="group">リポジトリ</h2>${repos.map((r) => repoHTML(r, r === last)).join('')}`;
  return h;
}

function repoHTML(r: RepoRes, isLast: boolean): string {
  const state = r.job === 'wait' ? '順番を待っています' : r.job === 'stopped' ? '途中で止まりました' : STEP[r.status];
  const why = !r.job && r.status !== 'ready' ? r.error ?? '' : '';
  const b = (act: string, label: string, more = '') => `<button class="btn small" data-act="${act}" data-slug="${esc(r.slug)}"${more}>${label}</button>`;
  const btns = [
    r.resume && !isLast && readable(r) ? `<button class="btn small" data-act="goto" data-slug="${esc(r.slug)}" data-path="${esc(r.resume.path)}" data-line="${r.resume.line}">続きから</button>` : '',
    r.open ? b('logOpen', `未判定 ${r.open}`, ' data-f="open"') : '',
    r.questions ? b('logOpen', `疑問 ${r.questions}`, ' data-f="question"') : '',
    r.retry ? b('again', 'もう一度取り込む') : '',
  ].join('');
  return `<article class="repo"><button class="rbtn" data-act="dir" data-slug="${esc(r.slug)}" data-dir=""${readable(r) ? '' : ' disabled'}><span class="name">${esc(r.slug)}</span><span class="note">${esc(r.sha.slice(0, 7))}</span></button>${state ? `<p class="state${moving(r) ? ' run' : ''}">${state}${why ? `：${esc(why)}` : ''}</p>` : ''}${btns ? `<div class="btns">${btns}</div>` : ''}</article>`;
}

export const addHTML = (url: string) => `<form class="add" action="#"><label for="url">リポジトリを取り込む</label><div class="addrow"><input id="url" type="text" inputmode="url" enterkeyhint="go" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" maxlength="500" placeholder="GitHub の URL か owner/repo" value="${esc(url)}"><button type="button" class="btn main" data-act="add">取り込む</button></div><p class="hint">公開リポジトリだけです。正確なジャンプは Rust だけで、ほかの言語は推定になります。</p></form>`;
