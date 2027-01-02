import type { Database } from 'better-sqlite3';
import type { Anchor, Confidence, Note, NoteKind, Prediction, PredictionKind, Verdict } from './types.ts';

export class Invalid extends Error {}
/** いまの状態ではできない（もう判定してある、など） */
export class Conflict extends Error {}
export class Missing extends Error {}

const TEXT_MAX = 2000;
type Row = Record<string, string | number | null>;

/** 予想とメモ。コードの場所は anchor に分け、あとでコミットを更新しても付け直せるように、行の本文も持つ */
export class Log {
  constructor(private readonly db: Database) {}

  entries(repoId: number): { predictions: Prediction[]; notes: Note[] } {
    return {
      predictions: this.db.prepare<[number], Row>(`${PREDICTIONS} WHERE a.repo_id = ? ORDER BY p.id DESC`).all(repoId).map(toPrediction),
      notes: this.db.prepare<[number], Row>(`${NOTES} WHERE a.repo_id = ? ORDER BY n.id DESC`).all(repoId).map(toNote),
    };
  }

  /** 判定していない予想と、解決していない疑問の数 */
  counts(repoId: number): { open: number; questions: number } {
    return this.db
      .prepare<[number, number], { open: number; questions: number }>(
        `SELECT (SELECT count(*) FROM prediction p JOIN anchor a ON a.id = p.anchor_id WHERE a.repo_id = ? AND p.verdict IS NULL) AS open,
                (SELECT count(*) FROM note n JOIN anchor a ON a.id = n.anchor_id WHERE a.repo_id = ? AND n.kind = 'question' AND n.resolved_at IS NULL) AS questions`,
      )
      .get(repoId, repoId)!;
  }

  /** 最後に読んでいた所 */
  position(repoId: number): { path: string; line: number; label: string; at: string } | null {
    return this.db.prepare<[number], { path: string; line: number; label: string; at: string }>('SELECT path, line, label, at FROM position WHERE repo_id = ?').get(repoId) ?? null;
  }
  setPosition(at: Anchor, label: string) {
    this.db
      .prepare('INSERT INTO position (repo_id, path, line, label, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (repo_id) DO UPDATE SET path = excluded.path, line = excluded.line, label = excluded.label, at = excluded.at')
      .run(at.repo, at.path, at.line, label, now());
  }

  /** 答え合わせを待っている予想。同時に1つだけ */
  active(): Prediction | null {
    const r = this.db.prepare<[], Row>(`${PREDICTIONS} WHERE p.verdict IS NULL AND p.parked = 0`).get();
    return r ? toPrediction(r) : null;
  }

