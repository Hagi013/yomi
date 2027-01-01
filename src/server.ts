import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { NotFound, Reader, Unreadable } from './reader.ts';
import type { RepoRow, Store } from './store.ts';
import type { RepoRes, TreeRes } from './types.ts';

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const HEADERS = {
  'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

class BadRequest extends Error {}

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

export function createServer(store: Store, distDir: string): http.Server {
  const files = loadStatic(distDir);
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

  const res = (r: RepoRow): RepoRes => ({ id: r.id, slug: r.slug, sha: r.sha, status: r.status, error: r.error });

  async function api(p: string, q: URLSearchParams): Promise<unknown> {
    if (p === '/api/repos') return store.list().map(res);
    const m = /^\/api\/repos\/(\d{1,9})(?:\/(tree|file|code|def|refs))?$/.exec(p);
    const row = m && store.list().find((r) => r.id === Number(m[1]));
    if (!row) throw new NotFound('見つかりません');
    if (!m[2]) return res(row);
    if (!row.sha || row.status === 'failed') throw new NotFound('まだ取り込めていません');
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
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain', 'method not allowed', { allow: 'GET, HEAD' });
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname.startsWith('/api/')) return json(200, await api(url.pathname, url.searchParams));
      const f = files.get(url.pathname === '/' ? '/index.html' : url.pathname);
      if (f) return send(200, f.type, f.body, url.pathname.startsWith('/assets/') ? { 'cache-control': 'public, max-age=31536000, immutable' } : {});
      return send(404, 'text/plain; charset=utf-8', files.size ? '見つかりません' : '画面がまだありません。npm run build を実行してください');
    } catch (e) {
      if (e instanceof BadRequest) return json(400, { error: e.message });
      if (e instanceof NotFound) return json(404, { error: e.message });
      if (e instanceof Unreadable) return json(422, { error: e.message });
      console.error(e);
      return json(500, { error: 'サーバーで問題が起きました' });
    }
  });
}
