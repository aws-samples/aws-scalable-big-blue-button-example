// TURN-1: a second, short meeting in which both bots may use relay candidates only (iceTransportPolicy relay, set in
// every RTCPeerConnection). Every selected candidate pair must be a relay pair, and audio and video must flow as in
// AUD-1 and VID-1. Proves that TURN works for a participant whose network allows nothing but the relay.
import type { Browser, Page } from 'playwright';
import type { ScaleliteApi } from '../core/bbb-api.ts';
import { type CheckResult, result } from '../core/check.ts';
import { readStats, recordPeerConnections } from '../core/client.ts';
import { pairTypes } from '../core/evaluate.ts';
import type { Evidence } from '../core/evidence.ts';
export { pairTypes };
import { signIn, signOut } from '../core/greenlight.ts';
import { audioCheck, videoCheck } from './media.ts';
import { closeMeeting, openMeeting, type Session } from './meeting.ts';


/** Pure. `bots` carry the selected pair types and the AUD-1 and VID-1 verdicts of the relay meeting. */
export function judgeTurn(bots: { name: string; pairs: string[] }[], audio: CheckResult, video: CheckResult): CheckResult {
  const problems: string[] = [];
  const m: Record<string, string | number | boolean> = {};
  for (const b of bots) {
    m[`${b.name} selected pairs`] = b.pairs.join(', ') || 'none';
    if (!b.pairs.length) problems.push(`${b.name} has no selected candidate pair`);
    else if (b.pairs.some((p) => p !== 'relay')) problems.push(`${b.name} uses a pair that is not relay (${b.pairs.join(', ')})`);
  }
  if (audio.status !== 'pass') problems.push(`audio over the relay: ${audio.reason ?? audio.status}`);
  if (video.status !== 'pass') problems.push(`video over the relay: ${video.reason ?? video.status}`);
  return result('TURN-1', 'forced relay: audio and video through TURN only', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

/** `evidence` (landing F16): its contexts are traced, and a failed or erred TURN-1 writes their evidence before they close. */
export async function turnCheck(browser: Browser, url: string, admin: { email: string; password: string }, friendlyId: string, api?: ScaleliteApi, evidence?: Evidence): Promise<CheckResult> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await recordPeerConnections(ctx, true);
  let session: Session | undefined;
  let page: Page | undefined;
  try {
    page = await ctx.newPage();
    const status = await signIn(page, url, admin.email, admin.password);
    if (status !== 200) throw new Error(`sign-in answered HTTP ${status}`);
    // After the sign-in: the trace holds no password (evidence.ts).
    await evidence?.watch(ctx, 'turn-moderator');
    session = await openMeeting(browser, url, page, friendlyId, api, 15, true, evidence && ((c) => evidence.watch(c, 'turn-guest')));
    const pairs = await Promise.all(session.bots.map(async (b) => ({ name: b.name, pairs: pairTypes(await readStats(b.page)) })));
    const verdict = judgeTurn(pairs, audioCheck(session.bots), videoCheck(session.bots));
    if (verdict.status === 'fail') await evidence?.capture('TURN-1');
    return verdict;
  } catch (e) {
    await evidence?.capture('TURN-1');
    throw e;
  } finally {
    if (session) await closeMeeting(session, api).catch(() => undefined);
    // Landing F16: a new session token for the administrator, so that the cookie in the trace no longer signs in.
    if (page && evidence) await signOut(page, url).catch(() => undefined);
    for (const b of session?.bots.slice(1) ?? []) await b.page.context().close().catch(() => undefined);
    await ctx.close().catch(() => undefined);
  }
}
