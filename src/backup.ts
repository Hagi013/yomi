import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';

/**
 * 予想とメモの入ったデータベースを、動かしたまま写し取る。
 * Store は開くと表を新しい形に直すので、ここでは使わない。
 */
const [from, to] = process.argv.slice(2);
if (!from || !to) {
  console.error('使い方：node --import tsx src/backup.ts <元> <先>');
  process.exit(2);
}
if (existsSync(to)) {
  console.error(`${to} はもうあります`);
  process.exit(1);
}
const db = new Database(from, { readonly: true, fileMustExist: true });
await db.backup(to);
db.close();
const copy = new Database(to, { readonly: true });
const ok = copy.pragma('integrity_check', { simple: true });
copy.close();
if (ok !== 'ok') {
  console.error(`写したデータベースが壊れています：${ok}`);
  process.exit(1);
}
