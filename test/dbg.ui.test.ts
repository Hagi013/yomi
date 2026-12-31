import { webkit, chromium } from 'playwright';
import { it } from 'vitest';
const V = '<!DOCTYPE html><meta name=viewport content="width=device-width">';
const cases: Record<string, [string, string, string]> = {
  'button/doc': ['<button>x</button>', 'document', 'button'],
  'b/doc': ['<div><b>xxxxx</b></div>', 'document', 'b'],
  'b/doc pointer': ['<div style="cursor:pointer"><b>xxxxx</b></div>', 'document', 'b'],
  'b/main': ['<div><b>xxxxx</b></div>', 'document.querySelector("div")', 'b'],
  'b/main pointer': ['<div style="cursor:pointer"><b>xxxxx</b></div>', 'document.querySelector("div")', 'b'],
  'b/doc pointer role': ['<div style="cursor:pointer" role=button tabindex=0><b>xxxxx</b></div>', 'document', 'b'],
  'b/doc pointer noselect': ['<div style="cursor:pointer;user-select:none;-webkit-user-select:none"><b>xxxxx</b></div>', 'document', 'b'],
  'b/doc manip': ['<div style="cursor:pointer;touch-action:manipulation"><b>xxxxx</b></div>', 'document', 'b'],
  'b/doc tall': ['<div style="cursor:pointer;height:3000px"><b>xxxxx</b></div>', 'document', 'b'],
  'button/doc tall': ['<button>x</button><div style="height:3000px"></div>', 'document', 'button'],
};
it('plain', async () => {
  const b = process.env.YOMI_BROWSER === 'webkit' ? await webkit.launch() : await chromium.launch({ channel: 'chrome', args: ['--no-sandbox'] });
  const out: Record<string, string> = {};
  for (const [k, [html, on, sel]] of Object.entries(cases)) {
    const p = await (await b.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })).newPage();
    await p.setContent(V + html);
    await p.evaluate((o) => { const l: string[] = ((window as any).L = []); for (const t of ['touchstart', 'touchend', 'click']) (0, eval)(o).addEventListener(t, () => l.push(t)); }, on);
    await p.tap(sel); await p.waitForTimeout(400);
    out[k] = (await p.evaluate(() => (window as any).L)).join(',');
  }
  await b.close();
  throw new Error(JSON.stringify(out, null, 1));
}, 60_000);
it('app', async () => {
  const b = process.env.YOMI_BROWSER === 'webkit' ? await webkit.launch() : await chromium.launch({ channel: 'chrome', args: ['--no-sandbox'] });
  const out: Record<string, string> = {};
  const css = (await import('node:fs')).readFileSync('web/style.css', 'utf8');
  const body = (extra = '') => `<!DOCTYPE html><meta name=viewport content="width=device-width"><style>${css}${extra}</style><header id=bar><div class=top><button class=btn>x</button></div></header><main id=main><div class=code>${'<div class=ln style="--i:4"><b class=n>xxxxx</b> yyy</div>'.repeat(100)}</div></main>`;
  for (const [k, extra, sel] of [['b', '', '.ln b'], ['btn', '', '.btn'], ['no sticky', '#bar{position:static!important}', '.ln b'], ['no indent', '.ln{text-indent:0!important;padding:0!important}', '.ln b'], ['no anchor', '.code,.code *{overflow-anchor:auto!important}', '.ln b']] as const) {
    const p = await (await b.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })).newPage();
    await p.setContent(body(extra));
    await p.evaluate(() => { const l: string[] = ((window as any).L = []); for (const t of ['touchstart', 'touchend', 'click']) document.addEventListener(t, () => l.push(t)); });
    await p.tap(`${sel} >> nth=0`); await p.waitForTimeout(400);
    out[k] = (await p.evaluate(() => (window as any).L)).join(',');
  }
  await b.close();
  throw new Error(JSON.stringify(out, null, 1));
}, 60_000);
