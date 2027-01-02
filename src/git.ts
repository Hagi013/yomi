import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { run, RunError } from './run.ts';

export class BadSlug extends Error {}
/** owner/repo か GitHub の URL から、owner/repo を取り出す */
export function parseSlug(input: string): string {
  const s = input.trim().replace(/^https:\/\/github\.com\//, '').replace(/[?#].*$/, '');
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?:\/.*)?$/.exec(s);
  if (!m || /^\.+$/.test(m[2]!)) throw new BadSlug('GitHub のリポジトリの URL か owner/repo を指定してください');
  return `${m[1]}/${m[2]}`.toLowerCase();
}

/** 取り込むリポジトリの中身や、自分の認証情報を使わせない設定 */
const SAFE = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'credential.helper=',
  '-c', 'protocol.ext.allow=never',
  '-c', 'transfer.fsckObjects=true',
  '-c', 'core.quotePath=false',
];

export type TreeEntry = { path: string; size: number };

/** 1つのコミットだけを持つ bare リポジトリ。表示するコードは、必ずここから読む */
export class Repo {
  constructor(readonly dir: string) {}

  /** 既定ブランチの先頭を取ってくる。取得済みなら、同じコミットのまま使う */
  static async clone(dir: string, url: string): Promise<Repo> {
    const r = new Repo(dir);
    if (existsSync(path.join(dir, 'yomi-ok'))) return r;
    await rm(dir, { recursive: true, force: true });
    await mkdir(path.dirname(dir), { recursive: true });
    await run('git', [...SAFE, 'clone', '--quiet', '--bare', '--depth=1', '--single-branch', '--no-tags', '--', url, dir], {
      timeoutMs: 10 * 60_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
    });
    // .gitattributes の export-ignore や改行の変換が効くと、索引と表示がずれる
    await mkdir(path.join(dir, 'info'), { recursive: true });
    await writeFile(path.join(dir, 'info', 'attributes'), '* -export-ignore -export-subst -text -eol -ident -filter -working-tree-encoding\n');
    await writeFile(path.join(dir, 'yomi-ok'), '');
    return r;
  }

  private git(args: string[], maxBytes?: number) {
    return run('git', [...SAFE, '-C', this.dir, ...args], { maxBytes, timeoutMs: 60_000 });
  }

  async head(): Promise<string> {
    return (await this.git(['rev-parse', 'HEAD'])).toString().trim();
  }

  /** 通常のファイルだけ（シンボリックリンクやサブモジュールは含めない） */
  async tree(sha: string): Promise<TreeEntry[]> {
    const out = (await this.git(['ls-tree', '-r', '-l', '-z', sha])).toString('utf8');
    const r: TreeEntry[] = [];
    for (const row of out.split('\0')) {
      const m = /^100\d{3} blob [0-9a-f]+\s+(\d+)\t([\s\S]+)$/.exec(row);
      if (m) r.push({ size: Number(m[1]), path: m[2]! });
    }
    return r;
  }

  show(sha: string, file: string): Promise<Buffer> {
    return this.git(['cat-file', 'blob', `${sha}:${file}`], 20_000_000);
  }

  /** 文字の一致で探す。word なら単語として一致するものだけ */
  async grep(sha: string, text: string, o: { word?: boolean; ignoreCase?: boolean } = {}): Promise<{ path: string; line: number; text: string }[]> {
    let out: Buffer;
    try {
      out = await run('git', [...SAFE, '-C', this.dir, 'grep', '-n', '-z', '-I', '-F', '--no-color', ...(o.word ? ['-w'] : []), ...(o.ignoreCase ? ['-i'] : []), '-e', text, sha], { maxBytes: 20_000_000, timeoutMs: 20_000 });
    } catch (e) {
      // 見つからないときの終了コードは 1
      if (e instanceof RunError && e.reason === 'exit' && e.code === 1) return [];
      throw e;
    }
    const r: { path: string; line: number; text: string }[] = [];
    for (const row of out.toString('utf8').split('\n')) {
      const m = /^[0-9a-f]{40,64}:([^\0]+)\0(\d+)[\0:]([\s\S]*)$/.exec(row);
      // 1行に固めたファイルは、探しても読めないので外す
      if (m && m[3]!.length <= 1000) r.push({ path: m[1]!, line: Number(m[2]), text: m[3]! });
    }
    return r;
  }

  /** コミットの中身を tar で流す */
  archive(sha: string): Readable {
    const p = spawn('git', [...SAFE, '-C', this.dir, 'archive', '--format=tar', sha], { stdio: ['ignore', 'pipe', 'ignore'] });
    // 子プロセスの stdout をそのまま返すと、読み始める前に終わったときに、Node が中身を捨ててしまう
    const out = new PassThrough();
    p.stdout.pipe(out, { end: false });
    p.on('error', (e) => out.destroy(e));
    p.on('close', (code) => {
      if (code) out.destroy(new Error(`git archive が失敗しました（終了コード ${code}）`));
      else out.end();
    });
    out.on('close', () => p.kill());
    return out;
  }
}
