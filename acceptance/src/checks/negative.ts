// NEG-2: what must stay closed answers as closed, and it must be seen to answer. The API refuses a call without a
// checksum and one with a wrong checksum with Scalelite's own refusal (returncode FAILED, messageKey checksumError;
// app/controllers/concerns/bbb_errors.rb); a 502, a 404 or an HTML page is no refusal, only a missing answer.
// Greenlight's admin endpoints answer a visitor without a session with 401 (release-3.9.1 ensure_authenticated);
// any other status is not counted as closed. With the API secret: it is in no Greenlight page or same-origin script
// that answered 200, and in none of the client pages the bots saw (compared in memory, never written).
import { createHash } from 'node:crypto';
import { type CheckResult, result } from '../core/check.ts';
import type { Fetch } from './reach.ts';

/** Greenlight admin endpoints a visitor must not read. */
export const ADMIN_PATHS = ['admin/users/verified.json', 'admin/server_rooms.json', 'admin/site_settings.json', 'admin/server_recordings.json'];
const REFUSAL = 'FAILED/checksumError';

export interface NegativeFacts {
  /** `<returncode>/<messageKey>` of the API's answer, or `HTTP <status>` when it has none. */
  noChecksum: string;
  wrongChecksum: string;
  admin: { path: string; status: number }[];
  /** Pages and scripts read for the secret: only those that answered 200. */
  pagesRead: number;
  /** Pages that did not answer 200, by name and status. */
  pagesUnread: string[];
  /** Where the secret was found; undefined without the API secret (not checked). */
  secretIn?: string[];
}

/** Pure: the API's answer as `returncode/messageKey`, or `HTTP <status>` when the body is no API answer. */
export function apiAnswer(status: number, body: string): string {
  const code = /<returncode>([^<]+)<\/returncode>/.exec(body)?.[1];
  if (!code) return `HTTP ${status}`;
  const key = /<messageKey>([^<]+)<\/messageKey>/.exec(body)?.[1];
  return key ? `${code}/${key}` : code;
}

/** Pure. */
export function judgeNegative(f: NegativeFacts, withSecret: boolean): CheckResult {
  const problems: string[] = [];
  if (f.noChecksum !== REFUSAL) problems.push(`the API answered ${f.noChecksum} without a checksum, want ${REFUSAL}`);
  if (withSecret && f.wrongChecksum !== REFUSAL) problems.push(`the API answered ${f.wrongChecksum} with a wrong checksum, want ${REFUSAL}`);
  for (const a of f.admin) if (a.status !== 401) problems.push(`Greenlight ${a.path} answered HTTP ${a.status} without a session, want 401`);
  if (f.pagesUnread.length) problems.push(`not read for the secret: ${f.pagesUnread.join(', ')}`);
  if (withSecret) {
    if (!f.pagesRead) problems.push('no page answered 200, so none was searched for the secret');
    if (f.secretIn?.length) problems.push(`the API secret is in: ${f.secretIn.join(', ')}`);
  }
  const m: Record<string, string | number | boolean> = {
    'API without checksum': f.noChecksum,
    'API with a wrong checksum': withSecret ? f.wrongChecksum : 'not checked (no API secret)',
    'pages and scripts read': f.pagesRead,
    'secret found': withSecret ? (f.secretIn?.length ?? 0) : 'not checked (no API secret)',
  };
  for (const a of f.admin) m[`admin ${a.path}`] = a.status;
  return result('NEG-2', 'closed answers as closed: API checksum, admin endpoints, no secret in public', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

/** Script URLs of the same origin in an HTML page. */
export const sameOriginScripts = (html: string, origin: string): string[] =>
  [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => new URL(m[1], origin)).filter((u) => u.origin === origin).map((u) => u.href);

export async function negativeCheck(greenlight: string, bbbApi: string, secret: string | undefined, clientPages: { name: string; html: string }[], fetchFn: Fetch = fetch): Promise<CheckResult> {
  const get = (url: string) => fetchFn(url, { signal: AbortSignal.timeout(15_000), redirect: 'manual' });
  const call = 'getMeetings';
  const a = await get(`${bbbApi}/bigbluebutton/api/${call}`);
  const noChecksum = apiAnswer(a.status, await a.text());
  // A wrong checksum: the right one for another secret.
  const wrong = createHash('sha256').update(`${call}not-the-secret-${Date.now()}`).digest('hex');
  const w = await get(`${bbbApi}/bigbluebutton/api/${call}?checksum=${wrong}`);
  const wrongChecksum = apiAnswer(w.status, await w.text());
  const admin: NegativeFacts['admin'] = [];
  for (const path of ADMIN_PATHS) {
    const r = await fetchFn(`${greenlight}/api/v1/${path}`, { signal: AbortSignal.timeout(15_000), redirect: 'manual', headers: { Accept: 'application/json' } });
    await r.body?.cancel();
    admin.push({ path, status: r.status });
  }
  const secretIn: string[] = [];
  const pagesUnread: string[] = [];
  let pagesRead = 0;
  const look = (name: string, body: string) => {
    pagesRead++;
    if (secret && body.includes(secret)) secretIn.push(name);
  };
  const read = async (name: string, url: string): Promise<string | undefined> => {
    const r = await get(url);
    if (r.status !== 200) {
      await r.body?.cancel();
      pagesUnread.push(`${name} (HTTP ${r.status})`);
      return undefined;
    }
    const body = await r.text();
    look(name, body);
    return body;
  };
  const index = await read('Greenlight /', `${greenlight}/`);
  for (const src of index ? sameOriginScripts(index, new URL(greenlight).origin) : []) await read(`Greenlight ${new URL(src).pathname}`, src);
  for (const p of clientPages) look(p.name, p.html);
  return judgeNegative({ noChecksum, wrongChecksum, admin, pagesRead, pagesUnread, ...(secret ? { secretIn } : {}) }, !!secret);
}
