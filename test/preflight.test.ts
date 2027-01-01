import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { Sandbox } from '../src/sandbox.ts';
import { tmp } from './fixture.ts';

const PATH = process.env.PATH;
afterEach(() => void (process.env.PATH = PATH));

/** 決めた答えを返す偽の docker を置き、呼ばれた順を記録する */
function fakeDocker(version: string, image: string) {
  const dir = tmp(), log = path.join(dir, 'log');
  writeFileSync(log, '');
  writeFileSync(path.join(dir, 'docker'), `#!/bin/sh\necho "$1" >> '${log}'\ncase "$1" in version) ${version} ;; image) ${image} ;; *) exit 9 ;; esac\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${PATH}`;
  return () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
}
const index = () => new Sandbox().index(Readable.from(['']), path.join(tmp(), 'x'));

describe('始める前の確認', () => {
  it('古い Docker では、ネットワークやボリュームを作る前に、必要な版を伝えて止まる', async () => {
    const calls = fakeDocker('echo 27.5.1', 'echo sha256:1');
    await expect(index()).rejects.toMatchObject({ message: expect.stringMatching(/Docker 28 以降が必要です（いまは 27\.5\.1）/) });
    expect(calls()).not.toContain('create');
    expect(calls().filter((c) => c === 'run')).toEqual([]);
  });

  it('Docker が止まっている、イメージがない、docker がない、を区別して伝える', async () => {
    fakeDocker('echo "Cannot connect" >&2; exit 1', 'exit 1');
    await expect(index()).rejects.toMatchObject({ message: expect.stringContaining('Docker につながりません'), detail: expect.stringContaining('Cannot connect') });
    process.env.PATH = PATH;
    fakeDocker('echo 29.1.0', 'exit 1');
    await expect(index()).rejects.toMatchObject({ message: expect.stringContaining('npm run image') });
    process.env.PATH = tmp();
    await expect(index()).rejects.toMatchObject({ message: 'docker コマンドが見つかりません' });
  });

  it('条件を満たせば先へ進む', async () => {
    const calls = fakeDocker('echo 28.0.0', 'echo sha256:1');
    await expect(index()).rejects.toMatchObject({ message: '依存を取得できませんでした' });
    expect(calls().slice(0, 3)).toEqual(['version', 'image', 'volume']);
  });
});
