import { rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ingest, type Indexer } from '../src/ingest.ts';
import { createServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import type { ActiveRes, LogRes, Note, Prediction } from '../src/types.ts';
import { gitRepo, tmp } from './fixture.ts';
import { scip } from './scip-writer.ts';

const indexer: Indexer = { async index(s, out) { s.resume(); writeFileSync(out, scip([{ path: 'src/a.rs', occ: [{ range: [0, 3, 4], symbol: 'rust-analyzer cargo d 1 a().', def: true }] }])); } };
const url = gitRepo({ 'src/a.rs': 'fn a() {\n    b();\n}\n' });
const store = new Store(tmp());
let server: http.Server, base = '';
const listen = async (s: Store) => {
  server = createServer(s, tmp());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
async function api<T = any>(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<T & { status: number; error?: string }> {
  const r = await fetch(`${base}/api${p}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { ...(await r.json()), status: r.status };
}
const at = { path: 'src/a.rs', line: 2 };
const predict = (o = {}) => api<Prediction>('POST', '/repos/1/predictions', { at, kind: 'what', body: 'bを呼ぶ', confidence: 'high', target: 'x b().', name: 'b', ...o });

beforeAll(async () => {
  await ingest(store, 'demo/a', { url, indexer });
  await ingest(store, 'demo/b', { url, indexer });
  await listen(store);
});
afterAll(() => void server.close());

describe('予想', () => {
  it('場所と行の本文を付けて残る。本文は画面からではなくコミットから取る', async () => {
    const p = await predict({ at: { ...at, text: 'うそ' } });
    expect(p).toMatchObject({ status: 200, name: 'b', at: { repo: 1, path: 'src/a.rs', line: 2, text: 'b();' }, kind: 'what', confidence: 'high', verdict: null, parked: false });
    expect((await api<ActiveRes>('GET', '/active')).active).toMatchObject({ id: p.id });
  });

  it('根拠の行がないと、当たり外れを付けられない。付けたら変えられない', async () => {
    const p = await predict();
    for (const verdict of ['hit', 'partial', 'miss']) expect(await api('PATCH', `/predictions/${p.id}`, { verdict })).toMatchObject({ status: 400, error: '根拠の行を選んでください' });
    expect(await api('PATCH', `/predictions/${p.id}`, { verdict: 'miss', evidence: { path: 'src/a.rs', line: 99 } })).toMatchObject({ status: 404 });
    expect(await api('PATCH', `/predictions/${p.id}`, { verdict: 'miss', evidence: { path: 'src/a.rs', line: 1 }, lesson: ' 逆だった ' })).toMatchObject({ verdict: 'miss', lesson: '逆だった', evidence: { line: 1, text: 'fn a() {' } });
    expect(await api('PATCH', `/predictions/${p.id}`, { verdict: 'hit', evidence: at })).toMatchObject({ status: 409 });
    expect((await api<ActiveRes>('GET', '/active')).active).toBeNull();
    // 画面を通さなくても、DB が守る
    expect(() => store.db.prepare("UPDATE prediction SET evidence_id = NULL WHERE id = ?").run(p.id)).toThrow(/CHECK/);
  });

  it('答え合わせを待つ予想は1つだけ。新しく始めると前のものは後回しになり、あとで戻せる', async () => {
    const a = await predict(), b = await predict({ body: '2つめ' });
    const log = await api<LogRes>('GET', '/repos/1/log');
    expect(log.predictions.filter((p) => !p.verdict && !p.parked).map((p) => p.id)).toEqual([b.id]);
    expect(await api('PATCH', `/predictions/${a.id}`, { parked: false })).toMatchObject({ parked: false });
    expect((await api<ActiveRes>('GET', '/active')).active).toMatchObject({ id: a.id });
    expect(await api('PATCH', `/predictions/${b.id}`, { verdict: 'dropped' })).toMatchObject({ verdict: 'dropped', evidence: null });
    expect(await api('PATCH', `/predictions/${a.id}`, { parked: true })).toMatchObject({ parked: true });
  });

  it('足りない内容や長すぎる内容は、理由を付けて断る', async () => {
    expect(await predict({ body: '  ' })).toMatchObject({ status: 400, error: '予想を書いてください' });
    expect(await predict({ confidence: 'x' })).toMatchObject({ status: 400, error: '自信を選んでください' });
    expect(await predict({ body: 'あ'.repeat(2001) })).toMatchObject({ status: 400 });
    expect(await predict({ body: 'あ'.repeat(20_000) })).toMatchObject({ status: 400 });
    expect(await predict({ at: { path: '../x', line: 1 } })).toMatchObject({ status: 404 });
    expect(await predict({ at: null })).toMatchObject({ status: 400 });
  });
});

describe('メモ', () => {
  it('残す、解決する、消す。ほかのリポジトリには出ない', async () => {
    const n = await api<Note>('POST', '/repos/1/notes', { at, kind: 'question', body: 'なぜ？' });
    expect(n).toMatchObject({ kind: 'question', body: 'なぜ？', resolved: false, at: { text: 'b();' } });
    expect(await api('PATCH', `/notes/${n.id}`, { resolved: true })).toMatchObject({ resolved: true });
    expect((await api<LogRes>('GET', '/repos/2/log')).notes).toEqual([]);
    expect(await api('DELETE', `/notes/${n.id}`, {})).toMatchObject({ status: 200 });
    expect((await api<LogRes>('GET', '/repos/1/log')).notes).toEqual([]);
    expect(await api('DELETE', `/notes/${n.id}`, {})).toMatchObject({ status: 404 });
  });
});

describe('守り', () => {
  it('ほかのサイトからの書き込みと、知らない名前でのアクセスを断る', async () => {
    const body = { at, kind: 'got', body: '' }, before = (await api<LogRes>('GET', '/repos/1/log')).notes.length;
    expect(await api('POST', '/repos/1/notes', body, { origin: 'https://evil.example' })).toMatchObject({ status: 403 });
    expect(await api('POST', '/repos/1/notes', body, { origin: 'null' })).toMatchObject({ status: 403 });
    expect((await fetch(`${base}/api/repos/1/notes`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body) })).status).toBe(403);
    const get = (host: string) => new Promise<number>((ok) => http.get(`${base}/api/repos`, { headers: { host } }, (r) => { r.resume(); ok(r.statusCode!); }));
    expect(await get('evil.example')).toBe(403);
    expect(await get('localhost.evil.example:80')).toBe(403);
    for (const h of ['localhost:1', 'mac.tail1234.ts.net', 'mac', '100.64.0.1:8790']) expect(await get(h), h).toBe(200);
    expect((await api<LogRes>('GET', '/repos/1/log')).notes).toHaveLength(before);
    // tailscale serve 越し
    expect(await api('POST', '/repos/1/notes', body, { origin: 'https://mac.tail1234.ts.net', 'x-forwarded-host': 'mac.tail1234.ts.net' })).toMatchObject({ status: 200 });
  });
});

describe('消えないこと', () => {
  it('サーバーを再起動しても、索引を消して作り直しても、予想とメモが残る', async () => {
    const before = await api<LogRes>('GET', '/repos/1/log');
    expect(before.predictions.length).toBeGreaterThan(2);
    expect(before.notes.length).toBe(1);
    server.close();
    rmSync(`${store.dataDir}/index`, { recursive: true });
    store.close();
    const again = new Store(store.dataDir);
    expect((await ingest(again, 'demo/a', { url, indexer, force: true })).row.status).toBe('ready');
    await listen(again);
    expect(await api<LogRes>('GET', '/repos/1/log')).toEqual(before);
  });

  it('前の版のデータベースを、中身を残したまま上げられる', () => {
    const dir = tmp(), s = new Store(dir);
    s.start('demo/old');
    s.db.exec('DROP TABLE note; DROP TABLE prediction; DROP TABLE anchor; DROP TABLE position; DROP TABLE job; PRAGMA user_version = 1');
    s.close();
    const t = new Store(dir);
    expect(t.list()).toMatchObject([{ slug: 'demo/old' }]);
    expect(t.db.prepare('SELECT count(*) AS n FROM prediction').get()).toEqual({ n: 0 });
  });
});
