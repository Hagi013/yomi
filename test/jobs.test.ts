import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Jobs } from '../src/jobs.ts';
import { createServer } from '../src/server.ts';
import { Busy, Store } from '../src/store.ts';
import type { RepoRes } from '../src/types.ts';
import { gitRepo, tmp } from './fixture.ts';

/*
 * 本物の cli.ts を別プロセスで動かす。GitHub の代わりに手元の git を、Docker の代わりに、
 * 索引作りが終わらない（HANG があるとき）か、すぐ失敗する偽物を使う。
 */
const ROOT = path.resolve(import.meta.dirname, '..');
const hub = tmp(), bin = tmp(), hang = path.join(bin, 'HANG'), seen = path.join(bin, 'log');
const env = { ...process.env };
beforeAll(() => {
  const put = (slug: string, files: Record<string, string>) => {
    mkdirSync(path.join(hub, path.dirname(slug)), { recursive: true });
    renameSync(new URL(gitRepo(files)).pathname, path.join(hub, slug));
  };
  put('demo/rust.git', { 'Cargo.toml': '', 'src/lib.rs': 'fn a() {}\n' });
  put('demo/text.git', { 'README.md': 'x\n' });
  writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "$*" >> ${seen}\ncase "$1" in version) echo 29.0.0;; run) if [ -e ${hang} ]; then exec sleep 60; fi; exit 1;; esac\n`);
  chmodSync(path.join(bin, 'docker'), 0o755);
  Object.assign(process.env, { PATH: `${bin}:${env.PATH}`, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${hub}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/' });
});
afterAll(() => { process.env = env; });

const until = async <T>(f: () => T | undefined | false | null): Promise<T> => {
  for (let i = 0; i < 300; i++) {
    const v = f();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('待っても終わらない');
};
const slow = (on: boolean) => { if (on) writeFileSync(hang, ''); else if (existsSync(hang)) renameSync(hang, `${hang}.off`); };
const working = (s: Store) => until(() => s.find('demo/rust')?.status === 'fetching' && s.jobs().find((j) => j.slug === 'demo/rust' && j.running) && readFileSync(seen, 'utf8').includes('run'));

describe('画面から頼む取り込み', { timeout: 40_000 }, () => {
  it('URL を受け取り、1つずつ最後まで進める。同じものは二度頼めない', async () => {
    slow(false);
    const s = new Store(tmp()), jobs = new Jobs(s, ROOT), server = createServer(s, tmp(), { queue: jobs });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/repos`;
    const post = async (url: unknown, h: Record<string, string> = {}) => {
      const r = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify({ url }) });
      return { code: r.status, ...((await r.json()) as RepoRes) };
    };
    expect(await post('https://github.com/demo/text')).toMatchObject({ code: 200, slug: 'demo/text', status: 'cloning' });
    expect(await post('demo/rust')).toMatchObject({ code: 200, job: 'wait' });
    expect(await post('demo/none')).toMatchObject({ code: 200 });
    expect(await post('Demo/Rust')).toMatchObject({ code: 200, id: 2 });
    for (const bad of ['', 'https://example.com/a/b', '--upload-pack=x/y', 3]) expect((await post(bad)).code).toBe(400);
    expect((await post('demo/evil', { origin: 'https://evil.example' })).code).toBe(403);
    await until(() => !s.jobs().length);
    expect(((await (await fetch(base)).json()) as RepoRes[]).map((r) => [r.slug, r.status, r.job, r.error?.slice(0, 12)])).toEqual([
      ['demo/text', 'fallback', null, '直下に Cargo.to'.slice(0, 12)], ['demo/rust', 'fallback', null, '依存を取得できませんでした'.slice(0, 12)], ['demo/none', 'failed', null, 'リポジトリを取得できませ'],
    ]);
    server.close();
    await jobs.stop();
    s.close();
  });

  it('途中で止めると、コンテナを片付けてから終わり、次に起動したときに続きをやる', async () => {
    slow(true);
    const s = new Store(tmp()), one = new Jobs(s, ROOT);
    writeFileSync(seen, '');
    one.add('demo/rust');
    await working(s);
    const t = Date.now();
    await one.stop();
    expect(Date.now() - t).toBeLessThan(5000);
    expect(readFileSync(seen, 'utf8')).toMatch(/volume rm -f yomi-/);
    expect(s.jobs()).toMatchObject([{ slug: 'demo/rust', running: false, tries: 0 }]);
    slow(false);
    const two = new Jobs(s, ROOT);
    two.pump();
    await until(() => !s.jobs().length);
    expect(s.find('demo/rust')).toMatchObject({ status: 'fallback', error: '依存を取得できませんでした' });
    await two.stop();
    s.close();
  });

  it('いきなり落ちてもやり直し、3回続いたらあきらめる。動いている間は、ほかから始められない', async () => {
    slow(true);
    const s = new Store(tmp()), jobs = new Jobs(s, ROOT);
    writeFileSync(seen, '');
    jobs.add('demo/rust');
    const pids = new Set<number>();
    for (let i = 0; i < 3; i++) {
      const j = await until(() => s.jobs().find((x) => x.running && !pids.has(x.pid!)));
      pids.add(j.pid!);
      if (!i) expect(() => s.claim('demo/rust', false)).toThrow(Busy);
      process.kill(j.pid!, 'SIGKILL');
    }
    await until(() => !s.jobs().length);
    expect(s.find('demo/rust')!.error).toContain('何度も途中で止まりました');
    for (const p of pids) expect(readFileSync(seen, 'utf8')).toContain(`ps -aq --filter label=dev.yomi.job=${p}`);
    await jobs.stop();
    s.close();
  });
});
