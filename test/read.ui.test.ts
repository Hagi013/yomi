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
/**
 * 指で押す。Linux 版の WebKit は、page.tap で touchend までしか起こさず、click を起こさない
 * （iPhone の Safari は起こす）。そのため WebKit ではクリックで代える。
 */
const press = (sel: string) => (process.env.YOMI_BROWSER === 'webkit' ? page.click(sel) : page.tap(sel));
const top = (line: number) => page.evaluate((n) => document.querySelector(`[data-l="${n}"]`)?.getBoundingClientRect().top ?? null, line);
const tapName = async (line: number, name: string) => {
  await press(`[data-l="${line}"] b:text-is("${name}")`);
  await page.waitForSelector('#sheet .btn.main');
};

describe('読む画面', { timeout: 120_000 }, () => {
  it('10回ジャンプして10回戻ると、毎回もとの行と位置に戻る', async () => {
    let k = 3;
    await open('src/big.rs', lineOf(k) + 4);
    const seen: { line: number; top: number }[] = [];
    for (let i = 0; i < 10; i++) {
      const line = lineOf(k) + 4;
      // 半端な位置まで動かしてから飛ぶ
      await page.evaluate((d) => scrollBy(0, d), 37 + i * 11);
      await page.waitForTimeout(200);
      await tapName(line, `f${to(k)}`);
      seen.push({ line, top: (await top(line))! });
      await press('#sheet .btn.main');
      k = to(k);
      await page.waitForSelector(`[data-l="${lineOf(k)}"].hit`);
      await page.waitForTimeout(150);
      const y = (await top(lineOf(k)))!;
      expect(y).toBeGreaterThan(90);
      expect(y).toBeLessThan(500);
      expect(await page.innerText('.ctx')).toContain(`${lineOf(k)} / 11000`);
    }
    for (const s of seen.reverse()) {
      await press('text=戻る');
      await page.waitForFunction((n) => document.querySelector(`[data-l="${n}"]`), s.line);
      await page.waitForTimeout(250);
      expect(Math.abs((await top(s.line))! - s.top)).toBeLessThanOrEqual(2);
    }
    expect(errors).toEqual([]);
  });

  it('別のファイルへ飛んで戻れる。絵文字のある行でも、タップした名前がずれない', async () => {
    await open('src/big.rs', lineOf(500) + 5);
    const before = await top(lineOf(500) + 5);
    await tapName(lineOf(500) + 5, 'g');
    await press('#sheet .btn.main');
    await page.waitForSelector('text=g.rs');
    await page.waitForSelector('[data-l="1"].hit');
    await press('text=戻る');
    await page.waitForSelector(`[data-l="${lineOf(500) + 5}"].hit`);
    await page.waitForTimeout(250);
    expect(Math.abs((await top(lineOf(500) + 5))! - before!)).toBeLessThanOrEqual(2);
  });

  it('下から上へ読み返しても、見ている行が動かず、末尾まで読める。遠くの行は捨てる', async () => {
    await open('src/big.rs', 10_998);
    expect(await page.locator('.ln').count()).toBeLessThan(2500);
    for (let i = 0; i < 60; i++) {
      const r = await page.evaluate(async () => {
        const mid = [...document.querySelectorAll<HTMLElement>('.ln')].find((e) => e.getBoundingClientRect().top > 300)!;
        const a = mid.getBoundingClientRect().top;
        scrollBy(0, -400);
        const moved = mid.getBoundingClientRect().top - a;
        await new Promise((f) => setTimeout(f, 90));
        return { moved, drift: mid.isConnected ? mid.getBoundingClientRect().top - a - moved : 0 };
      });
      expect(Math.abs(r.drift), `${i}回目`).toBeLessThanOrEqual(2);
    }
    expect(await page.locator('.ln').count()).toBeLessThan(2500);
    expect(errors).toEqual([]);
  });

  it('飛び先の読み込みがばらついても、途中でスクロールされても、必ず着く', async () => {
    await open('src/big.rs', lineOf(3) + 4);
    await tapName(lineOf(3) + 4, `f${to(3)}`);
    const goal = lineOf(to(3));
    // 飛び先のまとまりは先に届き、次のまとまりは遅れる
    await page.route('**/code?**', async (r) => {
      if (Number(new URL(r.request().url()).searchParams.get('from')) > goal) await new Promise((f) => setTimeout(f, 500));
      await r.continue();
    });
    await press('#sheet .btn.main');
    for (let i = 0; i < 4; i++) {
      await page.waitForTimeout(90);
      await page.evaluate(() => scrollBy(0, 3));
    }
    await page.waitForSelector(`.ln[data-l="${goal}"].hit`, { timeout: 5000 });
    await page.waitForTimeout(700);
    const y = (await top(goal))!;
    expect(y).toBeGreaterThan(83);
    expect(y).toBeLessThan(500);
  });

  it('横にはみ出さず、使用箇所からも飛べる', async () => {
    await open('src/big.rs', lineOf(22));
    expect(await page.evaluate(() => [document.documentElement.scrollWidth - innerWidth, Math.max(...[...document.querySelectorAll('.ln')].map((e) => e.scrollWidth - e.clientWidth))])).toEqual([0, 0]);
    await tapName(lineOf(22) + 5, 'g');
    await press('text=/^使用箇所/');
    await page.waitForSelector('.place');
    await press('text=/^続きを出す/');
    await page.waitForFunction(() => document.querySelectorAll('.place').length === 120);
    await press('.place >> nth=80');
    await page.waitForSelector(`[data-l="${lineOf(80) + 5}"].hit`);
  });

  it('空のファイル、ないファイル、つながらないときに、何が起きたか分かる', async () => {
    await page.goto(`${base}#/demo/big/f/src/empty.rs`);
    await page.waitForSelector('text=空のファイルです');
    await page.goto(`${base}#/demo/big/f/src/none.rs`);
    await page.waitForSelector('text=このコミットに、そのファイルはありません');
    await open('src/big.rs', 5);
    await page.route('**/api/**', (r) => r.abort());
    await press('[data-l="5"] b');
    await page.waitForSelector('text=自宅のサーバーにつながりません');
  });
});
