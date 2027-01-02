import type { CodeRes, Place } from '../src/types.ts';
import { esc, lineHTML } from './code.ts';

const STEP = 20;
/** 一度に取れる行数の上限（サーバーと合わせる） */
const MAX = 400;

export type Target = Place & { title: string };
type Load = (path: string, from: number, to: number) => Promise<CodeRes>;

/** はじめに見せる範囲。関数なら頭から、それ以外は前後を少し */
export function firstRange(p: Place): [number, number] {
  if (!p.body || p.body[1] - p.body[0] < 2) return [Math.max(1, p.line - 4), p.line + 4];
  const from = Math.max(p.body[0], p.line - 8);
  return [from, Math.min(p.body[1], Math.max(p.line + 24, from + 24))];
}

const all = new WeakMap<Element, Section>();
/** その要素を含む、いちばん内側のセクション */
export const sectionOf = (el: Element): Section | null => {
  const s = el.closest('.sec');
  return s ? all.get(s) ?? null : null;
};

/**
 * 押した行の下に開く、別の場所のコード。PR の画面のように、周辺だけを出して上下に広げられる。
 * 中の行の下に、さらに別のセクションを開ける。
 */
export class Section {
  readonly el = document.createElement('section');
  private readonly body: HTMLElement;
  readonly lines: HTMLElement;
  private from = 0;
  private to = 0;
  private total = Infinity;
  private busy = false;

  constructor(readonly at: Target, private readonly load: Load, private readonly onError: (e: unknown) => void, private readonly onFill: (s: Section) => void) {
    this.el.className = 'sec';
    this.el.innerHTML = `<div class="sechead"><button class="sectog" data-act="secToggle" aria-expanded="true"><span class="tri" aria-hidden="true"></span><span class="sect"><span class="secname">${esc(at.title)}</span><span class="secat">${esc(at.path)}：${at.line}</span></span></button><button class="btn ghost" data-act="secFile">飛ぶ</button><button class="btn ghost x" data-act="secClose" aria-label="このセクションを消す">×</button></div><div class="secbody"><div class="up"></div><div class="seclines"></div><div class="down"></div></div>`;
    this.body = this.el.querySelector('.secbody')!;
    this.lines = this.el.querySelector('.seclines')!;
    all.set(this.el, this);
  }

  get open() {
    return !this.body.hidden;
  }
  set open(v: boolean) {
    this.body.hidden = !v;
    this.el.classList.toggle('shut', !v);
    this.el.querySelector('.sectog')!.setAttribute('aria-expanded', String(v));
  }

  same(p: Place) {
    return p.path === this.at.path && p.line === this.at.line;
  }

  async start() {
    const [a, z] = firstRange(this.at);
    await this.add(a, z, false);
    this.lines.querySelector(`[data-s="${this.at.line}"]`)?.classList.add('hit');
  }

  /** 上か下に広げる。end なら、その関数の終わりまで */
  more(dir: 'up' | 'down' | 'end') {
    if (dir === 'up') return this.add(Math.max(1, this.from - STEP), this.from - 1, true);
    return this.add(this.to + 1, dir === 'end' ? Math.min(this.at.body![1], this.to + MAX) : this.to + STEP, false);
  }

  private async add(a: number, z: number, above: boolean) {
    if (this.busy) return;
    this.busy = true;
    try {
      const c = await this.load(this.at.path, a, z);
      const html = c.lines.map((l, i) => lineHTML(l.text, l.marks, c.from + i, 's')).join('');
      this.lines.insertAdjacentHTML(above ? 'afterbegin' : 'beforeend', html);
      this.total = c.total;
      if (!this.from || above) this.from = c.from;
      if (!above) this.to = c.from + c.lines.length - 1;
      this.edges();
      this.onFill(this);
    } catch (e) {
      this.onError(e);
    } finally {
      this.busy = false;
    }
  }

  private edges() {
    const rest = this.at.body && this.at.body[1] > this.to + 1 ? this.at.body[1] - this.to : 0;
    const b = (dir: string, label: string) => `<button data-act="secMore" data-dir="${dir}">${label}</button>`;
    this.el.querySelector('.up')!.innerHTML = this.from > 1 ? b('up', `↑ 前の${Math.min(STEP, this.from - 1)}行`) : '';
    this.el.querySelector('.down')!.innerHTML = this.to < this.total ? b('down', `↓ 次の${Math.min(STEP, this.total - this.to)}行`) + (rest > STEP ? b('end', rest > MAX ? `↓ ${MAX}行まとめて` : `↓ 終わりまで（${rest}行）`) : '') : '';
  }
}
