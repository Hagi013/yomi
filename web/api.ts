export class ApiError extends Error {}

async function call<T>(method: string, p: string, q: Record<string, string | number>, body?: unknown, keepalive = false): Promise<T> {
  const s = new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)])).toString();
  let r: Response;
  try {
    r = await fetch(`/api${p}${s ? `?${s}` : ''}`, method === 'GET' ? {} : { method, keepalive, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  } catch {
    throw new ApiError('自宅のサーバーにつながりません。Tailscale とサーバーを確かめてください。');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(j.error ?? (method === 'GET' ? 'うまく読み込めませんでした。' : '保存できませんでした。'));
  return j as T;
}
export const get = <T>(p: string, q: Record<string, string | number> = {}) => call<T>('GET', p, q);
export const send = <T>(method: 'POST' | 'PATCH' | 'DELETE', p: string, body?: unknown) => call<T>(method, p, {}, body);
/** 画面を閉じるときでも届くように送る。失敗しても困らないものだけに使う */
export const leave = (p: string, body: unknown) => void call('POST', p, {}, body, true).catch(() => {});
export const message = (e: unknown) => (e instanceof ApiError ? e.message : 'うまく表示できませんでした。');
