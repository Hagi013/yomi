import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { tmp } from './fixture.ts';

const children: ChildProcess[] = [];
afterEach(() => children.splice(0).forEach((c) => c.kill('SIGKILL')));

function start(data: string) {
  return watch(spawn('node', ['--import', 'tsx', 'src/main.ts'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PORT: '0', YOMI_DATA: data } }));
}
function watch(c: ChildProcess) {
  children.push(c);
  let log = '';
  const seen = (re: RegExp) =>
    new Promise<RegExpExecArray>((ok, ng) => {
      const look = () => { const m = re.exec(log); if (m) ok(m); };
      c.stdout!.on('data', (b) => { log += b; look(); });
      c.stderr!.on('data', (b) => { log += b; });
      c.on('exit', () => ng(new Error(`終わってしまった：${log}`)));
      look();
    });
  return { c, seen, exited: new Promise<number | null>((ok) => c.on('exit', ok)) };
}
const get = (port: number) =>
  new Promise<{ status: number; body: string }>((ok, ng) =>
    http.get({ port, host: '127.0.0.1', path: '/api/repos', agent: false }, (r) => {
      let body = '';
      r.on('data', (b) => (body += b)).on('end', () => ok({ status: r.statusCode!, body }));
    }).on('error', ng));

describe('止まり方と入れ替わり', { timeout: 30_000 }, () => {
  it('止めるように言われても、途中の書き込みは終えてから止まる。何もしていない相手は待たない', async () => {
    const data = tmp(), s = new Store(data);
    s.start('demo/a');
    s.close();
    const p = start(data), port = Number((await p.seen(/:(\d+)（/))[1]);
    // つないだままにする相手
    const agent = new http.Agent({ keepAlive: true });
    await new Promise<void>((ok) => http.get({ port, host: '127.0.0.1', path: '/api/repos', agent }, (r) => { r.resume(); r.on('end', ok); }));
    // 中身を送り終えていない書き込み
    const body = JSON.stringify({ resolved: true });
    const answer = new Promise<number>((ok, ng) => {
      const q = http.request({ port, host: '127.0.0.1', path: '/api/notes/1', method: 'PATCH', headers: { 'content-type': 'application/json', 'content-length': body.length } }, (r) => { r.resume(); ok(r.statusCode!); });
      q.on('error', ng);
      q.write(body.slice(0, 5));
      setTimeout(() => p.c.kill('SIGTERM'), 300);
      setTimeout(() => q.end(body.slice(5)), 900);
    });
    expect(await answer).toBe(404); // メモはないが、最後まで処理して答えている
    const t = Date.now();
    expect(await p.exited).toBe(0);
    expect(Date.now() - t).toBeLessThan(2000);
    agent.destroy();
  });

  it('待ち受けを渡されていれば、入れ替わりの間に来た通信も、次の版が答える', async () => {
    const l = net.createServer();
    await new Promise<void>((ok) => l.listen(0, '127.0.0.1', ok));
    const port = (l.address() as AddressInfo).port, fd = (l as unknown as { _handle: { fd: number } })._handle.fd;
    // systemd の役。待ち受けを3番に持ったまま、1つ目が終わったら、少し空けて2つ目を動かす
    const one = `sh -c 'echo "PID $$ "; LISTEN_FDS=1 LISTEN_PID=$$ exec node --import tsx src/main.ts'`;
    const p = watch(spawn('sh', ['-c', `${one}; echo "GAP $?"; sleep 1; ${one}`], { stdio: ['ignore', 'pipe', 'pipe', fd], env: { ...process.env, YOMI_DATA: tmp() } }));
    await new Promise((ok) => l.close(ok));
    const pid = Number((await p.seen(/PID (\d+) /))[1]);
    await p.seen(/（dev）/);
    expect((await get(port)).status).toBe(200);
    process.kill(pid, 'SIGTERM');
    await p.seen(/GAP 0/);
    // 誰も動いていない間に来た通信
    expect(await get(port)).toEqual({ status: 200, body: '[]' });
    process.kill(Number((await p.seen(/GAP[\s\S]*PID (\d+) /))[1]), 'SIGTERM');
    expect(await p.exited).toBe(0);
  });

  it('健康診断は、版と、画面があるかを答える', async () => {
    const p = start(tmp()), port = Number((await p.seen(/:(\d+)（dev）/))[1]);
    const r = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json() as { version: string };
    expect(r.version).toBe('dev');
  });

  it('写し取りは、動かしたままでき、中身が残り、上書きしない', async () => {
    const data = tmp(), s = new Store(data), out = path.join(tmp(), 'b', 'x.db');
    s.start('demo/a');
    mkdirSync(path.dirname(out));
    const run = () => new Promise<number | null>((ok) => spawn('node', ['--import', 'tsx', 'src/backup.ts', path.join(data, 'yomi.db'), out], { stdio: 'ignore' }).on('exit', ok));
    expect(await run()).toBe(0);
    const dir = tmp();
    writeFileSync(path.join(dir, 'yomi.db'), (await import('node:fs')).readFileSync(out));
    expect(new Store(dir).list()).toMatchObject([{ slug: 'demo/a' }]);
    expect(await run()).toBe(1);
  });
});
