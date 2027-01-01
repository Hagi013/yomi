import type { ActiveRes, Anchor, Confidence, LogRes, Note, NoteKind, Prediction, PredictionKind, Verdict } from '../src/types.ts';
import { get, send } from './api.ts';
import { esc } from './code.ts';

export const KIND: Record<PredictionKind, string> = { what: '何をする？', why: 'なぜここで？', break: 'ないと何が壊れる？' };
export const HINT: Record<PredictionKind, string> = { what: 'たぶん、〜している', why: 'ここで使うのは、〜だから', break: 'ないと、〜のときに〜が起きる' };
export const CONF: Record<Confidence, string> = { high: '高', mid: '中', low: '低' };
export const VERDICT: Record<Verdict, string> = { hit: '当たり', partial: '一部', miss: '外れ', dropped: '取り下げ' };
export const NOTE: Record<NoteKind, string> = { got: 'わかった', question: '疑問', improve: '改善案' };

export const FILTERS = { all: 'すべて', open: '未判定', miss: '外れ', question: '疑問', improve: '改善案' } as const;
export type Filter = keyof typeof FILTERS;

type Spot = Pick<Anchor, 'path' | 'line'>;

/** 予想とメモ。サーバーにあるものの写しを持ち、書いたらすぐ両方を直す */
class Journal {
  active: Prediction | null = null;
  private readonly logs = new Map<number, LogRes>();

  async start() {
    this.active = (await get<ActiveRes>('/active')).active;
  }
  async load(repo: number): Promise<LogRes> {
    const l = await get<LogRes>(`/repos/${repo}/log`);
    this.logs.set(repo, l);
    return l;
  }
  of(repo: number): LogRes {
    return this.logs.get(repo) ?? { predictions: [], notes: [] };
  }

  async predict(repo: number, v: { at: Spot; target: string; name: string; kind: PredictionKind; body: string; confidence: Confidence }) {
    const p = await send<Prediction>('POST', `/repos/${repo}/predictions`, v);
    this.only(p);
    return p;
  }
  async judge(p: Prediction, verdict: Verdict, evidence: Spot | null, lesson = '') {
    this.put(await send<Prediction>('PATCH', `/predictions/${p.id}`, { verdict, evidence, lesson }));
  }
  async park(p: Prediction, parked: boolean) {
    const q = await send<Prediction>('PATCH', `/predictions/${p.id}`, { parked });
    if (parked) this.put(q);
    else this.only(q);
  }
  async note(repo: number, v: { at: Spot; target: string; kind: NoteKind; body: string }) {
    const n = await send<Note>('POST', `/repos/${repo}/notes`, v);
    this.edit(repo, (l) => ({ ...l, notes: [n, ...l.notes] }));
  }
  async resolve(n: Note) {
    const m = await send<Note>('PATCH', `/notes/${n.id}`, { resolved: !n.resolved });
    this.edit(n.at.repo, (l) => ({ ...l, notes: l.notes.map((x) => (x.id === m.id ? m : x)) }));
  }
  async remove(n: Note) {
    await send('DELETE', `/notes/${n.id}`);
    this.edit(n.at.repo, (l) => ({ ...l, notes: l.notes.filter((x) => x.id !== n.id) }));
  }

  /** 答え合わせを待つのは1つだけ。ほかは後回しになる */
  private only(p: Prediction) {
    const old = this.active;
    if (old && old.id !== p.id) this.put({ ...old, parked: true });
    this.put(p);
  }
  private put(p: Prediction) {
    if (!p.verdict && !p.parked) this.active = p;
    else if (this.active?.id === p.id) this.active = null;
    this.edit(p.at.repo, (l) => ({ ...l, predictions: [p, ...l.predictions.filter((x) => x.id !== p.id)].sort((a, b) => b.id - a.id) }));
  }
  private edit(repo: number, f: (l: LogRes) => LogRes) {
    this.logs.set(repo, f(this.of(repo)));
  }

  /** その行に付いたもの */
  on(repo: number, at: Spot): LogRes {
    const l = this.of(repo), here = (x: { at: Anchor }) => x.at.path === at.path && x.at.line === at.line;
    return { predictions: l.predictions.filter((p) => here(p) && p.verdict !== 'dropped'), notes: l.notes.filter(here) };
  }

