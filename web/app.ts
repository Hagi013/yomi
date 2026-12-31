import type { CodeRes, DefItem, DefRes, FileRes, Place, RefsRes, RepoRes, TreeRes } from '../src/types.ts';
import { CodeView, esc, type Spot } from './code.ts';

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
const bar = $('#bar'), main = $('#main'), sheet = $('#sheet');

/* ───────── 通信 ───────── */
class ApiError extends Error {}
async function get<T>(p: string, q: Record<string, string | number> = {}): Promise<T> {
  const s = new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)])).toString();
  let r: Response;
  try {
    r = await fetch(`/api${p}${s ? `?${s}` : ''}`);
  } catch {
    throw new ApiError('自宅のサーバーにつながりません。Tailscale とサーバーを確かめてください。');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(j.error ?? 'うまく読み込めませんでした。');
  return j as T;
}
const message = (e: unknown) => (e instanceof ApiError ? e.message : 'うまく表示できませんでした。');

/* ───────── 場所（URL と履歴） ───────── */
type Loc = { slug?: string; dir?: string; path?: string; line?: number };
/** 履歴に残すもの。depth は、アプリの中で何回進んだか */
type Hist = { depth: number; spot?: Spot; hit?: number };

const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');
function toHash(l: Loc): string {
  if (!l.slug) return '#/';
  if (l.path) return `#/${l.slug}/f/${enc(l.path)}${l.line ? `:${l.line}` : ''}`;
  return `#/${l.slug}/d/${enc(l.dir ?? '')}`;
}
function fromHash(h: string): Loc {
  const m = /^#\/([^/]+\/[^/]+)(?:\/([fd])\/(.*))?$/.exec(h);
  if (!m) return {};
  let rest = m[3] ?? '';
  try {
    rest = rest.split('/').map(decodeURIComponent).join('/');
  } catch {
    return { slug: m[1] };
  }
  if (m[2] !== 'f') return { slug: m[1], dir: rest };
  const n = /^(.*):(\d{1,7})$/.exec(rest);
  return n ? { slug: m[1], path: n[1], line: Number(n[2]) } : { slug: m[1], path: rest };
}

let hist: Hist = { depth: 0 };
let view: CodeView | null = null;
/** 画面を切り替えるたびに増やす。遅れて届いた古い結果を捨てるため */
let turn = 0;
let hit = 0;

/** いまの見え方を、履歴に書いておく */
function remember() {
  if (view) hist = { ...hist, spot: view.spot(), hit };
  history.replaceState(hist, '');
}

function go(l: Loc) {
  remember();
  closeSheet();
  hist = { depth: hist.depth + 1 };
  history.pushState(hist, '', toHash(l));
  void render();
}

addEventListener('popstate', (e) => {
  closeSheet();
  hist = (e.state as Hist | null) ?? { depth: 0 };
  void render();
});
// 戻る操作では popstate の時点で URL が変わっているので、動きが止まるたびに控えておく
let settle = 0;
addEventListener('scroll', () => {
  clearTimeout(settle);
  const t = turn;
  settle = window.setTimeout(() => { if (t === turn && !busy) remember(); }, 120);
}, { passive: true });
addEventListener('pagehide', () => remember());

/* ───────── 画面 ───────── */
let repos: RepoRes[] = [];
const trees = new Map<number, string[]>();
const filesSeen = new Map<string, FileRes>();
let busy = false;

async function repoOf(slug: string): Promise<RepoRes> {
  let r = repos.find((x) => x.slug === slug);
  if (!r) r = (repos = await get<RepoRes[]>('/repos')).find((x) => x.slug === slug);
  if (!r) throw new ApiError('このリポジトリは、まだ取り込まれていません。');
  return r;
}

let shown: { repo: RepoRes; path: string } | null = null;

