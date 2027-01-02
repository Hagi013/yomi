import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Jobs } from './jobs.ts';
import { createServer } from './server.ts';
import { Store } from './store.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
/** デプロイしたときに置かれる、コミットの番号。手で起動したときは dev */
const version = (() => {
  try {
    return readFileSync(path.join(ROOT, 'RELEASE'), 'utf8').trim();
  } catch {
    return 'dev';
  }
})();

const store = new Store(process.env.YOMI_DATA ?? 'data');
const jobs = new Jobs(store, ROOT);
const server = createServer(store, path.join(ROOT, 'dist'), { version, queue: jobs });

// systemd が待ち受けを持っているとき（yomi.socket）は、3番で渡されたものを使う。
// こちらが入れ替わる間も、来た通信は systemd の側で待つので、切れない
const given = Number(process.env.LISTEN_FDS ?? 0) > 0 && Number(process.env.LISTEN_PID) === process.pid;
delete process.env.LISTEN_FDS;
delete process.env.LISTEN_PID;
const ready = () => {
  const a = server.address() as AddressInfo;
  console.log(`http://${a.address}:${a.port}（${version}）`);
  // 途中だった取り込みの続き。デプロイ前の試運転（データの写しで動かす）ではやらない
  if (!process.env.YOMI_NO_JOBS) jobs.pump();
};
if (given) server.listen({ fd: 3 }, ready);
else server.listen(Number(process.env.PORT ?? 8790), process.env.HOST ?? '127.0.0.1', ready);

/** 新しい通信を受けるのをやめ、途中のものを終えてから止まる */
let stopping = false;
function stop(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} を受けたので、途中の処理を終えて止まります`);
  // つないだまま何もしていない相手は、待たずに閉じる
  const idle = setInterval(() => server.closeIdleConnections(), 50);
  const limit = setTimeout(() => {
    console.error('終わらない処理があるので、打ち切ります');
    server.closeAllConnections();
  }, 10_000);
  const closed = new Promise<void>((ok) => server.close(() => ok()));
  void Promise.all([closed, jobs.stop()]).then(() => {
    clearInterval(idle);
    clearTimeout(limit);
    store.close();
    console.log('止まりました');
    process.exit(0);
  });
  server.closeIdleConnections();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
