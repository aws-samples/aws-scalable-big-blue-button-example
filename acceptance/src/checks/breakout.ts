// BRK-1: the moderator opens two breakout rooms with random assignment; every viewer accepts the invitation and its
// breakout client loads; with the API secret, getMeetings must list two breakout meetings while they run. The
// moderator then ends them; the breakout meetings must leave getMeetings and every viewer's main client must still
// be in the meeting.
import type { Page } from 'playwright';
import type { ScaleliteApi } from '../core/bbb-api.ts';
import { type CheckResult, result } from '../core/check.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LIMIT_MS = 60_000;
const ROOMS = 2;

export interface BreakoutFacts {
  viewers: { name: string; joinedMs?: number; error?: string; backInMain: boolean }[];
  /** Breakout meetings in getMeetings while they ran, and after the end; undefined without the API secret. */
  listed?: number;
  listedAfterEnd?: number;
}

export function judgeBreakout(f: BreakoutFacts): CheckResult {
  const problems: string[] = [];
  const m: Record<string, string | number | boolean> = {};
  for (const v of f.viewers) {
    m[`${v.name} breakout client ms`] = v.joinedMs ?? 'not loaded';
    m[`${v.name} back in the main meeting`] = v.backInMain;
    if (v.joinedMs === undefined) problems.push(`${v.name}: the breakout client did not load within ${LIMIT_MS} ms${v.error ? ` (${v.error})` : ''}`);
    if (!v.backInMain) problems.push(`${v.name} is not in the main meeting after the breakout rooms ended`);
  }
  if (f.listed === undefined) m.getMeetings = 'not checked (no API secret in the target)';
  else {
    m['breakout meetings listed'] = f.listed;
    m['breakout meetings after the end'] = f.listedAfterEnd ?? 'not read';
    if (f.listed !== ROOMS) problems.push(`getMeetings lists ${f.listed} breakout meetings, want ${ROOMS}`);
    if (f.listedAfterEnd !== 0) problems.push(`getMeetings still lists ${f.listedAfterEnd} breakout meetings ${LIMIT_MS} ms after the end`);
  }
  return result('BRK-1', 'breakout rooms: open, move, return', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

const breakouts = async (api: ScaleliteApi) => (await api.meetings()).filter((x) => x.isBreakout).length;

export async function breakoutCheck(moderator: Page, viewers: { name: string; page: Page }[], api?: ScaleliteApi, timeoutMs = 30_000): Promise<CheckResult> {
  await moderator.locator('[data-test=breakoutroomSidebarButton]').click({ timeout: timeoutMs });
  await moderator.locator('[data-test=randomlyAssign]').click({ timeout: timeoutMs });
  const t0 = Date.now();
  await moderator.locator('[data-test=createBreakoutRoomsButton]').click({ timeout: timeoutMs });
  const facts: BreakoutFacts = { viewers: viewers.map((v) => ({ name: v.name, backInMain: false })) };
  const rooms: Page[] = [];
  await Promise.all(
    viewers.map(async (v, i) => {
      let stage = 'invitation';
      try {
        await v.page.locator('[data-test=breakoutJoinConfirmationDialog]').waitFor({ state: 'visible', timeout: LIMIT_MS });
        stage = 'new tab';
        const opened = v.page.context().waitForEvent('page', { timeout: LIMIT_MS });
        await v.page.locator('[data-test=breakoutJoinConfirmationDialog] [data-test=modalConfirmButton]').click({ timeout: timeoutMs });
        const room = await opened;
        rooms.push(room);
        stage = 'breakout client';
        // Only a breakout client has the button back to the main room (in its menu, so it need not be visible).
        await room.locator('[data-test=returnToMainRoomButton]').first().waitFor({ state: 'attached', timeout: LIMIT_MS });
        facts.viewers[i].joinedMs = Date.now() - t0;
      } catch (e) {
        facts.viewers[i].error = `${stage}: ${String((e as Error).message ?? e).split('\n')[0].slice(0, 200)}`; // named by judgeBreakout
      }
    }),
  );
  if (api) {
    do {
      facts.listed = await breakouts(api);
      if (facts.listed >= ROOMS) break;
      await sleep(2000);
    } while (Date.now() - t0 < LIMIT_MS);
  }
  await moderator.locator('[data-test=finishBreakoutButton]').click({ timeout: timeoutMs });
  const t1 = Date.now();
  if (api) {
    do {
      facts.listedAfterEnd = await breakouts(api);
      if (facts.listedAfterEnd === 0) break;
      await sleep(2000);
    } while (Date.now() - t1 < LIMIT_MS);
  }
  await sleep(3000);
  await Promise.all(viewers.map(async (v, i) => (facts.viewers[i].backInMain = await v.page.locator('[data-test=presentationContainer]').first().isVisible().catch(() => false))));
  await Promise.all(rooms.map((r) => r.close().catch(() => undefined)));
  return judgeBreakout(facts);
}
