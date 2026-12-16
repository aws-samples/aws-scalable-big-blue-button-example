// SCR-1: the moderator (the presenter) shares the screen; every viewer must receive one more rising video stream than
// before (the cameras are already on). Chromium's fake capture source gives the picture: cli.ts starts the browser
// with --auto-select-desktop-capture-source, so getDisplayMedia needs no dialog.
import type { Page } from 'playwright';
import { type CheckResult, result } from '../core/check.ts';
import { readStats } from '../core/client.ts';
import { windowFacts } from '../core/evaluate.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const WINDOW_MS = 6000;

/** Rising inbound video streams of a page over a short window. */
async function risingVideo(page: Page): Promise<number> {
  const s1 = await readStats(page);
  await sleep(WINDOW_MS);
  return windowFacts(s1, await readStats(page)).inVideoRising;
}

/** Pure: every viewer receives at least one rising video stream more while the screen is shared. */
export function judgeScreen(viewers: { name: string; before: number; during: number }[], startMs: number | undefined): CheckResult {
  const problems: string[] = [];
  const m: Record<string, string | number | boolean> = { 'share start ms': startMs ?? 'not started' };
  if (startMs === undefined) problems.push('the client did not show the stop-sharing button');
  for (const v of viewers) {
    m[`${v.name} video streams before`] = v.before;
    m[`${v.name} video streams while sharing`] = v.during;
    if (v.during < v.before + 1) problems.push(`${v.name} receives ${v.during} video streams while sharing, want at least ${v.before + 1}`);
  }
  return result('SCR-1', 'screen sharing reaches every viewer', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

export async function screenShareCheck(presenter: Page, viewers: { name: string; page: Page }[], timeoutMs = 30_000): Promise<CheckResult> {
  const before = await Promise.all(viewers.map((v) => risingVideo(v.page)));
  const t0 = Date.now();
  await presenter.locator('[data-test=startScreenShare]').click({ timeout: timeoutMs });
  const stop = presenter.locator('[data-test=stopScreenShare]');
  const startMs = await stop.waitFor({ state: 'visible', timeout: timeoutMs }).then(
    () => Date.now() - t0,
    () => undefined,
  );
  await sleep(3000);
  const during = await Promise.all(viewers.map((v) => risingVideo(v.page)));
  if (startMs !== undefined) await stop.click({ timeout: timeoutMs }).catch(() => undefined);
  return judgeScreen(viewers.map((v, i) => ({ name: v.name, before: before[i], during: during[i] })), startMs);
}
