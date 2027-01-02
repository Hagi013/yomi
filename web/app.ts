import type { Anchor, CodeRes, Confidence, DefItem, DefRes, FileRes, NoteKind, Place, Prediction, PredictionKind, RefsRes, RepoRes, SearchRes, SearchType, TreeRes, Verdict } from '../src/types.ts';
import { ApiError, get, leave, message, send } from './api.ts';
import { CodeView, esc, paintHTML, type Spot } from './code.ts';
import { CONF, type Filter, FILTERS, HINT, journal, KIND, logHTML, NOTE, noteHTML, predictionHTML, VERDICT } from './journal.ts';
import { addHTML, homeHTML, moving } from './home.ts';
import { firstRange, Section, sectionOf, type Target } from './section.ts';
import { hitsHTML, SEARCH, SEARCH_HINT } from './search.ts';

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
const bar = $('#bar'), main = $('#main'), sheet = $('#sheet'), pred = $('#pred');

/* ───────── 場所（URL と履歴） ───────── */
type Loc = { slug?: string; dir?: string; path?: string; line?: number; log?: Filter; find?: SearchType; q?: string };
/** 履歴に残すもの。depth は、アプリの中で何回進んだか */
type Hist = { depth: number; spot?: Spot; hit?: number; /** コード以外の画面の、スクロール位置 */ y?: number };

