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
  await page.waitForSelector('#sheet [data-act=jump]');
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
      await page.tap('#sheet [data-act=jump]');
      k = to(k);
      await page.waitForSelector(`[data-l="${lineOf(k)}"].hit`);
      await page.waitForTimeout(150);
      const y = (await top(lineOf(k)))!;
      expect(y).toBeGreaterThan(90);
      expect(y).toBeLessThan(500);
      expect(await page.innerText('.ctx')).toContain(`${lineOf(k)} / 11000`);
    }
    for (const s of seen.reverse()) {
      await page.tap('text=戻る');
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
    await page.tap('#sheet [data-act=jump]');
    await page.waitForSelector('text=g.rs');
    await page.waitForSelector('[data-l="1"].hit');
    await page.tap('text=戻る');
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
    await page.tap('#sheet [data-act=jump]');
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
    await page.tap('text=/^使用箇所/');
    await page.waitForSelector('.place');
    await page.tap('text=/^続きを出す/');
    await page.waitForFunction(() => document.querySelectorAll('.place').length === 120);
    await page.locator('.place').nth(80).tap();
    await page.waitForSelector(`.sec [data-s="${lineOf(80) + 5}"].hit`);
  });

  it('押した行の下に、定義の周辺だけを開ける。その中からさらに開ける', async () => {
    const line = lineOf(500) + 4, a = to(500), b = to(a);
    await open('src/big.rs', line);
    const y = await top(line);
    await tapName(line, `f${a}`);
    await page.tap('text=ここに開く');
    const sec = page.locator('.sec');
    await page.waitForSelector(`.sec [data-s="${lineOf(a)}"].hit`);
    expect(Math.abs((await top(line))! - y!)).toBeLessThanOrEqual(2);
    expect(await page.evaluate((n) => document.querySelector(`.ln[data-l="${n}"]`)!.nextElementSibling!.className, line)).toBe('sec');
    expect(await page.locator('.seclines > .ln').count()).toBe(9);
    // 中から、さらに開く
    await page.tap(`[data-s="${lineOf(a) + 4}"] b`);
    await page.tap('text=ここに開く');
    await page.waitForSelector(`.sec .sec [data-s="${lineOf(b)}"].hit`);
    expect(await sec.count()).toBe(2);
    // 広げても、中に開いたものは消えない
    await page.locator('[data-dir=down]').last().tap();
    await page.waitForSelector(`.sec [data-s="${lineOf(a) + 28}"]`);
    expect(await sec.count()).toBe(2);
    await page.locator('[data-dir=up]').first().tap();
    await page.waitForSelector(`.sec [data-s="${lineOf(a) - 20}"]`);
    // 全部たたむ・全部開く・消す
    await page.evaluate((n) => scrollBy(0, document.querySelector(`[data-l="${n}"]`)!.getBoundingClientRect().top + 300), line);
    await page.waitForTimeout(200);
    await page.tap('text=全部たたむ');
    // 途中を読んでいても、開いた元の行が見える所に戻る
    expect(await top(line)).toBeGreaterThanOrEqual(83);
    expect(await top(line)).toBeLessThan(300);
    expect(await page.locator('.secbody:visible').count()).toBe(0);
    await page.tap('text=全部開く');
    expect(await page.locator('.secbody:visible').count()).toBe(2);
    await page.locator('[data-act=secClose]').first().tap();
    expect(await sec.count()).toBe(0);
    expect(errors).toEqual([]);
  });

  it('開いたセクションは、遠くまで読んでも、別のファイルへ行って戻っても残る。途中で畳むと元の行に戻る', async () => {
    const line = lineOf(500) + 4, a = to(500);
    await open('src/big.rs', line);
    await tapName(line, `f${a}`);
    await page.tap('text=ここに開く');
    await page.waitForSelector('.sec .hit');
    for (let i = 0; i < 3; i++) {
      await page.locator('[data-dir=down]').tap();
      await page.waitForSelector(`.sec [data-s="${lineOf(a) + 28 + i * 20}"]`);
    }
    // 元の行が見えなくなるまで読み進めて、上に張り付いた見出しで畳む
    await page.evaluate((n) => scrollBy(0, document.querySelector(`[data-l="${n}"]`)!.getBoundingClientRect().top + 700), line);
    await page.waitForTimeout(200);
    expect(await top(line)).toBeLessThan(0);
    await page.tap('.sectog');
    expect(await top(line)).toBeGreaterThanOrEqual(83);
    expect(await top(line)).toBeLessThan(200);
    await page.tap('.sectog');
    // 行が捨てられるほど遠くへ行って戻る
    await page.evaluate(() => scrollTo(0, 0));
    await page.waitForFunction((n) => !document.querySelector(`[data-l="${n}"]`), line);
    await page.goto(`${base}#/demo/big/f/src/g.rs`);
    await page.waitForSelector('text=pub');
    await page.goto(`${base}#/demo/big/f/src/big.rs:${line}`);
    await page.waitForSelector(`.sec [data-s="${lineOf(a) + 68}"]`);
    // セクションの途中からファイルへ飛び、戻ると同じ見え方になる
    await page.waitForTimeout(300);
    await page.evaluate(() => scrollBy(0, 400));
    await page.waitForTimeout(250);
    const at = () => page.evaluate(() => document.querySelector('.sec')!.getBoundingClientRect().top);
    const y = await at();
    await page.tap('.sec [data-act=secFile]');
    await page.waitForSelector(`[data-l="${lineOf(a)}"].hit`);
    await page.tap('text=戻る');
    await page.waitForSelector('.sec .hit');
    await page.waitForTimeout(300);
    expect(Math.abs((await at()) - y)).toBeLessThanOrEqual(3);
    expect(errors).toEqual([]);
  });

  it('空のファイル、ないファイル、つながらないときに、何が起きたか分かる', async () => {
    await page.goto(`${base}#/demo/big/f/src/empty.rs`);
    await page.waitForSelector('text=空のファイルです');
    await page.goto(`${base}#/demo/big/f/src/none.rs`);
    await page.waitForSelector('text=このコミットに、そのファイルはありません');
    await open('src/big.rs', 5);
    await page.route('**/api/**', (r) => r.abort());
    await page.tap('[data-l="5"] b');
    await page.waitForSelector('text=自宅のサーバーにつながりません');
  });
});
