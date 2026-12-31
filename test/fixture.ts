import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

const made: string[] = [];
afterAll(() => made.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

export function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'yomi-test-'));
  made.push(d);
  return d;
}

/** 渡したファイルを1つのコミットに入れた git リポジトリを作り、その場所を返す */
export function gitRepo(files: Record<string, string>): string {
  const dir = tmp();
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text, { mode: f.endsWith('.sh') ? 0o755 : 0o644 });
  }
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a]);
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'x');
  return `file://${dir}`;
}