async function render() {
  const t = ++turn, l = fromHash(location.hash), h = hist;
  busy = true;
  document.body.classList.add('loading');
  try {
    if (l.slug && l.path) await renderFile(l.slug, l.path, l.line ?? 0, h, t);
    else {
      dropView();
      if (l.slug) await renderDir(l.slug, l.dir ?? '', t);
      else await renderHome(t);
      if (t === turn) scrollTo(0, 0);
    }
  } catch (e) {
    if (t !== turn) return;
    dropView();
    setBar(l.slug ? 'yomi' : '', '');
    main.innerHTML = `<p class="msg">${esc(message(e))}</p><p class="msg"><button class="btn" data-act="retry">もう一度読み込む</button></p>`;
  } finally {
    if (t === turn) {
      busy = false;
      document.body.classList.remove('loading');
    }
  }
}

function dropView() {
  view?.stop();
  view = null;
  shown = null;
  hit = 0;
}

function setBar(title: string, sub: string, right = '') {
  const back = hist.depth > 0 ? '<button class="btn ghost" data-act="back">戻る</button>' : fromHash(location.hash).slug ? '<button class="btn ghost" data-act="home">一覧</button>' : '';
  bar.innerHTML = `<div class="top">${back}<div class="ttl">${esc(title)}</div>${right}</div>${sub}`;
}

async function renderHome(t: number) {
  repos = await get<RepoRes[]>('/repos');
  if (t !== turn) return;
  setBar('yomi', '');
  const st = { cloning: '取得中', fetching: '依存を取得中', indexing: '索引を作成中', ready: '', fallback: 'ジャンプなしで読めます', failed: '取り込めませんでした' };
  main.innerHTML = repos.length
    ? `<ul class="list">${repos.map((r) => `<li><button data-act="dir" data-slug="${esc(r.slug)}" data-dir=""${r.sha && r.status !== 'failed' ? '' : ' disabled'}><span class="name">${esc(r.slug)}</span><span class="note">${[r.sha.slice(0, 7), st[r.status], r.status === 'ready' ? '' : r.error ?? ''].filter(Boolean).map(esc).join('　')}</span></button></li>`).join('')}</ul>`
    : '<p class="msg">まだ何も取り込まれていません。自宅マシンで次を実行してください。</p><p class="msg"><code>npm run add -- smoltcp-rs/smoltcp</code></p>';
}

async function renderDir(slug: string, dir: string, t: number) {
  const r = await repoOf(slug);
  let files = trees.get(r.id);
  if (!files) trees.set(r.id, (files = (await get<TreeRes>(`/repos/${r.id}/tree`)).files));
  if (t !== turn) return;
  const pre = dir ? `${dir}/` : '';
  const dirs = new Map<string, number>(), here: string[] = [];
  for (const f of files) {
    if (!f.startsWith(pre)) continue;
    const rest = f.slice(pre.length), i = rest.indexOf('/');
    if (i < 0) here.push(rest);
    else dirs.set(rest.slice(0, i), (dirs.get(rest.slice(0, i)) ?? 0) + 1);
  }
  setBar(dir || slug, '');
  main.innerHTML = `${r.status === 'fallback' && !dir ? `<p class="msg">索引を作れなかったので、ジャンプは使えません（${esc(r.error ?? '')}）。</p>` : ''}<ul class="list">${[...dirs].sort().map(([d, n]) => `<li><button data-act="dir" data-slug="${esc(slug)}" data-dir="${esc(pre + d)}"><span class="name">${esc(d)}/</span><span class="note">${n}</span></button></li>`).join('')}${here.sort().map((f) => `<li><button data-act="file" data-slug="${esc(slug)}" data-path="${esc(pre + f)}"><span class="name">${esc(f)}</span></button></li>`).join('')}</ul>`;
}

const barH = () => bar.getBoundingClientRect().height;

