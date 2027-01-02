import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export type Status = 'cloning' | 'fetching' | 'indexing' | 'ready' | 'fallback' | 'failed';
export type RepoRow = { id: number; slug: string; sha: string; status: Status; error: string | null; created_at: string };

const MIGRATIONS = [
  `CREATE TABLE repo (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL,
    sha TEXT NOT NULL,             -- 取ってくるまでは空
    status TEXT NOT NULL CHECK (status IN ('cloning','fetching','indexing','ready','fallback','failed')),
    error TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (slug, sha)
  )`,
  `-- コードの1か所。あとでコミットを更新しても付け直せるよう、行の本文も持つ
  CREATE TABLE anchor (
    id INTEGER PRIMARY KEY,
    repo_id INTEGER NOT NULL REFERENCES repo(id),
    path TEXT NOT NULL,
    line INTEGER NOT NULL,
    symbol_key TEXT,
    line_text TEXT NOT NULL
  );
  CREATE INDEX anchor_repo ON anchor(repo_id);
  CREATE TABLE prediction (
    id INTEGER PRIMARY KEY,
    anchor_id INTEGER NOT NULL REFERENCES anchor(id),
    target_key TEXT,               -- 予想の対象にしたシンボル
    target_name TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK (kind IN ('what','why','break')),
    body TEXT NOT NULL,
    confidence TEXT NOT NULL CHECK (confidence IN ('high','mid','low')),
    parked INTEGER NOT NULL DEFAULT 0,  -- 後回しにした
    verdict TEXT CHECK (verdict IN ('hit','partial','miss','dropped')),
    evidence_id INTEGER REFERENCES anchor(id),
    lesson TEXT,                   -- 外れた理由
    created_at TEXT NOT NULL,
    judged_at TEXT,
    CHECK (verdict IS NULL OR verdict = 'dropped' OR evidence_id IS NOT NULL)
  );
  -- 答え合わせを待つ予想は、同時に1つだけ
  CREATE UNIQUE INDEX prediction_active ON prediction(parked) WHERE verdict IS NULL AND parked = 0;
  CREATE TABLE note (
    id INTEGER PRIMARY KEY,
    anchor_id INTEGER NOT NULL REFERENCES anchor(id),
    kind TEXT NOT NULL CHECK (kind IN ('got','question','improve')),
    body TEXT NOT NULL DEFAULT '',
    resolved_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `-- リポジトリごとの、最後に読んでいた所
  CREATE TABLE position (
    repo_id INTEGER PRIMARY KEY REFERENCES repo(id),
    path TEXT NOT NULL,
    line INTEGER NOT NULL,
    label TEXT NOT NULL,           -- いた関数など
    at TEXT NOT NULL
  );
  -- 頼まれたか、動いている取り込み。終わったら消す
  CREATE TABLE job (
    slug TEXT PRIMARY KEY,
    force INTEGER NOT NULL DEFAULT 0,
    tries INTEGER NOT NULL DEFAULT 0,
    pid INTEGER,                   -- 動かしているプロセス。待っている間は空
    beat_at TEXT,                  -- 動いていることを、ときどき書く
    created_at TEXT NOT NULL
  )`,
];

export type Job = { slug: string; force: number; tries: number; pid: number | null; beat_at: string | null; created_at: string };
export class Busy extends Error {}

/** そのプロセスがまだ動いているか。番号は使い回されるので、最近の知らせがあるかも見る */
function alive(j: Job): boolean {
  if (!j.pid || !j.beat_at || Date.now() - Date.parse(j.beat_at) > 5 * 60_000) return false;
  try {
    process.kill(j.pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 消してはいけないほうの DB。索引は別のファイルに分け、いつでも作り直せるようにする */
export class Store {
  readonly db: Database.Database;
  constructor(readonly dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new Database(path.join(dataDir, 'yomi.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    for (let v = this.db.pragma('user_version', { simple: true }) as number; v < MIGRATIONS.length; v++)
      this.db.transaction(() => {
        this.db.exec(MIGRATIONS[v]!);
        this.db.pragma(`user_version = ${v + 1}`);
      })();
  }

  repoDir = (slug: string) => path.join(this.dataDir, 'repos', `${slug}.git`);
  indexFile = (r: Pick<RepoRow, 'slug' | 'sha'>) => path.join(this.dataDir, 'index', r.slug, `${r.sha}.db`);

  list(): RepoRow[] {
    return this.db.prepare<[], RepoRow>('SELECT * FROM repo ORDER BY id').all();
  }
  find(slug: string): RepoRow | undefined {
    return this.db.prepare<[string], RepoRow>('SELECT * FROM repo WHERE slug = ? ORDER BY id DESC').get(slug);
  }
  start(slug: string): RepoRow {
    const old = this.find(slug);
    if (old) return this.set(old.id, { status: 'cloning', error: null });
    const id = this.db.prepare("INSERT INTO repo (slug, sha, status, created_at) VALUES (?, '', 'cloning', ?)").run(slug, new Date().toISOString()).lastInsertRowid;
    return this.get(Number(id));
  }
  set(id: number, v: Partial<Pick<RepoRow, 'sha' | 'status' | 'error'>>): RepoRow {
    const keys = Object.keys(v) as (keyof typeof v)[];
    this.db.prepare(`UPDATE repo SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...v, id });
    return this.get(id);
  }
  /* ───────── 取り込みの順番待ち ───────── */
  jobs(): (Job & { running: boolean })[] {
    return this.db.prepare<[], Job>('SELECT * FROM job ORDER BY created_at, slug').all().map((j) => ({ ...j, running: alive(j) }));
  }
  nextJob(): Job | undefined {
    return this.jobs().find((j) => !j.running);
  }
  /** 取り込みを頼む。もう済んでいるか、頼んであれば何もしない */
  request(slug: string): RepoRow {
    return this.db.transaction(() => {
      const row = this.find(slug), job = this.jobs().some((j) => j.slug === slug);
      if (row && (job || row.status === 'ready')) return row;
      if (!job) this.db.prepare('INSERT INTO job (slug, created_at) VALUES (?, ?)').run(slug, new Date().toISOString());
      return this.start(slug);
    })();
  }
  /** 取り込みを始める。ほかのプロセスが動かしていたら断る */
  claim(slug: string, force: boolean): void {
    this.db.transaction(() => {
      const j = this.jobs().find((x) => x.slug === slug), now = new Date().toISOString();
      if (j?.running && j.pid !== process.pid) throw new Busy(`${slug} は、いま取り込んでいます`);
      this.db
        .prepare(`INSERT INTO job (slug, force, tries, pid, beat_at, created_at) VALUES (@slug, @force, 1, @pid, @now, @now)
          ON CONFLICT (slug) DO UPDATE SET force = max(force, excluded.force), tries = tries + 1, pid = excluded.pid, beat_at = excluded.beat_at`)
        .run({ slug, force: force ? 1 : 0, pid: process.pid, now });
    }).immediate();
  }
  beat(slug: string) {
    this.db.prepare('UPDATE job SET beat_at = ? WHERE slug = ? AND pid = ?').run(new Date().toISOString(), slug, process.pid);
  }
  /** 途中で手放す。again なら、失敗した回数に数えない */
  release(slug: string, pid: number | null, again = false) {
    this.db.prepare('UPDATE job SET pid = NULL, tries = max(0, tries - ?) WHERE slug = ? AND (pid IS NULL OR pid = ?)').run(again ? 1 : 0, slug, pid);
  }
  finish(slug: string) {
    this.db.prepare('DELETE FROM job WHERE slug = ?').run(slug);
  }
  giveUp(slug: string, error: string) {
    this.finish(slug);
    const r = this.find(slug);
    if (r) this.set(r.id, { status: r.sha ? 'fallback' : 'failed', error });
  }

  private get(id: number): RepoRow {
    return this.db.prepare<[number], RepoRow>('SELECT * FROM repo WHERE id = ?').get(id)!;
  }
  close() {
    this.db.close();
  }
}
