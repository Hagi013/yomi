import { describe, expect, it } from 'vitest';
import { lineHTML } from '../web/code.ts';
import { hitsHTML } from '../web/search.ts';

describe('行の表示', () => {
  it('何行にもわたるコメントの続きの行にも、字下げを除いて色が付く', () => {
    expect(lineHTML('    続き */', [[0, 9, 'c', 'o']], 3)).toBe('<div class="ln" data-l="3" style="--i:4"><i class="c t-o">続き */</i></div>');
    expect(lineHTML('    a */ b', [[0, 8, 'c'], [9, 10, 'n', 'f']], 3)).toContain('<i class="c">a */</i> <b class="n t-f" data-c="9">b</b>');
  });
});

describe('検索結果の表示', () => {
  it('どの記号で探しても、その文字だけを目立たせ、HTML としては読ませない', () => {
    for (const c of '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~🚀和') {
      const q = `${c}x${c}`, h = hitsHTML({ type: 'text', guess: false, more: false, hits: [{ path: 'a', line: 1, text: `p${q}<i>`, label: '' }] }, 'a/b', q);
      const shown = h.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
      expect(shown, c).toContain(`p<mark>${q}</mark><i>`);
      expect(h).not.toContain('<i>');
    }
  });
});
