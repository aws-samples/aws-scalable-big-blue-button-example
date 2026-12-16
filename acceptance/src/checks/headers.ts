// HDR-1: Greenlight's security headers. A version number in Server is a warning in the measurements, not a failure.
import { type CheckResult, result } from '../core/check.ts';
import type { Fetch } from './reach.ts';

export async function headersCheck(url: string, fetchFn: Fetch = fetch): Promise<CheckResult> {
  const r = await fetchFn(`${url}/`, { signal: AbortSignal.timeout(15_000) });
  const h = (n: string) => r.headers.get(n) ?? '';
  const hsts = h('strict-transport-security');
  // max-age=0 tells the browser to forget HSTS, so it counts as none.
  const hstsMaxAge = Number(/max-age="?(\d+)/i.exec(hsts)?.[1] ?? 0);
  const nosniff = /nosniff/i.test(h('x-content-type-options'));
  const frame = /^(deny|sameorigin)$/i.test(h('x-frame-options').trim()) || /frame-ancestors/i.test(h('content-security-policy'));
  const server = h('server');
  const problems = [
    ...(!hsts ? ['no Strict-Transport-Security'] : hstsMaxAge > 0 ? [] : ['Strict-Transport-Security without a max-age above 0']),
    ...(nosniff ? [] : ['no X-Content-Type-Options: nosniff']),
    ...(frame ? [] : ['no frame protection (X-Frame-Options or CSP frame-ancestors)']),
  ];
  return result('HDR-1', 'security headers of Greenlight', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, {
    hsts: hsts || 'none',
    nosniff,
    frameProtection: frame,
    serverVersionShown: /\d/.test(server),
  });
}
