// REACH-1: Greenlight, the BigBlueButton API and every host the client was sent to answer.
import { type CheckResult, result } from '../core/check.ts';
import type { Target } from '../core/target.ts';

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const ID = 'REACH-1';
const TITLE = 'Greenlight, API and every BigBlueButton host answer';

export async function reach(target: Target, clientHosts: string[], fetchFn: Fetch = fetch): Promise<CheckResult> {
  const m: Record<string, string | number | boolean> = {};
  const problems: string[] = [];
  const get = (url: string) => fetchFn(url, { signal: AbortSignal.timeout(15_000), redirect: 'manual' });
  try {
    const g = await get(`${target.greenlight.url}/`);
    m.greenlight = g.status;
    if (g.status !== 200) problems.push(`Greenlight answered ${g.status}`);
  } catch (e) {
    problems.push(`Greenlight: ${(e as Error).message}`);
  }
  try {
    // The API's version call needs no checksum.
    const a = await get(`${target.bbbApi.url}/bigbluebutton/api`);
    const code = /<returncode>([^<]+)<\/returncode>/.exec(await a.text())?.[1] ?? `HTTP ${a.status}`;
    m.api = code;
    if (code !== 'SUCCESS') problems.push(`API answered ${code}`);
  } catch (e) {
    problems.push(`API: ${(e as Error).message}`);
  }
  // Each host's own API answers its version call (the host's root path is not served: 502 on test1).
  for (const host of clientHosts) {
    try {
      const h = await get(`https://${host}/bigbluebutton/api`);
      const code = /<returncode>([^<]+)<\/returncode>/.exec(await h.text())?.[1] ?? `HTTP ${h.status}`;
      m[host] = code;
      if (code !== 'SUCCESS') problems.push(`${host} answered ${code}`);
    } catch (e) {
      problems.push(`${host}: ${(e as Error).message}`);
    }
  }
  if (!clientHosts.length) problems.push('no BigBlueButton host known (the meeting check did not reach a client)');
  return result(ID, TITLE, 'smoke', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}
