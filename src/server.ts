import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { Conflict, Invalid, Log, Missing } from './log.ts';
import { NotFound, Reader, Unreadable } from './reader.ts';
import type { RepoRow, Store } from './store.ts';
import { BadSlug, parseSlug } from './git.ts';
import { NOT_RUST } from './ingest.ts';
import type { Queue } from './jobs.ts';
import { RunError } from './run.ts';
import type { ActiveRes, Anchor, LogRes, RepoRes, SearchRes, SearchType, TreeRes } from './types.ts';

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const HEADERS = {
  'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

class BadRequest extends Error {}
class Forbidden extends Error {}

const MAX_BODY = 20_000;

/**
 * ほかのサイトを開いているブラウザから、勝手に書き込まれないようにする。
 * - Host：自分のもの（localhost、IP、Tailscale の名前、YOMI_HOSTS）だけを受ける。よその名前で自分を指させる手口を防ぐ
 * - JSON だけを受ける。よそのサイトからは、許しなしに JSON を送れない
 * - Origin があれば、開いている画面と同じであること
 */
const HOSTS = new Set((process.env.YOMI_HOSTS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
function knownHost(host: string | undefined): boolean {
  const h = (host ?? '').toLowerCase().replace(/:\d+$/, '');
  return !h.includes('.') || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.endsWith('.ts.net') || HOSTS.has(h);
}
function guardWrite(req: http.IncomingMessage) {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new Forbidden('JSON で送ってください');
  const o = req.headers.origin;
  if (!o) return;
  let host = '';
  try {
    host = new URL(o).host;
  } catch {}
  const mine = [req.headers.host, req.headers['x-forwarded-host']].map((h) => String(h ?? '').toLowerCase());
  if (!host || !mine.includes(host)) throw new Forbidden('ほかのサイトからは書き込めません');
}
async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const b of req as AsyncIterable<Buffer>) {
    if ((n += b.length) > MAX_BODY) throw new BadRequest('長すぎます');
    parts.push(b);
  }
  try {
    const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {}
  throw new BadRequest('送られた内容を読めません');
}

/** 画面のファイルは起動時に読み込む。リクエストのパスでファイルを探さない */
function loadStatic(dir: string): Map<string, { type: string; body: Buffer }> {
  const m = new Map<string, { type: string; body: Buffer }>();
  if (!existsSync(dir)) return m;
  for (const f of readdirSync(dir, { recursive: true }) as string[]) {
    const full = path.join(dir, f);
    if (statSync(full).isFile()) m.set(`/${f.split(path.sep).join('/')}`, { type: TYPES[path.extname(f)] ?? 'application/octet-stream', body: readFileSync(full) });
  }
  return m;
}

export function createServer(store: Store, distDir: string, { version = 'dev', queue }: { version?: string; queue?: Queue } = {}): http.Server {
  const files = loadStatic(distDir), log = new Log(store.db);
  const readers = new Map<string, Reader>();

  /** 索引を作り直したら（状態か更新時刻が変わったら）開き直す */
  const reader = (row: RepoRow): Reader => {
    const f = store.indexFile(row);
    const key = `${row.sha}:${row.status}:${existsSync(f) ? statSync(f).mtimeMs : ''}`;
    const old = readers.get(String(row.id)) as (Reader & { key?: string }) | undefined;
    if (old?.key === key) return old;
    const r = Object.assign(Reader.open(store, row), { key });
    readers.set(String(row.id), r);
    old?.close();
    return r;
  };

  const res = (r: RepoRow, jobs = store.jobs()): RepoRes => {
    const j = jobs.find((x) => x.slug === r.slug), moving = r.status === 'cloning' || r.status === 'fetching' || r.status === 'indexing';
    const retry = !j && r.status !== 'ready' && r.error !== NOT_RUST;
    return { id: r.id, slug: r.slug, sha: r.sha, status: r.status, error: r.error, job: j ? (j.running ? 'run' : 'wait') : moving ? 'stopped' : null, retry, resume: log.position(r.id), ...log.counts(r.id) };
  };
  const all = () => {
    const jobs = store.jobs();
    return store.list().map((r) => res(r, jobs));
  };

  const repo = (id: number): RepoRow => {
    const row = store.list().find((r) => r.id === id);
    if (!row) throw new NotFound('見つかりません');
    if (!row.sha || row.status === 'failed') throw new NotFound('まだ取り込めていません');
    return row;
  };
  const anchor = (id: number, v: unknown): Promise<Anchor> => {
    const a = v as { path?: unknown; line?: unknown } | null;
    if (!a || typeof a.path !== 'string' || !Number.isInteger(a.line)) throw new BadRequest('場所が正しくありません');
    return reader(repo(id)).anchor(a.path, a.line as number);
  };

  /** 取り込みを頼む。予想とメモ、読んでいる所を書く */
  async function write(method: string, p: string, b: Record<string, unknown>): Promise<unknown> {
    if (p === '/api/repos' && method === 'POST' && queue) {
      if (typeof b.url !== 'string' || b.url.length > 500) throw new BadRequest('URL を指定してください');
      return res(queue.add(parseSlug(b.url)));
    }
    const pos = /^\/api\/repos\/(\d{1,9})\/position$/.exec(p);
    if (pos && method === 'POST') {
      const at = await anchor(Number(pos[1]), b);
      log.setPosition(at, await reader(repo(at.repo)).labelAt(at.path, at.line));
      return {};
    }
    const add = /^\/api\/repos\/(\d{1,9})\/(predictions|notes)$/.exec(p);
    if (add && method === 'POST') {
      const at = await anchor(Number(add[1]), b.at);
      const v = { kind: b.kind, body: b.body, confidence: b.confidence, target: b.target, name: b.name };
      return add[2] === 'notes' ? log.addNote(at, v) : log.predict(at, v);
    }
    const one = /^\/api\/(predictions|notes)\/(\d{1,9})$/.exec(p), id = Number(one?.[2]);
    if (one?.[1] === 'predictions' && method === 'PATCH') {
      if (typeof b.parked === 'boolean') return log.park(id, b.parked);
      const at = log.prediction(id).at;
      return log.judge(id, { verdict: b.verdict, lesson: b.lesson }, b.evidence ? await anchor(at.repo, b.evidence) : null);
    }
    if (one?.[1] === 'notes' && method === 'PATCH' && typeof b.resolved === 'boolean') return log.resolve(id, b.resolved);
    if (one?.[1] === 'notes' && method === 'DELETE') return log.removeNote(id), {};
    throw new NotFound('見つかりません');
  }

  async function api(p: string, q: URLSearchParams): Promise<unknown> {
    if (p === '/api/repos') return all();
    // デプロイのときに、新しい版が画面もデータも読めているかを確かめる
    if (p === '/api/health') return { ok: files.has('/index.html') && store.list().length >= 0, version };
    if (p === '/api/active') return { active: log.active() } satisfies ActiveRes;
    const m = /^\/api\/repos\/(\d{1,9})(?:\/(tree|file|code|def|refs|search|log))?$/.exec(p);
    const row = m && store.list().find((r) => r.id === Number(m[1]));
    if (!row) throw new NotFound('見つかりません');
    if (!m[2]) return res(row);
    if (m[2] === 'log') return log.entries(row.id) satisfies LogRes;
    repo(row.id);
    const str = (k: string) => {
      const v = q.get(k);
      if (!v || v.length > 4000) throw new BadRequest(`${k} を指定してください`);
      return v;
    };
    const int = (k: string, min: number, def?: number) => {
      const v = q.get(k) ?? (def === undefined ? '' : String(def));
      if (!/^\d{1,9}$/.test(v) || Number(v) < min) throw new BadRequest(`${k} が正しくありません`);
      return Number(v);
    };
    const r = reader(row);
    switch (m[2]) {
      case 'tree': return { files: [...(await r.tree()).keys()] } satisfies TreeRes;
      case 'file': return r.file(str('path'));
      case 'code': return r.code(str('path'), int('from', 1), int('to', 1));
      case 'def': return r.def(str('path'), int('line', 1), int('col', 0));
      case 'search': {
        const type = str('type'), text = str('q');
        if (!['symbol', 'file', 'text'].includes(type)) throw new BadRequest('type が正しくありません');
        if (text.length > 200 || /[\0\n\r]/.test(text)) throw new BadRequest('探す言葉が長すぎます');
        try {
          return (await r.search(type as SearchType, text)) satisfies SearchRes;
        } catch (e) {
          if (e instanceof RunError && (e.reason === 'too_big' || e.reason === 'timeout')) throw new BadRequest('多すぎて探しきれません。もう少し長い言葉にしてください');
          throw e;
        }
      }
      default: return r.refs(str('symbol'), q.get('near') ?? '', int('cursor', 0, 0));
    }
  }

  return http.createServer(async (req, out) => {
    const send = (code: number, type: string, body: Buffer | string, extra: http.OutgoingHttpHeaders = {}) => {
      let b = Buffer.from(body);
      const zip = b.length > 1000 && /\bgzip\b/.test(String(req.headers['accept-encoding'])) && !/png/.test(type);
      if (zip) b = gzipSync(b, { level: 5 });
      out.writeHead(code, { ...HEADERS, 'content-type': type, 'content-length': b.length, 'cache-control': 'no-cache', vary: 'accept-encoding', ...(zip ? { 'content-encoding': 'gzip' } : {}), ...extra });
      out.end(req.method === 'HEAD' ? undefined : b);
    };
    const json = (code: number, v: unknown) => send(code, 'application/json; charset=utf-8', JSON.stringify(v), { 'cache-control': 'no-store' });
    try {
      if (!knownHost(req.headers.host)) throw new Forbidden('この名前では開けません。YOMI_HOSTS に足してください');
      const url = new URL(req.url ?? '/', 'http://localhost'), method = req.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        if (!url.pathname.startsWith('/api/') || !['POST', 'PATCH', 'DELETE'].includes(method)) return send(405, 'text/plain', 'method not allowed', { allow: 'GET, HEAD' });
        guardWrite(req);
        return json(200, await write(method, url.pathname, await readJson(req)));
      }
      if (url.pathname.startsWith('/api/')) return json(200, await api(url.pathname, url.searchParams));
      const f = files.get(url.pathname === '/' ? '/index.html' : url.pathname);
      if (f) return send(200, f.type, f.body, url.pathname.startsWith('/assets/') ? { 'cache-control': 'public, max-age=31536000, immutable' } : {});
      return send(404, 'text/plain; charset=utf-8', files.size ? '見つかりません' : '画面がまだありません。npm run build を実行してください');
    } catch (e) {
      if (e instanceof BadRequest || e instanceof Invalid || e instanceof BadSlug) return json(400, { error: e.message });
      if (e instanceof Forbidden) return json(403, { error: e.message });
      if (e instanceof Conflict) return json(409, { error: e.message });
      if (e instanceof NotFound || e instanceof Missing) return json(404, { error: e.message });
      if (e instanceof Unreadable) return json(422, { error: e.message });
      console.error(e);
      return json(500, { error: 'サーバーで問題が起きました' });
    }
  });
}