const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');
function toHash(l: Loc): string {
  if (!l.slug) return '#/';
  if (l.path) return `#/${l.slug}/f/${enc(l.path)}${l.line ? `:${l.line}` : ''}`;
  if (l.find) return `#/${l.slug}/s/${l.find}/${encodeURIComponent(l.q ?? '')}`;
  if (l.log) return `#/${l.slug}/n/${l.log}`;
  return `#/${l.slug}/d/${enc(l.dir ?? '')}`;
}
function fromHash(h: string): Loc {
  const m = /^#\/([^/]+\/[^/]+)(?:\/([fdns])\/(.*))?$/.exec(h);
  if (!m) return {};
  let rest = m[3] ?? '';
  try {
    rest = rest.split('/').map(decodeURIComponent).join('/');
  } catch {
    return { slug: m[1] };
  }
  if (m[2] === 'n') return { slug: m[1], log: rest in FILTERS ? (rest as Filter) : 'all' };
  if (m[2] === 's') {
    const i = rest.indexOf('/'), k = rest.slice(0, i);
    return { slug: m[1], find: k in SEARCH ? (k as SearchType) : 'symbol', q: rest.slice(i + 1) };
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
  hist = view ? { ...hist, spot: view.spot(), hit } : { ...hist, y: scrollY };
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
addEventListener('pagehide', () => { remember(); keep(); });
// iPhone では、アプリを切り替えたときに pagehide が来ないことがある
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') keep(); else if (!fromHash(location.hash).slug) void render(); });

/* 最後に読んでいた所。別の端末からでも続きを開けるように、サーバーに置く */
let reading: { repo: number; path: string; line: number } | null = null;
let kept = '', keepTimer = 0;
function keep() {
  clearTimeout(keepTimer);
  if (!reading) return;
  const k = JSON.stringify(reading);
  if (k === kept) return;
  kept = k;
  leave(`/repos/${reading.repo}/position`, { path: reading.path, line: reading.line });
}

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
/** ファイルごとの、行の下に開いたセクション。別のファイルへ行って戻っても残す */
const opened = new Map<string, Map<number, HTMLElement[]>>();

/** 先に読んでおいたコードを使い回す */
const codes = new Map<string, Promise<CodeRes>>();
function code(repo: number, path: string, from: number, to: number): Promise<CodeRes> {
  const k = `${repo}:${path}:${from}:${to}`;
  let p = codes.get(k);
  if (!p) {
    p = get<CodeRes>(`/repos/${repo}/code`, { path, from, to });
    codes.set(k, p);
    p.catch(() => codes.delete(k));
    if (codes.size > 60) codes.delete(codes.keys().next().value!);
  }
  return p;
}

async function render() {
  const t = ++turn, l = fromHash(location.hash), h = hist;
  clearTimeout(poll);
  busy = true;
  document.body.classList.add('loading');
  try {
    if (l.slug && l.path) await renderFile(l.slug, l.path, l.line ?? 0, h, t);
    else {
      keep();
      dropView();
      if (l.slug && l.find) await renderSearch(l.slug, l.find, l.q ?? '', t);
      else if (l.slug && l.log) await renderLog(l.slug, l.log, t);
      else if (l.slug) await renderDir(l.slug, l.dir ?? '', t);
      else await renderHome(t);
      if (t === turn) scrollTo(0, h.y ?? 0);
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
  const back = hist.depth > 0 ? '<button class="btn ghost" data-act="back">戻る</button>' : fromHash(location.hash).slug ? '<button class="btn ghost" data-act="home">ホーム</button>' : '';
  bar.innerHTML = `<div class="top">${back}<div class="ttl">${esc(title)}</div>${right}</div>${sub}`;
}

/** 取り込みの間だけ、様子を見に行く */
let poll = 0;
async function renderHome(t: number) {
  setBar('yomi', '');
  repos = await get<RepoRes[]>('/repos');
  if (t !== turn) return;
  main.innerHTML = `<div id="home">${homeHTML(repos)}</div>${addHTML(draft.url)}`;
  watch(t);
}
function watch(t: number) {
  clearTimeout(poll);
  if (!repos.some(moving)) return;
  poll = window.setTimeout(async () => {
    try {
      const r = await get<RepoRes[]>('/repos');
      if (t !== turn) return;
      // 打ちかけの URL を消さないように、一覧だけを描き直す
      repos = r;
      $('#home').innerHTML = homeHTML(repos);
    } catch {}
    if (t === turn) watch(t);
  }, 2000);
}
async function addRepo(url: string) {
  if (!url.trim()) return toast('リポジトリの URL を入れてください。');
  await write(async () => {
    const r = await send<RepoRes>('POST', '/repos', { url });
    draft.url = '';
    (document.activeElement as HTMLElement | null)?.blur();
    if (r.status === 'ready') toast('もう取り込んであります。');
    trees.delete(r.id);
    await render();
  });
}

/* ───────── 探す ───────── */
let finding = 0, findTimer = 0;
async function renderSearch(slug: string, type: SearchType, q: string, t: number) {
  setBar('探す', `<div class="sub">${esc(slug)}</div>`);
  main.innerHTML = `<form class="find" action="#"><input id="q" type="search" enterkeyhint="search" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" maxlength="200" value="${esc(q)}" placeholder="${SEARCH_HINT[type]}" aria-label="探す言葉">${chips('findType', SEARCH, type)}</form><div id="hits"></div>`;
  const input = main.querySelector<HTMLInputElement>('#q')!;
  // キーボードは、タップの処理の中でしか出せない。何かを待つ前に当てる
  if (!q) input.focus({ preventScroll: true });
  input.addEventListener('input', () => {
    clearTimeout(findTimer);
    findTimer = window.setTimeout(() => find(slug, fromHash(location.hash).find ?? 'symbol', input.value), 200);
  });
  await runFind(slug, type, q, t);
}
/** 打った言葉は URL に残す。結果から飛んで戻ったときに、同じものを出すため */
function find(slug: string, type: SearchType, q: string) {
  if (!fromHash(location.hash).find) return;
  hist = { depth: hist.depth };
  history.replaceState(hist, '', toHash({ slug, find: type, q }));
  void runFind(slug, type, q, turn);
}
function findAs(type: SearchType) {
  const input = main.querySelector<HTMLInputElement>('#q')!;
  main.querySelectorAll<HTMLElement>('[data-act=findType]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.k === type)));
  input.placeholder = SEARCH_HINT[type];
  find(fromHash(location.hash).slug!, type, input.value);
}
async function runFind(slug: string, type: SearchType, q: string, t: number) {
  const n = ++finding, out = main.querySelector<HTMLElement>('#hits')!, ok = () => t === turn && n === finding;
  if (!q.trim()) return void (out.innerHTML = '');
  out.classList.add('old');
  try {
    const r = await repoOf(slug), x = await get<SearchRes>(`/repos/${r.id}/search`, { type, q });
    if (ok()) out.innerHTML = hitsHTML(x, slug, q);
  } catch (e) {
    if (ok()) out.innerHTML = `<p class="msg">${esc(message(e))}</p>`;
  } finally {
    if (ok()) out.classList.remove('old');
  }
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
  setBar(dir || slug, '', findButton(slug) + logButton(slug));
  main.innerHTML = `${r.status === 'fallback' && !dir ? `<p class="msg">索引がないので、ジャンプは文字の一致による推定になります（${esc(r.error ?? '')}）。</p>` : ''}<ul class="list">${[...dirs].sort().map(([d, n]) => `<li><button data-act="dir" data-slug="${esc(slug)}" data-dir="${esc(pre + d)}"><span class="name">${esc(d)}/</span><span class="note">${n}</span></button></li>`).join('')}${here.sort().map((f) => `<li><button data-act="file" data-slug="${esc(slug)}" data-path="${esc(pre + f)}"><span class="name">${esc(f)}</span></button></li>`).join('')}</ul>`;
}

const findButton = (slug: string) => `<button class="btn ghost" data-act="find" data-slug="${esc(slug)}">探す</button>`;
const logButton = (slug: string) => `<button class="btn ghost" data-act="log" data-slug="${esc(slug)}">記録</button>`;

async function renderLog(slug: string, f: Filter, t: number) {
  const r = await repoOf(slug);
  await journal.load(r.id);
  if (t !== turn) return;
  setBar('記録', '');
  main.innerHTML = logHTML(journal.of(r.id), slug, f);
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
    // 印がなくてもコードは読めるので、待たない
    void journal.load(r.id).then(decorate, () => {});
    main.innerHTML = '';
    const inserts = opened.get(key) ?? new Map<number, HTMLElement[]>();
    opened.set(key, inserts);
    view = new CodeView(f, (from, to) => get<CodeRes>(`/repos/${r.id}/code`, { path, from, to }), barH, where, (e) => toast(message(e)), inserts);
    const v = view;
    v.onFill = (part) => stamp(part, 'l', path);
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
  drawAll();
}

function fileBar(path: string) {
  const i = path.lastIndexOf('/');
  setBar(path.slice(i + 1), '<div class="ctxrow"><button class="ctx" data-act="ctx"></button><button class="btn ghost all" data-act="secAll" hidden></button></div>', `${findButton(shown!.repo.slug)}${logButton(shown!.repo.slug)}<button class="btn ghost" data-act="dir" data-slug="${esc(shown!.repo.slug)}" data-dir="${esc(i < 0 ? '' : path.slice(0, i))}">ファイル</button>`);
}

/* ───────── 行の下に開くセクション ───────── */
const sections = () => [...main.querySelectorAll<HTMLElement>('.sec')].map((e) => sectionOf(e)!);

/** 帯の「全部たたむ／全部開く」。2つ以上あるときだけ出す */
function drawAll() {
  const b = bar.querySelector<HTMLElement>('.all');
  if (!b) return;
  const s = sections();
  b.hidden = s.length < 2;
  bar.classList.toggle('many', !b.hidden);
  b.textContent = s.some((x) => x.open) ? '全部たたむ' : '全部開く';
}

/** 行の要素の下に開く。同じ場所がもう開いていれば、それを見せる */
async function openSection(row: HTMLElement, at: Target) {
  closeSheet();
  // 同じ行から開いたものは、その行のすぐ下に並ぶ
  const near: Section[] = [];
  for (let e = row.nextElementSibling; e?.classList.contains('sec'); e = e.nextElementSibling) near.push(sectionOf(e)!);
  let s = near.find((x) => x.same(at));
  if (s) s.open = true;
  else {
    const repo = shown!.repo.id;
    s = new Section(at, (p, a, z) => code(repo, p, a, z), (e) => toast(message(e)), (x) => stamp(x.lines, 's', x.at.path));
    if (row.dataset.l) view!.insert(Number(row.dataset.l), s.el);
    else (near.at(-1)?.el ?? row).after(s.el);
    await s.start();
  }
  drawAll();
  if (!s.el.isConnected) return;
  // 元の行を画面に残したまま、開いたものがなるべく入るように送る
  const over = s.el.getBoundingClientRect().bottom - innerHeight + 12, room = row.getBoundingClientRect().top - barH() - 30;
  if (over > 0 && room > 0) scrollBy(0, Math.min(over, room));
}

/** セクションを開いた元の行 */
function rowOf(s: Section): HTMLElement | null {
  let row = s.el.previousElementSibling as HTMLElement | null;
  while (row?.classList.contains('sec')) row = row.previousElementSibling as HTMLElement | null;
  return row;
}

/** 畳む・消す。途中まで読んで見出しの元の場所が上に隠れているときは、開いた元の行まで戻す */
function shut(s: Section, remove: boolean) {
  const row = rowOf(s), hidden = s.el.getBoundingClientRect().top < barH();
  if (remove) {
    if (row?.dataset.l) view!.remove(Number(row.dataset.l), s.el);
    else s.el.remove();
  } else s.open = false;
  if (hidden && row) scrollBy(0, row.getBoundingClientRect().top - barH() - 30);
  drawAll();
}

/** 帯に、いまいる関数と行を出す */
function where(line: number) {
  document.documentElement.style.setProperty('--bar', `${barH()}px`);
  const ctx = bar.querySelector<HTMLElement>('.ctx');
  if (!ctx || !view) return;
  const inside = view.file.scopes.filter((s) => s.from <= line && s.to >= line);
  // 関数の中の関数より、外側から見て2つまでに絞る。mod だけのときは出す
  const s = inside.filter((x) => !x.label.startsWith('mod ')).at(-1) ?? inside.at(-1);
  ctx.innerHTML = `<span>${esc(s?.label ?? shown!.path)}</span><span class="num">${line}<span class="tot"> / ${view.lines}</span></span>`;
  ctx.dataset.to = s ? String(s.line) : '';
  if (busy) return;
  reading = { repo: shown!.repo.id, path: shown!.path, line };
  clearTimeout(keepTimer);
  keepTimer = window.setTimeout(keep, 3000);
}

/* ───────── 予想とメモの印 ───────── */
/** 並びの中の行に、予想やメモの印を付ける。中に開いた別のセクションには触らない */
function stamp(part: HTMLElement, key: 'l' | 's', path: string) {
  if (!shown) return;
  const marks = journal.marks(shown.repo.id, path);
  for (const e of part.children as HTMLCollectionOf<HTMLElement>) {
    const m = e.dataset[key] ? marks.get(Number(e.dataset[key])) : undefined;
    if (m) e.dataset.m = m;
    else if (e.dataset.m) delete e.dataset.m;
  }
}
function decorate() {
  if (!view || !shown) return;
  for (const p of view.el.children as HTMLCollectionOf<HTMLElement>) stamp(p, 'l', shown.path);
  for (const s of sections()) stamp(s.lines, 's', s.at.path);
}

/* ───────── 答え合わせ待ちの予想（画面の下） ───────── */
/** 根拠の行を選んでいるところ */
let picking = false;

function drawPred() {
  const p = journal.active;
  if (!p) picking = false;
  pred.hidden = !p;
  document.body.classList.toggle('pred', !!p);
  document.body.classList.toggle('picking', picking);
  if (!p) return;
  pred.innerHTML = picking
    ? '<div class="ptext ask">根拠になった行をタップ</div><button class="btn" data-act="pickStop">やめる</button>'
    : `<button class="ptext" data-act="predOpen"><span class="pq">予想（自信 ${CONF[p.confidence]}）${esc(p.name)} ${KIND[p.kind]}</span><span class="pbody">${esc(p.body)}</span></button><button class="btn main" data-act="pickStart">答え合わせ</button>`;
}

const slugOf = async (repo: number) => {
  if (!repos.some((r) => r.id === repo)) repos = await get<RepoRes[]>('/repos');
  return repos.find((r) => r.id === repo)?.slug ?? '';
};
async function toPrediction(p: Prediction) {
  const slug = await slugOf(p.at.repo);
  if (slug) go({ slug, path: p.at.path, line: p.at.line });
}

/** 書き込みをまとめて扱う。二重に送らず、失敗したら書いた文字を残したまま伝える */
let sending = false;
async function write(f: () => Promise<unknown>): Promise<boolean> {
  if (sending) return false;
  sending = true;
  sheet.classList.add('sending');
  try {
    await f();
    drawPred();
    decorate();
    return true;
  } catch (e) {
    toast(e instanceof ApiError ? e.message : '保存できませんでした。');
    return false;
  } finally {
    sending = false;
    sheet.classList.remove('sending');
  }
}

/* ───────── シート ───────── */
/** 書きかけの文字。シートを閉じても、保存するまで残す */
const draft = { predict: '', note: '', lesson: '', url: '' };
let evidence: Anchor | null = null;
/** 定義の一覧ではない、ほかの中身（答え合わせ、予想の詳細）を出しているか */
let panel = false;

type SheetState = {
  /** 押した行の要素と、そのファイル */
  row: HTMLElement; path: string;
  line: number; col: number; name: string;
  /** その行にあるほかの名前 */
  names: { name: string; col: number }[];
  def?: DefRes; err?: string;
  /** 書いているところ。item は予想の対象 */
  form?: { type: 'predict'; kind: PredictionKind; item: DefItem | null } | { type: 'note'; kind: NoteKind };
  refs?: { item: DefItem; places: Place[]; next: number | null; wait: boolean; err?: string };
};
let S: SheetState | null = null;
let from: HTMLElement | null = null;

function closeSheet() {
  if (!S && !panel) return;
  S = null;
  panel = false;
  sheet.hidden = true;
  sheet.innerHTML = '';
  document.body.classList.remove('sheeted');
  document.querySelectorAll('.on').forEach((n) => n.classList.remove('on'));
  from?.focus?.({ preventScroll: true });
  from = null;
}

function openName(row: HTMLElement, name: HTMLElement | null) {
  const host = sectionOf(row), names = [...row.querySelectorAll<HTMLElement>('b')].map((b) => ({ name: b.textContent!, col: Number(b.dataset.c) }));
  // 名前のない行（コメントなど）では、メモだけを残せる。シートが出ているときは、閉じるだけにする
  if (!names.length && (S || panel || !row.textContent!.trim())) return closeSheet();
  const col = name ? Number(name.dataset.c) : names.length === 1 ? names[0]!.col : -1;
  document.querySelectorAll('.on').forEach((n) => n.classList.remove('on'));
  row.classList.add('on');
  panel = false;
  S = { row, path: host?.at.path ?? shown!.path, line: Number(row.dataset.l ?? row.dataset.s), col, name: names.find((n) => n.col === col)?.name ?? '', names };
  drawSheet(true);
  if (col >= 0) void loadDef(S);
}

async function loadDef(s: SheetState) {
  const at = s.col;
  s.def = s.err = s.refs = undefined;
  s.row.querySelectorAll('b.on').forEach((b) => b.classList.remove('on'));
  s.row.querySelector(`[data-c="${at}"]`)?.classList.add('on');
  drawSheet(true);
  try {
    const d = await get<DefRes>(`/repos/${shown!.repo.id}/def`, { path: s.path, line: s.line, col: at });
    if (S !== s || s.col !== at) return;
    s.def = d;
    // 押したらすぐ開けるように、先に読んでおく
    const p = d.items[0]?.defs[0];
    if (p && !d.items[0]!.here) code(shown!.repo.id, p.path, ...firstRange(p)).catch(() => {});
  } catch (e) {
    if (S !== s || s.col !== at) return;
    s.err = message(e);
  }
  drawSheet(true);
}

async function loadRefs(item: DefItem) {
  const s = S!;
  const r = (s.refs = s.refs?.item === item ? s.refs : { item, places: [], next: 0, wait: false });
  if (r.wait || r.next === null) return drawSheet();
  r.wait = true;
  r.err = undefined;
  drawSheet(!r.places.length);
  try {
    const x = await get<RefsRes>(`/repos/${shown!.repo.id}/refs`, { symbol: item.symbol, near: s.path, cursor: r.next });
    r.places.push(...x.places);
    r.next = x.next;
  } catch (e) {
    r.err = message(e);
  }
  r.wait = false;
  if (S === s && s.refs === r) drawSheet();
}

const WHY = {
  no_index: '定義が見つかりません。索引がないので、文字の一致で探しました。',
  file_not_indexed: '定義が見つかりません。このファイルは索引に入っていません（別のOS向けか、無効な設定のコード）。',
  not_in_index: '定義が見つかりません。この名前は索引にありません（マクロの中か、無効な設定のコード）。',
  no_definition: '定義が見つかりません。マクロが作った名前のことがあります。',
};
const GUESS = {
  no_index: '索引がないので、文字の一致で探しました。',
  file_not_indexed: 'このファイルは索引にないので、文字の一致で探しました。',
  not_in_index: 'この名前は索引にないので、文字の一致で探しました。',
  no_definition: '文字の一致で探しました。',
};
const seekBtn = (name: string) => `<button class="btn" data-act="seek" data-q="${esc(name)}">文字で探す</button>`;

/** 中身を入れて出す */
function put(h: string, y = 0) {
  sheet.innerHTML = h;
  sheet.hidden = false;
  document.body.classList.add('sheeted');
  sheet.scrollTop = y;
}
const head = (title: string, back = '') => `<div class="shead"><div class="sname">${esc(title)}</div>${back ? `<button class="btn ghost" data-act="refsBack">${back}</button>` : ''}<button class="btn ghost" data-act="close">閉じる</button></div>`;
const chips = (act: string, all: Record<string, string>, on: string) => `<div class="chips wrap">${Object.entries(all).map(([k, v]) => `<button data-act="${act}" data-k="${k}" aria-pressed="${k === on}">${v}</button>`).join('')}</div>`;

/** 書くところ。描き直すと文字が消えるので、開くときに1回だけ描く */
function openForm(form: NonNullable<SheetState['form']>) {
  const s = S!;
  s.form = form;
  const area = (k: keyof typeof draft, hint: string) => `<textarea rows="2" maxlength="2000" data-draft="${k}" placeholder="${hint}" aria-label="${hint}">${esc(draft[k])}</textarea>`;
  if (form.type === 'predict') {
    const opens = form.item?.defs.length === 1 && !form.item.here;
    put(`${head(`${s.name || `${s.line}行目`} を予想`, 'もどる')}${chips('formKind', KIND, form.kind)}${area('predict', HINT[form.kind])}<div class="flabel">自信は？${opens ? '（押すと定義を開きます）' : '（押すと残ります）'}</div><div class="btns three">${Object.entries(CONF).map(([k, v]) => `<button class="btn main" data-act="predict" data-k="${k}">${v}</button>`).join('')}</div>${journal.active ? '<p class="msg">いま答え合わせを待っている予想は、後回しになります。</p>' : ''}`);
  } else put(`${head(`${s.line}行目にメモ`, 'もどる')}${chips('formKind', NOTE, form.kind)}${area('note', '一言（空でもよい）')}<div class="btns"><button class="btn main" data-act="note">残す</button></div>`);
  sheet.querySelector('textarea')!.focus({ preventScroll: true });
  reveal(s.row);
}

/** 押した行がシートに隠れたら、見える所まで送る */
function reveal(row: HTMLElement) {
  const over = row.isConnected ? row.getBoundingClientRect().bottom - sheet.getBoundingClientRect().top + 12 : 0;
  if (over > 0) scrollBy(0, over);
}

/** 根拠の行が決まったので、当たり外れを選ぶ */
function openJudge(at: Anchor) {
  const p = journal.active!;
  closeSheet();
  evidence = at;
  panel = true;
  put(`${head('答え合わせ')}<div class="eq">${p.name ? `<b>${esc(p.name)}</b> ` : ''}${KIND[p.kind]}（自信 ${CONF[p.confidence]}）</div><p class="ebody">${esc(p.body)}</p><div class="eloc"><span class="eat">根拠　${esc(at.path)}：${at.line}</span><code>${esc(at.text)}</code></div><div class="btns three">${(['hit', 'partial', 'miss'] as const).map((k) => `<button class="btn" data-act="verdict" data-k="${k}" aria-pressed="false">${VERDICT[k]}</button>`).join('')}</div><div class="why" hidden><textarea rows="2" maxlength="2000" data-draft="lesson" placeholder="何を勘違いしていた？（空でもよい）" aria-label="何を勘違いしていた？">${esc(draft.lesson)}</textarea><div class="btns"><button class="btn main" data-act="judge">残す</button></div></div>`);
}

function drawSheet(top = false) {
  if (!S || S.form) return;
  const y = top ? 0 : sheet.scrollTop, { def, refs } = S;
  let h = refs ? head(`${refs.item.name} の使用箇所`, '定義に戻る') : head(S.name || (S.names.length ? `${S.line}行目の名前` : `${S.line}行目`));
  if (refs) h += refsHTML(refs);
  else {
    if (S.names.length > 1) h += `<div class="chips">${S.names.map((n) => `<button data-act="pick" data-col="${n.col}" aria-pressed="${n.col === S!.col}">${esc(n.name)}</button>`).join('')}</div>`;
    if (S.err) h += `<p class="msg">${esc(S.err)}</p>`;
    else if (def) h += (def.kind === 'guess' ? `<p class="guess"><b>推定</b>${GUESS[def.reason ?? 'not_in_index']}違う場所のことがあります。</p>` : '') + def.items.map((d, i) => itemHTML(d, i, def)).join('') || `<p class="msg">${WHY[def.reason ?? 'not_in_index']}</p>`;
    else if (S.col >= 0) h += '<p class="msg">探しています…</p>';
    else if (!S.names.length && /\.rs$/.test(S.path) && !view!.file.indexed && S.path === shown!.path) h += `<p class="msg">${shown!.repo.status === 'ready' ? WHY.file_not_indexed : WHY.no_index}</p>`;
    // 定義が見つかった名前では、予想とメモは定義のボタンと並べる
    if (!def?.items.length) h += `<div class="btns">${predictBtn(-1, false)}<button class="btn" data-act="noteForm">メモ</button>${def && S.name ? seekBtn(S.name) : ''}</div>`;
    const on = journal.on(shown!.repo.id, S);
    if (on.predictions.length + on.notes.length) h += `<h2 class="group">この行の記録</h2>${on.predictions.map((p) => predictionHTML(p, shown!.repo.slug, false)).join('')}${on.notes.map((n) => noteHTML(n, shown!.repo.slug, false)).join('')}`;
  }
  put(h, y);
  if (!refs) reveal(S.row);
}

const predictBtn = (i: number, opens: boolean) => `<button class="btn strong" data-act="predictForm" data-i="${i}">${opens ? '予想して開く' : '予想する'}</button>`;

function itemHTML(d: DefItem, i: number, all: DefRes): string {
  let h = '<section class="item">';
  if (d.owner) h += `<div class="own">${esc(d.owner)}</div>`;
  h += `<pre class="sig">${paintHTML(d.signature)}</pre>`;
  // 説明は答えそのものなので、先に自分で考えられるように畳んでおく
  if (d.doc) h += `<details><summary>説明を読む</summary><div class="doc">${esc(d.doc.length > 1500 ? `${d.doc.slice(0, 1500)}…` : d.doc)}</div></details>`;
  const uses = d.refs ? `<button class="btn" data-act="refs" data-i="${i}">使用箇所 ${d.refs}</button>` : all.kind === 'guess' ? seekBtn(d.name) : '', note = i === 0 ? '<button class="btn" data-act="noteForm">メモ</button>' : '';
  if (d.defs.length > 1) {
    h += `<p class="msg">定義の候補が ${d.defs.length} 件あります。</p>${placesHTML(d.defs, false, i)}<div class="btns">${predictBtn(i, false)}${uses}${note}</div>`;
  } else if (d.defs[0]) {
    const p = d.defs[0];
    h += `<div class="btns">${d.here ? '' : `<button class="btn main" data-act="openHere" data-i="${i}" data-n="0">ここに開く</button>${predictBtn(i, true)}<button class="btn" data-act="jump" data-path="${esc(p.path)}" data-line="${p.line}">飛ぶ</button>`}${d.here ? predictBtn(i, false) : ''}${uses}${note}</div><div class="at">${d.here ? 'ここが定義です' : `${esc(p.path === S!.path ? '同じファイル' : p.path)}：${p.line}行`}</div>`;
  } else {
    h += `<p class="msg">${d.external ? `リポジトリの外（${esc(d.external.crate)}）にあります。` : WHY[all.reason ?? 'no_definition']}</p><div class="btns">${d.external ? `<a class="btn main" href="${esc(d.external.url)}" target="_blank" rel="noopener noreferrer">ドキュメントを開く</a>` : ''}${predictBtn(i, false)}${uses}${note}</div>`;
  }
  return `${h}</section>`;
}

function refsHTML(r: NonNullable<SheetState['refs']>): string {
  let h = placesHTML(r.places, true, -1);
  if (r.err) h += `<p class="msg">${esc(r.err)}</p>`;
  if (r.wait) h += '<p class="msg">探しています…</p>';
  else if (r.next !== null) h += `<div class="btns"><button class="btn" data-act="more">続きを出す（${r.places.length} / ${r.item.refs}）</button></div>`;
  return h;
}

/** ファイルと関数でまとめて並べる。押すと、元の行の下に開く。i は定義の何番目の項目か（使用箇所なら -1） */
function placesHTML(ps: Place[], group: boolean, i: number): string {
  let h = '', path = '', scope = '\0';
  for (const [n, p] of ps.entries()) {
    if (p.path !== path) {
      h += `<div class="pfile">${esc(p.path === S?.path ? `${p.path}（このファイル）` : p.path)}</div>`;
      path = p.path;
      scope = '\0';
    }
    if (group && p.scope !== scope) h += `<div class="pscope">${esc(p.scope || '関数の外')}</div>`;
    scope = p.scope;
    h += `<button class="place" data-act="openHere" data-i="${i}" data-n="${n}"><span class="num">${p.line}</span><code>${esc(p.text)}</code></button>`;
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
    if (!line || String(getSelection() ?? '')) return;
    if (!picking) return openName(line, t.closest('b'));
    // 根拠を選んでいるところ
    const text = line.textContent!.trim();
    if (!text) return;
    if (journal.active!.at.repo !== shown!.repo.id) return toast('予想したリポジトリの中から選んでください。');
    return openJudge({ repo: shown!.repo.id, path: sectionOf(line)?.at.path ?? shown!.path, line: Number(line.dataset.l ?? line.dataset.s), text });
  }
  const d = b.dataset;
  switch (d.act) {
    case 'back': return history.back();
    case 'home': return go({});
    case 'find': return go({ slug: d.slug!, find: 'symbol', q: '' });
    case 'seek': return go({ slug: shown!.repo.slug, find: 'text', q: d.q! });
    case 'findType': return findAs(d.k as SearchType);
    case 'add': return void addRepo(main.querySelector<HTMLInputElement>('#url')!.value);
    case 'again': return void addRepo(d.slug!);
    case 'logOpen': return go({ slug: d.slug!, log: d.f as Filter });
    case 'retry': return void render();
    case 'dir': return go({ slug: d.slug!, dir: d.dir! });
    case 'file': return go({ slug: d.slug!, path: d.path! });
    case 'ctx': return d.to ? go({ slug: shown!.repo.slug, path: shown!.path, line: Number(d.to) }) : undefined;
    case 'openHere': {
      const i = Number(d.i), n = Number(d.n), s = S!;
      const p = i < 0 ? s.refs!.places[n]! : s.def!.items[i]!.defs[n]!;
      return void openSection(s.row, { ...p, title: p.scope || s.name });
    }
    case 'secToggle': {
      const s = sectionOf(b)!;
      if (s.open) return shut(s, false);
      s.open = true;
      return drawAll();
    }
    case 'secClose': return shut(sectionOf(b)!, true);
    case 'secMore': return void sectionOf(b)!.more(d.dir as 'up' | 'down' | 'end');
    case 'secFile': {
      const s = sectionOf(b)!;
      return go({ slug: shown!.repo.slug, path: s.at.path, line: s.at.line });
    }
    case 'secAll': {
      const ss = sections(), v = !ss.some((x) => x.open), y = barH() + 1;
      // セクションの途中を見ていたら、開いた元の行を出す。そうでなければ、見ている行を動かさない
      const mid = ss.find((x) => { const r = x.el.getBoundingClientRect(); return r.top < y && r.bottom > y; });
      const set = () => ss.forEach((x) => (x.open = v));
      if (mid && !v) {
        set();
        const row = rowOf(mid);
        if (row) scrollBy(0, row.getBoundingClientRect().top - barH() - 30);
      } else view?.steady(set);
      return drawAll();
    }
    case 'jump': return go({ slug: shown!.repo.slug, path: d.path!, line: Number(d.line) });
    case 'close': return closeSheet();
    case 'pick':
      S!.col = Number(d.col);
      S!.name = S!.names.find((n) => n.col === S!.col)!.name;
      return void loadDef(S!);
    case 'refs': return void loadRefs(S!.def!.items[Number(d.i)]!);
    case 'more': return void loadRefs(S!.refs!.item);
    case 'log': return go({ slug: d.slug!, log: 'all' });
    case 'goto': return go({ slug: d.slug!, path: d.path!, line: Number(d.line) });
    case 'filter':
      history.replaceState(hist, '', toHash({ slug: d.slug!, log: d.f as Filter }));
      return void render();
    case 'predictForm': return openForm({ type: 'predict', kind: 'what', item: S!.def?.items[Number(d.i)] ?? null });
    case 'noteForm': return openForm({ type: 'note', kind: S!.names.length ? 'question' : 'got' });
    case 'formKind': {
      const f = S!.form!;
      f.kind = d.k as never;
      sheet.querySelectorAll('[data-act=formKind]').forEach((x) => x.setAttribute('aria-pressed', String((x as HTMLElement).dataset.k === d.k)));
      const area = sheet.querySelector('textarea')!;
      if (f.type === 'predict') area.placeholder = HINT[f.kind];
      return area.focus({ preventScroll: true });
    }
    case 'predict': {
      const s = S!, f = s.form!, item = f.type === 'predict' ? f.item : null;
      if (!draft.predict.trim()) {
        toast('先に、予想を一言書いてください。');
        return sheet.querySelector('textarea')!.focus({ preventScroll: true });
      }
      return void write(() => journal.predict(shown!.repo.id, { at: { path: s.path, line: s.line }, target: item?.symbol ?? '', name: item?.name ?? s.name, kind: f.kind as PredictionKind, body: draft.predict, confidence: d.k as Confidence })).then((ok) => {
        if (!ok) return;
        draft.predict = '';
        picking = false;
        drawPred();
        const p = item && !item.here && item.defs.length === 1 ? item.defs[0]! : null;
        if (p) return openSection(s.row, { ...p, title: p.scope || s.name });
        closeSheet();
      });
    }
    case 'note': {
      const s = S!;
      return void write(() => journal.note(shown!.repo.id, { at: { path: s.path, line: s.line }, target: s.def?.items[0]?.symbol ?? '', kind: s.form!.kind as NoteKind, body: draft.note })).then((ok) => {
        if (!ok) return;
        draft.note = '';
        closeSheet();
        toast('メモを残しました。');
      });
    }
    case 'predOpen': {
      const p = journal.active!;
      closeSheet();
      panel = true;
      return put(`${head('答え合わせ待ちの予想')}${predictionHTML(p, '', false)}<div class="btns"><button class="btn" data-act="predGo">予想した行へ</button><button class="btn" data-act="predPark">後回しにする</button><button class="btn" data-act="predDrop">取り下げる</button></div>`);
    }
    case 'predGo': return void toPrediction(journal.active!);
    case 'predPark': return void write(() => journal.park(journal.active!, true)).then((ok) => { if (ok) { closeSheet(); toast('後回しにしました。「記録」の「未判定」から戻せます。'); } });
    case 'predDrop': return void write(() => journal.judge(journal.active!, 'dropped', null)).then((ok) => { if (ok) closeSheet(); });
    case 'pickStart':
      closeSheet();
      picking = true;
      drawPred();
      // コードを開いていないか、別のリポジトリなら、予想した行へ行く
      if (shown?.repo.id !== journal.active!.at.repo) void toPrediction(journal.active!);
      return;
    case 'pickStop':
      picking = false;
      return drawPred();
    case 'verdict': {
      if (d.k === 'hit') return void judge('hit');
      sheet.querySelectorAll('[data-act=verdict]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      sheet.querySelector<HTMLElement>('.why')!.hidden = false;
      return sheet.querySelector('textarea')!.focus({ preventScroll: true });
    }
    case 'judge': return void judge(sheet.querySelector<HTMLElement>('[data-act=verdict][aria-pressed=true]')!.dataset.k as Verdict);
    case 'resume': return void write(() => journal.park(findPrediction(Number(d.id)), false)).then((ok) => { if (ok) { closeSheet(); void toPrediction(journal.active!); } });
    case 'resolve': return void write(() => journal.resolve(findNote(Number(d.id)))).then(redraw);
    case 'noteDel':
      // 消すと戻せないので、もう一度押してもらう
      if (!d.sure) {
        d.sure = '1';
        b.classList.add('danger');
        b.textContent = '本当に消す';
        return;
      }
      return void write(() => journal.remove(findNote(Number(d.id)))).then(redraw);
    case 'refsBack':
      S!.form = undefined;
      S!.refs = undefined;
      return drawSheet(true);
  }
}
async function judge(v: Verdict) {
  const lesson = v === 'hit' ? '' : draft.lesson;
  if (!(await write(() => journal.judge(journal.active!, v, evidence, lesson)))) return;
  draft.lesson = '';
  evidence = null;
  closeSheet();
  toast(v === 'hit' ? '当たりとして残しました。' : '残しました。「記録」の「外れ」で見返せます。');
}
/** いま見ているリポジトリの記録から探す */
const logNow = () => {
  const slug = shown?.repo.slug ?? fromHash(location.hash).slug;
  return journal.of(repos.find((r) => r.slug === slug)?.id ?? 0);
};
const findPrediction = (id: number) => logNow().predictions.find((p) => p.id === id)!;
const findNote = (id: number) => logNow().notes.find((n) => n.id === id)!;
/** 記録を変えたあと、出しているほう（シートか一覧）を描き直す */
function redraw() {
  if (S) return drawSheet();
  const l = fromHash(location.hash);
  if (l.slug && l.log) main.innerHTML = logHTML(logNow(), l.slug, l.log);
}

main.addEventListener('input', (e) => {
  const t = e.target as HTMLInputElement;
  if (t.id === 'url') draft.url = t.value;
});
sheet.addEventListener('input', (e) => {
  const t = e.target as HTMLTextAreaElement, k = t.dataset.draft as keyof typeof draft | undefined;
  if (k) draft[k] = t.value;
});
// iPhone ではキーボードが下の要素に重なるので、そのぶん持ち上げる
const vv = window.visualViewport;
function lift() {
  const kb = vv ? Math.max(0, innerHeight - vv.height - vv.offsetTop) : 0;
  sheet.style.bottom = kb > 80 ? `${kb}px` : '';
  sheet.style.maxHeight = kb > 80 ? `${vv!.height * 0.8}px` : '';
}
vv?.addEventListener('resize', lift);
vv?.addEventListener('scroll', lift);

// document にまとめて付けると、WebKit（iPhone のブラウザ）が、ボタン以外へのタップをクリックとみなさないことがある
for (const el of [bar, main, sheet, pred]) el.addEventListener('click', onClick);
main.addEventListener('submit', (e) => {
  e.preventDefault();
  if (fromHash(location.hash).slug) return (document.activeElement as HTMLElement | null)?.blur();
  void addRepo(main.querySelector<HTMLInputElement>('#url')!.value);
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (S || panel) return closeSheet();
  picking = false;
  drawPred();
});

history.scrollRestoration = 'manual';
hist = (history.state as Hist | null) ?? hist;
history.replaceState(hist, '');
void render();
journal.start().then(drawPred, () => {});
