import path from 'node:path';
import { createServer } from './server.ts';
import { Store } from './store.ts';

const port = Number(process.env.PORT ?? 8790);
const host = process.env.HOST ?? '127.0.0.1';
const store = new Store(process.env.YOMI_DATA ?? 'data');
createServer(store, path.resolve(import.meta.dirname, '..', 'dist')).listen(port, host, () => console.log(`http://${host}:${port}`));