  /** 予想を始める。答え合わせを待っているものがあれば、後回しにする */
  predict(at: Anchor, v: { kind: unknown; body: unknown; confidence: unknown; target: unknown; name: unknown }): Prediction {
    const kind = oneOf<PredictionKind>(v.kind, ['what', 'why', 'break'], '予想の種類');
    const confidence = oneOf<Confidence>(v.confidence, ['high', 'mid', 'low'], '自信');
    const body = text(v.body, '予想', true), target = text(v.target, '名前'), name = text(v.name, '名前');
    return this.db.transaction(() => {
      this.db.prepare('UPDATE prediction SET parked = 1 WHERE verdict IS NULL AND parked = 0').run();
      const id = this.db
        .prepare('INSERT INTO prediction (anchor_id, target_key, target_name, kind, body, confidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(this.anchor(at, target || null), target || null, name, kind, body, confidence, now()).lastInsertRowid;
      return this.prediction(Number(id));
    })();
  }

  prediction(id: number): Prediction {
    const r = this.db.prepare<[number], Row>(`${PREDICTIONS} WHERE p.id = ?`).get(id);
    if (!r) throw new Missing('その予想はありません');
    return toPrediction(r);
  }

  /** 当たり外れを付ける。根拠の行がなければ付けられない */
  judge(id: number, v: { verdict: unknown; lesson: unknown }, evidence: Anchor | null): Prediction {
    const verdict = oneOf<Verdict>(v.verdict, ['hit', 'partial', 'miss', 'dropped'], '判定');
    const lesson = text(v.lesson, '勘違いしていたこと');
    if (verdict !== 'dropped' && !evidence) throw new Invalid('根拠の行を選んでください');
    return this.db.transaction(() => {
      const p = this.prediction(id);
      if (p.verdict) throw new Conflict('この予想は、もう判定してあります');
      if (evidence && evidence.repo !== p.at.repo) throw new Invalid('根拠は、予想と同じリポジトリから選んでください');
      const ev = verdict !== 'dropped' && evidence ? this.anchor(evidence, null) : null;
      this.db.prepare('UPDATE prediction SET verdict = ?, evidence_id = ?, lesson = ?, parked = 0, judged_at = ? WHERE id = ?').run(verdict, ev, lesson || null, now(), id);
      return this.prediction(id);
    })();
  }

  /** 後回しにする、または答え合わせに戻す */
  park(id: number, parked: boolean): Prediction {
    return this.db.transaction(() => {
      if (this.prediction(id).verdict) throw new Conflict('この予想は、もう判定してあります');
      if (!parked) this.db.prepare('UPDATE prediction SET parked = 1 WHERE verdict IS NULL AND parked = 0').run();
      this.db.prepare('UPDATE prediction SET parked = ? WHERE id = ?').run(parked ? 1 : 0, id);
      return this.prediction(id);
    })();
  }

  addNote(at: Anchor, v: { kind: unknown; body: unknown; target: unknown }): Note {
    const kind = oneOf<NoteKind>(v.kind, ['got', 'question', 'improve'], 'メモの種類'), body = text(v.body, 'メモ');
    return this.db.transaction(() => {
      const id = this.db.prepare('INSERT INTO note (anchor_id, kind, body, created_at) VALUES (?, ?, ?, ?)').run(this.anchor(at, text(v.target, '名前') || null), kind, body, now()).lastInsertRowid;
      return this.note(Number(id));
    })();
  }

  note(id: number): Note {
    const r = this.db.prepare<[number], Row>(`${NOTES} WHERE n.id = ?`).get(id);
    if (!r) throw new Missing('そのメモはありません');
    return toNote(r);
  }

  resolve(id: number, resolved: boolean): Note {
    this.note(id);
    this.db.prepare('UPDATE note SET resolved_at = ? WHERE id = ?').run(resolved ? now() : null, id);
    return this.note(id);
  }

  removeNote(id: number): void {
    this.db.transaction(() => {
      const r = this.db.prepare<[number], { anchor_id: number }>('SELECT anchor_id FROM note WHERE id = ?').get(id);
      if (!r) throw new Missing('そのメモはありません');
      this.db.prepare('DELETE FROM note WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM anchor WHERE id = ?').run(r.anchor_id);
    })();
  }

  private anchor(a: Anchor, key: string | null): number {
    return Number(this.db.prepare('INSERT INTO anchor (repo_id, path, line, symbol_key, line_text) VALUES (?, ?, ?, ?, ?)').run(a.repo, a.path, a.line, key, a.text).lastInsertRowid);
  }
}

const now = () => new Date().toISOString();
function oneOf<T extends string>(v: unknown, all: readonly T[], what: string): T {
  if (!all.includes(v as T)) throw new Invalid(`${what}を選んでください`);
  return v as T;
}
function text(v: unknown, what: string, need = false): string {
  const s = v === undefined || v === null ? '' : v;
  if (typeof s !== 'string') throw new Invalid(`${what}が正しくありません`);
  const t = s.trim();
  if (need && !t) throw new Invalid(`${what}を書いてください`);
  if (t.length > TEXT_MAX) throw new Invalid(`${what}が長すぎます（${TEXT_MAX}文字まで）`);
  return t;
}

const PREDICTIONS = `SELECT p.*, a.repo_id, a.path, a.line, a.line_text, e.path AS e_path, e.line AS e_line, e.line_text AS e_text
  FROM prediction p JOIN anchor a ON a.id = p.anchor_id LEFT JOIN anchor e ON e.id = p.evidence_id`;
const NOTES = 'SELECT n.*, a.repo_id, a.path, a.line, a.line_text FROM note n JOIN anchor a ON a.id = n.anchor_id';

const at = (r: Row): Anchor => ({ repo: r.repo_id as number, path: r.path as string, line: r.line as number, text: r.line_text as string });
const toPrediction = (r: Row): Prediction => ({
  id: r.id as number, at: at(r), name: r.target_name as string, kind: r.kind as PredictionKind, body: r.body as string, confidence: r.confidence as Confidence,
  parked: !!r.parked, verdict: r.verdict as Verdict | null, lesson: (r.lesson as string | null) ?? '',
  evidence: r.evidence_id ? { repo: r.repo_id as number, path: r.e_path as string, line: r.e_line as number, text: r.e_text as string } : null,
  created: r.created_at as string, judged: r.judged_at as string | null,
});
const toNote = (r: Row): Note => ({ id: r.id as number, at: at(r), kind: r.kind as NoteKind, body: r.body as string, resolved: !!r.resolved_at, created: r.created_at as string });
