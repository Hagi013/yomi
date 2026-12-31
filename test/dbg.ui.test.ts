import { webkit, chromium } from 'playwright';
import { it } from 'vitest';
it('plain', async () => {
  const b = process.env.YOMI_BROWSER === 'webkit' ? await webkit.launch() : await chromium.launch({ channel: 'chrome', args: ['--no-sandbox'] });
  const out: unknown[] = [];
  for (const isMobile of [true, false]) {
    const p = await (await b.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile })).newPage();
    await p.setContent('<!DOCTYPE html><meta name=viewport content="width=device-width"><button onclick="document.title+=1" ontouchend="document.title+=0">x</button>');
    await p.tap('button'); await p.waitForTimeout(500);
    out.push([isMobile, await p.title()]);
  }
  await b.close();
  throw new Error(JSON.stringify(out));
}, 60_000);
