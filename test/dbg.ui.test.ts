import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { chromium, webkit, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ingest } from '../src/ingest.ts';
import { createServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { gitRepo, tmp } from './fixture.ts';
import { scip, type Occ } from './scip-writer.ts';

/*
 * スマホの幅で、実際に画面を動かす。iPhone と同じ系統の WebKit でも動かせる：
 *   YOMI_BROWSER=webkit npm run test:ui
 */
const S = (d: string) => `rust-analyzer cargo demo 0.1.0 ${d}`;

// 1万行を超えるファイル。折り返しの量は場所ごとに変える。関数 k は、遠くの関数を呼ぶ
const N = 1100;
const to = (k: number) => (k * 397 + 211) % N;
const big: string[] = [], occ: Occ[] = [];
for (let k = 0; k < N; k++) {
  const def = big.length;
  occ.push({ range: [def, 3, 3 + `f${k}`.length], symbol: S(`lib/f${k}().`), def: true, body: [def, 0, def + 8, 1] });
  occ.push({ range: [def + 4, 12, 12 + `f${to(k)}`.length], symbol: S(`lib/f${to(k)}().`) });
  big.push(`fn f${k}() {`, `    // ${'長い説明 long words here '.repeat(k % 9)}`, `    let x = some::path::to::a_function(${'argument, '.repeat(k % 7)}1);`, '', `            f${to(k)}();`, `    let s = "🚀🚀"; g(s);`, `                    let deep = ${'a + '.repeat(k % 23)}1;`, '    x', '}', '');
  const emoji = Buffer.byteLength('    let s = "🚀🚀"; ');
  occ.push({ range: [def + 5, emoji, emoji + 1], symbol: S('lib/g().') });
}
const lineOf = (k: number) => k * 10 + 1;
const small = 'pub fn g(s: &str) {}\n';

const store = new Store(tmp()), server = createServer(store, path.resolve('dist'));
let base = '', browser: Browser, page: Page;
const errors: string[] = [];

beforeAll(async () => {
  const docs = [{ path: 'src/big.rs', occ }, { path: 'src/g.rs', occ: [{ range: [0, 7, 8], symbol: S('lib/g().'), def: true }] }];
  await ingest(store, 'demo/big', { url: gitRepo({ 'src/big.rs': `${big.join('\n')}\n`, 'src/g.rs': small, 'src/empty.rs': '' }), indexer: { async index(s, out) { s.resume(); writeFileSync(out, scip(docs)); } } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = process.env.YOMI_BROWSER === 'webkit' ? await webkit.launch() : await chromium.launch({ channel: 'chrome', args: ['--no-sandbox'] });
}, 60_000);
afterAll(async () => {
  await browser?.close();
  server.close();
});
beforeEach(async () => {
  await page?.context().close();
  page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })).newPage();
  errors.length = 0;
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
});

const open = async (hash: string, line: number) => {
  await page.goto(`${base}#/demo/big/f/${hash}:${line}`);
  await page.waitForSelector(`[data-l="${line}"].hit`);
  await page.waitForTimeout(300);
};
const top = (line: number) => page.evaluate((n) => document.querySelector(`[data-l="${n}"]`)?.getBoundingClientRect().top ?? null, line);
const tapName = async (line: number, name: string) => {
  await page.tap(`[data-l="${line}"] b:text-is("${name}")`);
  await page.waitForSelector('#sheet .btn.main');
};

describe('読む画面', { timeout: 120_000 }, () => {
  it('dbg', async () => {
    const out: unknown[] = [];
    page.on('console', (m) => out.push(m.text()));
    await open('src/big.rs', 5);
    await page.evaluate(() => { for (const t of ['touchstart', 'touchend', 'touchcancel', 'pointerdown', 'pointercancel', 'mousedown', 'mouseup', 'click']) document.addEventListener(t, (e) => console.log(t, (e.target as HTMLElement).outerHTML?.slice(0, 80), JSON.stringify(String(getSelection()))), true); });
    for (const f of [() => page.tap('[data-l="5"] b'), () => page.click('[data-l="5"] b'), () => page.locator('[data-l="5"] b').dispatchEvent('click')]) {
      await f(); await page.waitForTimeout(800);
      out.push(await page.evaluate(() => [document.querySelector('#sheet')!.outerHTML.slice(0, 500), innerWidth, scrollY]));
    }
    throw new Error(JSON.stringify({ errors, out }, null, 1));
  });
});