  /** 行の左に付ける印の種類。目立たせたい順に1つ選ぶ */
  marks(repo: number, path: string): Map<number, string> {
    const rank = ['note', 'open', 'ask', 'miss'], m = new Map<number, string>();
    const put = (line: number, k: string) => {
      if (rank.indexOf(k) > rank.indexOf(m.get(line) ?? '')) m.set(line, k);
    };
    const l = this.of(repo);
    for (const p of l.predictions) if (p.at.path === path && p.verdict !== 'dropped') put(p.at.line, !p.verdict ? 'open' : p.verdict === 'hit' ? 'note' : 'miss');
    for (const n of l.notes) if (n.at.path === path) put(n.at.line, n.kind === 'question' && !n.resolved ? 'ask' : 'note');
    return m;
  }
}
export const journal = new Journal();

const day = (s: string) => {
  const d = new Date(s);
  return `${d.getMonth() + 1}/${d.getDate()}`;
};
const place = (slug: string, a: Anchor, label: string) =>
  `<button class="eloc" data-act="goto" data-slug="${esc(slug)}" data-path="${esc(a.path)}" data-line="${a.line}"><span class="eat">${label ? `${label}　` : ''}${esc(a.path)}：${a.line}</span><code>${esc(a.text)}</code></button>`;

export function predictionHTML(p: Prediction, slug: string, full: boolean): string {
  const tag = p.verdict ? `<span class="tag ${p.verdict}">${VERDICT[p.verdict]}</span>` : `<span class="tag open">${p.parked ? '後回し' : '答え合わせ待ち'}</span>`;
  return `<article class="entry"><div class="ehead">${tag}<span>自信 ${CONF[p.confidence]}</span><span class="eday">${day(p.created)}</span></div>
<div class="eq">${p.name ? `<b>${esc(p.name)}</b> ` : ''}${KIND[p.kind]}</div><p class="ebody">${esc(p.body)}</p>${p.lesson ? `<p class="lesson"><span>勘違い</span>${esc(p.lesson)}</p>` : ''}${full ? place(slug, p.at, '') : ''}${p.evidence ? place(slug, p.evidence, '根拠') : ''}${!p.verdict && p.parked ? `<div class="btns"><button class="btn" data-act="resume" data-id="${p.id}">答え合わせに戻す</button></div>` : ''}</article>`;
}

export function noteHTML(n: Note, slug: string, full: boolean): string {
  return `<article class="entry${n.resolved ? ' done' : ''}"><div class="ehead"><span class="tag ${n.kind}">${NOTE[n.kind]}</span>${n.resolved ? '<span>解決済み</span>' : ''}<span class="eday">${day(n.created)}</span></div>
${n.body ? `<p class="ebody">${esc(n.body)}</p>` : ''}${full ? place(slug, n.at, '') : ''}<div class="btns">${n.kind === 'got' ? '' : `<button class="btn small" data-act="resolve" data-id="${n.id}">${n.resolved ? '未解決に戻す' : '解決した'}</button>`}<button class="btn small" data-act="noteDel" data-id="${n.id}">消す</button></div></article>`;
}

/** 記録の一覧 */
export function logHTML(l: LogRes, slug: string, f: Filter): string {
  const ps = l.predictions.filter((p) => (f === 'all' ? p.verdict !== 'dropped' : f === 'open' ? !p.verdict : f === 'miss' ? p.verdict === 'miss' || p.verdict === 'partial' : false));
  const ns = l.notes.filter((n) => f === 'all' || n.kind === f);
  const all = [...ps.map((p) => ({ at: p.created, html: predictionHTML(p, slug, true), sure: p.confidence === 'high', done: false })), ...ns.map((n) => ({ at: n.created, html: noteHTML(n, slug, true), sure: false, done: n.resolved }))];
  // 新しい順。解決したものは後ろに回す
  all.sort((a, b) => Number(f !== 'all' && a.done) - Number(f !== 'all' && b.done) || (a.at < b.at ? 1 : -1));
  const chips = `<div class="chips filters">${(Object.keys(FILTERS) as Filter[]).map((k) => `<button data-act="filter" data-slug="${esc(slug)}" data-f="${k}" aria-pressed="${k === f}">${FILTERS[k]}</button>`).join('')}</div>`;
  const empty = { all: 'まだ記録がありません。コードの名前か行をタップすると、予想とメモを残せます。', open: '答え合わせを待っている予想はありません。', miss: '外れた予想はありません。', question: '疑問はありません。', improve: '改善案はありません。' }[f];
  if (!all.length) return `${chips}<p class="msg">${empty}</p>`;
  const html = (xs: typeof all) => xs.map((x) => x.html).join('');
  const sure = f === 'miss' ? all.filter((x) => x.sure) : [];
  if (!sure.length) return chips + html(all);
  const rest = all.filter((x) => !x.sure);
  return `${chips}<h2 class="group">自信があったのに外れた</h2>${html(sure)}${rest.length ? `<h2 class="group">そのほか</h2>${html(rest)}` : ''}`;
}
