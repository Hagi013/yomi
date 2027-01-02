import type { CodeRes, FileRes, Line, Mark } from '../src/types.ts';

const CHUNK = 200;
/** 画面の外でも、この距離までは先に読み込んでおく */
const AHEAD = 1800;
/** これより離れたら、中身を捨てて高さだけ残す */
const FAR = 9000;

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** いちばん上に見えている行と、その行の上端の位置。戻ったときに同じ見え方にする */
export type Spot = { line: number; top: number };

type Part = { el: HTMLElement; from: number; to: number; state: 'empty' | 'loading' | 'ready' };

/**
 * 長いファイルを、近づいた所から少しずつ描く。
 * 上のほうの高さが変わっても、いま見えている行は動かさない。
 */
export class CodeView {
  readonly el = document.createElement('div');
  /** 行を描いたあとに呼ぶ（印を付けるため） */
  onFill: (part: HTMLElement) => void = () => {};
  private readonly parts: Part[] = [];
  private readonly cells = { cols: 40, rowH: 20, step: 1 };
  private dead = false;
  private queued = false;
  private hit = 0;
  /** これから出す行のまとまり。着く前は遠くに見えるので、捨てないように印を付ける */
  private goal: Part[] = [];
  private widthPx = 0;

  constructor(
    readonly file: FileRes,
    private readonly load: (from: number, to: number) => Promise<CodeRes>,
    /** 画面の上に重なる帯の高さ */
    private readonly barH: () => number,
    private readonly onMove: (line: number) => void,
    private readonly onError: (e: unknown) => void,
    /** 行の下に開いたセクション。行を捨てて描き直しても、同じものを戻す */
    private readonly inserts: Map<number, HTMLElement[]>,
  ) {
    this.el.className = 'code';
    for (let a = 1; a <= file.widths.length; a += CHUNK) {
      const el = document.createElement('div');
      this.parts.push({ el, from: a, to: Math.min(a + CHUNK - 1, file.widths.length), state: 'empty' });
      this.el.append(el);
    }
  }

  get lines() {
    return this.file.widths.length;
  }

  /** 画面に置いてから呼ぶ */
  start() {
    this.measure();
    addEventListener('scroll', this.tick, { passive: true });
    addEventListener('resize', this.resize);
  }

  stop() {
    this.dead = true;
    removeEventListener('scroll', this.tick);
    removeEventListener('resize', this.resize);
  }

  /** 指定した行を、指定した位置に出す */
  async show(at: Spot): Promise<void> {
    const line = Math.min(Math.max(at.line, 1), this.lines), i = Math.floor((line - 1) / CHUNK);
    const goal = (this.goal = this.parts.slice(i, i + 2));
    await Promise.all(goal.map((p) => this.fill(p)));
    // 待っている間に、別の行へ向かっていたら何もしない
    if (this.dead || this.goal !== goal) return;
    const row = this.row(line);
    // セクションの途中を見ていたのに、読み込み直してセクションが消えていたら、行そのものを出す
    const y = at.top < 0 && !this.inserts.has(line) ? this.barH() : at.top;
    if (row) scrollTo(0, scrollY + row.getBoundingClientRect().top - y);
    this.goal = [];
    this.tick();
  }

  spot(): Spot {
    const at = this.topRow(), row = at?.dataset.l ? at : at && this.row(this.lineOf(at));
    return row ? { line: this.lineOf(row), top: row.getBoundingClientRect().top } : { line: 1, top: this.barH() };
  }

  insert(line: number, el: HTMLElement) {
    const list = this.inserts.get(line) ?? [];
    this.inserts.set(line, list);
    (list.at(-1) ?? this.row(line))?.after(el);
    list.push(el);
  }

  remove(line: number, el: HTMLElement) {
    const list = (this.inserts.get(line) ?? []).filter((x) => x !== el);
    if (list.length) this.inserts.set(line, list);
    else this.inserts.delete(line);
    el.remove();
  }

  mark(line: number) {
    this.hit = line;
    this.el.querySelectorAll('.hit[data-l]').forEach((n) => n.classList.remove('hit'));
    this.row(line)?.classList.add('hit');
  }

  /** 並びの中の要素が、どの行か（セクションなら、開いた元の行） */
  private lineOf(el: Element): number {
    let e: Element | null = el;
    while (e && !(e as HTMLElement).dataset.l) e = e.previousElementSibling;
    return Number((e as HTMLElement | null)?.dataset.l ?? 1);
  }

  row(line: number): HTMLElement | null {
    return this.el.querySelector<HTMLElement>(`[data-l="${line}"]`);
  }

  private measure() {
    const probe = document.createElement('div');
    probe.className = 'ln';
    probe.innerHTML = `<span>${'0'.repeat(20)}</span>`;
    this.el.append(probe);
    const s = getComputedStyle(probe), pad = parseFloat(s.paddingLeft) + parseFloat(s.paddingRight);
    this.cells.rowH = probe.getBoundingClientRect().height || 20;
    this.cells.cols = Math.max(10, Math.floor((this.el.clientWidth - pad) / ((probe.firstElementChild!.getBoundingClientRect().width || 160) / 20)));
    this.cells.step = Number(s.getPropertyValue('--step')) || 1;
    this.widthPx = this.el.clientWidth;
    probe.remove();
    for (const p of this.parts) if (p.state !== 'ready') p.el.style.height = `${this.guess(p)}px`;
  }

  /** 折り返しを見込んだ高さ。実際に描くと少しずれるので、そのぶんは keep で直す */
  private guess(p: Part) {
    let rows = 0;
    for (let n = p.from; n <= p.to; n++) {
      const [ind, w] = this.file.widths[n - 1]!, room = Math.max(8, this.cells.cols - ind * this.cells.step), text = w - ind;
      // 単語の切れ目で折るので、1行に入る量は少し減る
      rows += text <= room ? 1 : 1 + Math.ceil((text - room + 3) / Math.max(6, room - HANG - 3));
    }
    return rows * this.cells.rowH;
  }