async function renderFile(slug: string, path: string, line: number, h: Hist, t: number) {
  const r = await repoOf(slug);
  if (!view || shown?.path !== path || shown.repo.id !== r.id) {
    const key = `${r.id}:${path}`;
    let f = filesSeen.get(key);
    if (!f) {
      f = await get<FileRes>(`/repos/${r.id}/file`, { path });
      if (filesSeen.size > 30) filesSeen.delete(filesSeen.keys().next().value!);
      filesSeen.set(key, f);
    }
    if (t !== turn) return;
    dropView();
    shown = { repo: r, path };
    main.innerHTML = '';
    view = new CodeView(f, (from, to) => get<CodeRes>(`/repos/${r.id}/code`, { path, from, to }), barH, where, (e) => toast(message(e)));
    main.append(view.el);
    fileBar(path);
    view.start();
  } else fileBar(path);
  if (!view.lines) {
    view.el.innerHTML = '<p class="msg">空のファイルです。</p>';
    return;
  }
  hit = h.hit ?? line;
  view.mark(hit);
  // 進んだときは、目的の行を上から3分の1あたりに置く。戻ったときは、元の見え方にする
  await view.show(h.spot ?? { line: line || 1, top: line ? barH() + (innerHeight - barH()) * 0.25 : barH() });
  if (t !== turn) return;
  view.mark(hit);
}

function fileBar(path: string) {
  const i = path.lastIndexOf('/');
  setBar(path.slice(i + 1), '<button class="ctx" data-act="ctx"></button>', `<button class="btn ghost" data-act="dir" data-slug="${esc(shown!.repo.slug)}" data-dir="${esc(i < 0 ? '' : path.slice(0, i))}">ファイル</button>`);
}

/** 帯に、いまいる関数と行を出す */
function where(line: number) {
  const ctx = bar.querySelector<HTMLElement>('.ctx');
  if (!ctx || !view) return;
  const inside = view.file.scopes.filter((s) => s.from <= line && s.to >= line);
  // 関数の中の関数より、外側から見て2つまでに絞る。mod だけのときは出す
  const s = inside.filter((x) => !x.label.startsWith('mod ')).at(-1) ?? inside.at(-1);
  ctx.innerHTML = `<span>${esc(s?.label ?? shown!.path)}</span><span class="num">${line} / ${view.lines}</span>`;
  ctx.dataset.to = s ? String(s.line) : '';
}

/* ───────── シート ───────── */
type SheetState = {
  line: number; col: number; name: string;
  /** その行にあるほかの名前 */
  names: { name: string; col: number }[];
  def?: DefRes; err?: string;
  refs?: { item: DefItem; places: Place[]; next: number | null; wait: boolean; err?: string };
};
let S: SheetState | null = null;
let from: HTMLElement | null = null;

function closeSheet() {
  if (!S) return;
  S = null;
  sheet.hidden = true;
  sheet.innerHTML = '';
  document.body.classList.remove('sheeted');
  document.querySelectorAll('.on').forEach((n) => n.classList.remove('on'));
  from?.focus?.({ preventScroll: true });
  from = null;
}

function openName(row: HTMLElement, name: HTMLElement | null) {
  const names = [...row.querySelectorAll<HTMLElement>('b')].map((b) => ({ name: b.textContent!, col: Number(b.dataset.c) }));
  if (!names.length) {
    // ファイルごと索引にないときは、押しても何も起きない理由を伝える
    if (!view!.file.indexed && /\.rs$/.test(shown!.path) && row.textContent!.trim()) toast(shown!.repo.status === 'ready' ? WHY.file_not_indexed : WHY.no_index);
    return closeSheet();
  }
  const col = name ? Number(name.dataset.c) : names.length === 1 ? names[0]!.col : -1;
  document.querySelectorAll('.on').forEach((n) => n.classList.remove('on'));
  row.classList.add('on');
  S = { line: Number(row.dataset.l), col, name: names.find((n) => n.col === col)?.name ?? '', names };
  drawSheet(true);
  if (col >= 0) void loadDef(S);
}

async function loadDef(s: SheetState) {
  const at = s.col;
  s.def = s.err = s.refs = undefined;
  row(s.line)?.querySelectorAll('b.on').forEach((b) => b.classList.remove('on'));
  row(s.line)?.querySelector(`[data-c="${at}"]`)?.classList.add('on');
  drawSheet(true);
  try {
    const d = await get<DefRes>(`/repos/${shown!.repo.id}/def`, { path: shown!.path, line: s.line, col: at });
    if (S !== s || s.col !== at) return;
    s.def = d;
  } catch (e) {
    if (S !== s || s.col !== at) return;
    s.err = message(e);
  }
  drawSheet(true);
}
const row = (n: number) => view?.row(n) ?? null;

async function loadRefs(item: DefItem) {
  const s = S!;
  const r = (s.refs = s.refs?.item === item ? s.refs : { item, places: [], next: 0, wait: false });
  if (r.wait || r.next === null) return drawSheet();
  r.wait = true;
  r.err = undefined;
  drawSheet(!r.places.length);
  try {
    const x = await get<RefsRes>(`/repos/${shown!.repo.id}/refs`, { symbol: item.symbol, near: shown!.path, cursor: r.next });
    r.places.push(...x.places);
    r.next = x.next;
  } catch (e) {
    r.err = message(e);
  }
  r.wait = false;
  if (S === s && s.refs === r) drawSheet();
}

const WHY = {
  no_index: '索引がないので、定義を探せません。',
  file_not_indexed: 'このファイルは索引に入っていません。別のOS向けか、無効な設定のコードです。',
  not_in_index: 'この名前は索引にありません。マクロの中か、無効な設定のコードです。',
  no_definition: '定義が見つかりません。マクロが作った名前のことがあります。',
};

function drawSheet(top = false) {
  if (!S) return;
  const y = top ? 0 : sheet.scrollTop, { def, refs } = S;
  let h = `<div class="shead"><div class="sname">${esc(refs ? `${refs.item.name} の使用箇所` : S.name || `${S.line}行目の名前`)}</div>${refs ? '<button class="btn ghost" data-act="refsBack">定義に戻る</button>' : ''}<button class="btn ghost" data-act="close">閉じる</button></div>`;
  if (refs) h += refsHTML(refs);
  else {
    if (S.names.length > 1) h += `<div class="chips">${S.names.map((n) => `<button data-act="pick" data-col="${n.col}" aria-pressed="${n.col === S!.col}">${esc(n.name)}</button>`).join('')}</div>`;
    if (S.err) h += `<p class="msg">${esc(S.err)}</p>`;
    else if (def) h += def.items.map((d, i) => itemHTML(d, i, def)).join('') || `<p class="msg">${WHY[def.reason ?? 'not_in_index']}</p>`;
    else if (S.col >= 0) h += '<p class="msg">探しています…</p>';
  }
  sheet.innerHTML = h;
  sheet.hidden = false;
  document.body.classList.add('sheeted');
  sheet.scrollTop = y;
  // タップした行がシートに隠れたら、見える所まで送る
  const r = row(S.line), over = r ? r.getBoundingClientRect().bottom - sheet.getBoundingClientRect().top + 12 : 0;
  if (over > 0 && !refs) scrollBy(0, over);
}