  /** 上から down ピクセルの所にある行 */
  private topRow(down = 0): HTMLElement | null {
    const top = this.barH() + 1 + down;
    for (const p of this.parts) {
      if (p.state !== 'ready') continue;
      const b = p.el.getBoundingClientRect();
      if (b.bottom <= top) continue;
      if (b.top > innerHeight) return null;
      let a = 0, z = p.el.children.length - 1;
      while (a < z) {
        const m = (a + z) >> 1;
        if (p.el.children[m]!.getBoundingClientRect().bottom > top) z = m;
        else a = m + 1;
      }
      return p.el.children[a] as HTMLElement;
    }
    return null;
  }

  /** 見ている行を動かさずに、中身を変える */
  steady(change: () => void) {
    const row = this.topRow(), before = row?.getBoundingClientRect().top;
    change();
    if (!row || !row.isConnected) return;
    const d = row.getBoundingClientRect().top - before!;
    if (Math.abs(d) >= 1) scrollBy(0, d);
  }

  private async fill(p: Part): Promise<void> {
    if (p.state !== 'empty') return p.state === 'loading' ? this.wait(p) : undefined;
    p.state = 'loading';
    let c: CodeRes;
    try {
      c = await this.load(p.from, p.to);
    } catch (e) {
      p.state = 'empty';
      if (!this.dead) this.onError(e);
      throw e;
    }
    if (this.dead) return;
    this.steady(() => {
      p.el.innerHTML = c.lines.map((l, i) => lineHTML(l.text, l.marks, c.from + i)).join('');
      p.el.style.height = '';
      this.onFill(p.el);
      p.state = 'ready';
      for (const [n, els] of this.inserts) if (n >= p.from && n <= p.to) this.row(n)?.after(...els);
    });
    if (this.hit >= p.from && this.hit <= p.to) this.row(this.hit)?.classList.add('hit');
  }

  private async wait(p: Part) {
    while (p.state === 'loading' && !this.dead) await new Promise((r) => setTimeout(r, 15));
  }

  private tick = () => {
    if (this.queued || this.dead) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      if (this.dead) return;
      for (const p of this.parts) {
        const b = p.el.getBoundingClientRect();
        if (b.bottom > -AHEAD && b.top < innerHeight + AHEAD) {
          if (p.state === 'empty') void this.fill(p).then(this.tick, () => {});
        } else if (p.state === 'ready' && !this.goal.includes(p) && (b.bottom < -FAR || b.top > innerHeight + FAR)) {
          p.el.style.height = `${b.height}px`;
          p.el.textContent = '';
          p.state = 'empty';
        }
      }
      this.moved();
    });
  };

  /** 読んでいるのは画面の上端より少し下なので、上から4分の1の行を「いまいる所」とする */
  private moved() {
    // Safari は位置を整数に丸めるので、行の境目ではなく、少し中を見る
    const row = this.topRow(Math.min(scrollY, (innerHeight - this.barH()) * 0.25 + 6)) ?? this.topRow();
    if (row) this.onMove(this.lineOf(row));
  }

  private resize = () => {
    // iPhone はスクロールでも高さが変わるので、幅が変わったときだけ測り直す
    if (this.el.clientWidth === this.widthPx) return;
    this.measure();
    this.tick();
  };
}

/** 折り返した続きを、何文字右にずらすか（style.css と合わせる） */
const HANG = 2;

/** 名前の途中ではなく、区切りで折れるようにする */
const breaks = (s: string) =>
  s.split(/(->|=>|::|[([{](?![)\]}])|\.(?=[A-Za-z_]))/).map((t, i) => (i % 2 === 0 ? esc(t) : t === '.' ? '<wbr>.' : t[1] === '>' ? `<u>${esc(t)}</u>` : `${t}<wbr>`)).join('');

const paintOf = (cls: string, tok?: string) => (tok ? `${cls} t-${tok}` : cls);
/** 署名など、タップしない短いコード */
export const paintHTML = (lines: Line[]): string =>
  lines.map((l) => {
    let h = '', at = 0;
    for (const [a, z, cls, tok] of l.marks) {
      h += `${esc(l.text.slice(at, a))}<i class="${paintOf(cls, tok)}">${esc(l.text.slice(a, z))}</i>`;
      at = z;
    }
    return h + esc(l.text.slice(at));
  }).join('\n');

/** key は行番号を入れる属性。セクションの中の行は s にして、本文の行と区別する */
export function lineHTML(text: string, marks: Mark[], n: number, key: 'l' | 's' = 'l'): string {
  // 字下げは空白ではなく余白で出す。空白のままだと、長い行が字下げの直後で折れてしまう
  const lead = /^\s*/.exec(text)![0];
  let h = '', at = lead.length;
  for (const [a0, z, cls, tok] of marks) {
    // 何行にもわたるコメントなどは行の頭から始まるので、字下げのぶんを除く
    const a = Math.max(a0, at);
    if (a >= z) continue;
    const name = cls === 'n' || cls === 'd' || cls === 'g', t = text.slice(a, z);
    h += breaks(text.slice(at, a)) + (name ? `<b class="${paintOf(cls, tok)}" data-c="${a}">${esc(t)}</b>` : `<i class="${paintOf(cls, tok)}">${breaks(t)}</i>`);
    at = z;
  }
  return `<div class="ln" data-${key}="${n}" style="--i:${lead.replace(/\t/g, '    ').length}">${h + breaks(text.slice(at)) || ' '}</div>`;
}