function itemHTML(d: DefItem, i: number, all: DefRes): string {
  let h = '<section class="item">';
  if (d.owner) h += `<div class="own">${esc(d.owner)}</div>`;
  h += `<pre class="sig">${esc(d.signature || d.name)}</pre>`;
  if (d.doc) h += `<div class="doc">${esc(d.doc.length > 500 ? `${d.doc.slice(0, 500)}…` : d.doc)}</div>`;
  const uses = d.refs ? `<button class="btn" data-act="refs" data-i="${i}">使用箇所 ${d.refs}</button>` : '';
  if (d.defs.length > 1) {
    h += `<p class="msg">定義の候補が ${d.defs.length} 件あります。</p>${placesHTML(d.defs, false)}<div class="btns">${uses}</div>`;
  } else if (d.defs[0]) {
    const p = d.defs[0];
    h += `<div class="btns">${d.here ? '' : `<button class="btn main" data-act="jump" data-path="${esc(p.path)}" data-line="${p.line}">定義へ</button>`}${uses}</div><div class="at">${d.here ? 'ここが定義です' : `${esc(p.path === shown!.path ? '同じファイル' : p.path)}：${p.line}行`}</div>`;
  } else {
    h += `<p class="msg">${d.external ? `リポジトリの外（${esc(d.external.crate)}）にあります。` : WHY[all.reason ?? 'no_definition']}</p><div class="btns">${d.external ? `<a class="btn main" href="${esc(d.external.url)}" target="_blank" rel="noopener noreferrer">ドキュメントを開く</a>` : ''}${uses}</div>`;
  }
  return `${h}</section>`;
}

function refsHTML(r: NonNullable<SheetState['refs']>): string {
  let h = placesHTML(r.places, true);
  if (r.err) h += `<p class="msg">${esc(r.err)}</p>`;
  if (r.wait) h += '<p class="msg">探しています…</p>';
  else if (r.next !== null) h += `<div class="btns"><button class="btn" data-act="more">続きを出す（${r.places.length} / ${r.item.refs}）</button></div>`;
  return h;
}

/** ファイルと関数でまとめて並べる */
function placesHTML(ps: Place[], group: boolean): string {
  let h = '', path = '', scope = '\0';
  for (const p of ps) {
    if (p.path !== path) {
      h += `<div class="pfile">${esc(p.path === shown?.path ? `${p.path}（このファイル）` : p.path)}</div>`;
      path = p.path;
      scope = '\0';
    }
    if (group && p.scope !== scope) h += `<div class="pscope">${esc(p.scope || '関数の外')}</div>`;
    scope = p.scope;
    h += `<button class="place" data-act="jump" data-path="${esc(p.path)}" data-line="${p.line}"><span class="num">${p.line}</span><code>${esc(p.text)}</code></button>`;
  }
  return h;
}

let toastTimer = 0;
function toast(s: string) {
  let el = document.querySelector<HTMLElement>('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.setAttribute('role', 'status');
    document.body.append(el);
  }
  el.textContent = s;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el!.hidden = true), 4000);
}

/* ───────── 操作 ───────── */
function onClick(e: Event) {
  const t = e.target as HTMLElement, b = t.closest<HTMLElement>('[data-act]');
  if (!b) {
    const line = t.closest<HTMLElement>('.ln');
    if (line && !String(getSelection() ?? '')) openName(line, t.closest('b'));
    return;
  }
  const d = b.dataset;
  switch (d.act) {
    case 'back': return history.back();
    case 'home': return go({});
    case 'retry': return void render();
    case 'dir': return go({ slug: d.slug!, dir: d.dir! });
    case 'file': return go({ slug: d.slug!, path: d.path! });
    case 'ctx': return d.to ? go({ slug: shown!.repo.slug, path: shown!.path, line: Number(d.to) }) : undefined;
    case 'jump': return go({ slug: shown!.repo.slug, path: d.path!, line: Number(d.line) });
    case 'close': return closeSheet();
    case 'pick':
      S!.col = Number(d.col);
      S!.name = S!.names.find((n) => n.col === S!.col)!.name;
      return void loadDef(S!);
    case 'refs': return void loadRefs(S!.def!.items[Number(d.i)]!);
    case 'more': return void loadRefs(S!.refs!.item);
    case 'refsBack':
      S!.refs = undefined;
      return drawSheet(true);
  }
}
// document にまとめて付けると、WebKit（iPhone のブラウザ）が、ボタン以外へのタップをクリックとみなさないことがある
for (const el of [bar, main, sheet]) el.addEventListener('click', onClick);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSheet();
});

history.scrollRestoration = 'manual';
hist = (history.state as Hist | null) ?? hist;
history.replaceState(hist, '');
void render();
