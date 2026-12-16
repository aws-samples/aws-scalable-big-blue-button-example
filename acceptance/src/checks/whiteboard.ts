// WB-1: the presenter draws one stroke with the pen; every bot's whiteboard must then show one shape more than before.
// Needs a viewport of at least 1600x1000: at 1400x900 the actions bar covers the pen of the tool bar.
import type { Page } from 'playwright';
import { type CheckResult, result } from '../core/check.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LIMIT_MS = 10_000;
const shapes = (page: Page) => page.$$eval('.tl-shape', (es) => es.length).catch(() => 0);

/** Pure: every bot shows more shapes after the stroke than before. */
export function judgeWhiteboard(bots: { name: string; before: number; after: number }[], ms: number | undefined): CheckResult {
  const problems = bots.filter((b) => b.after <= b.before).map((b) => `${b.name} shows ${b.after} shapes, ${b.before} before the stroke`);
  if (ms === undefined) problems.push(`the stroke did not reach every bot within ${LIMIT_MS} ms`);
  const m: Record<string, string | number | boolean> = { 'stroke to every bot ms': ms ?? 'not reached' };
  for (const b of bots) m[`${b.name} shapes before/after`] = `${b.before}/${b.after}`;
  return result('WB-1', 'a stroke on the whiteboard reaches every bot', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

export async function whiteboardCheck(bots: { name: string; page: Page }[], timeoutMs = 30_000): Promise<CheckResult> {
  const presenter = bots[0].page;
  const before = await Promise.all(bots.map((b) => shapes(b.page)));
  await presenter.locator('[data-testid="tools.draw"]').click({ timeout: timeoutMs });
  const box = await presenter.locator('.tl-canvas, [data-testid=canvas]').first().boundingBox();
  if (!box) throw new Error('no whiteboard canvas on the presenter page');
  const t0 = Date.now();
  await presenter.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5);
  await presenter.mouse.down();
  for (let i = 1; i <= 12; i++) await presenter.mouse.move(box.x + box.width * (0.3 + i * 0.03), box.y + box.height * (0.5 + (i % 2 ? 0.05 : -0.05)));
  await presenter.mouse.up();
  let after: number[] = [];
  let ms: number | undefined;
  do {
    after = await Promise.all(bots.map((b) => shapes(b.page)));
    if (after.every((n, i) => n > before[i])) {
      ms = Date.now() - t0;
      break;
    }
    await sleep(250);
  } while (Date.now() - t0 < LIMIT_MS);
  await presenter.locator('[data-testid="tools.select"]').click({ timeout: 5000 }).catch(() => undefined);
  return judgeWhiteboard(bots.map((b, i) => ({ name: b.name, before: before[i], after: after[i] })), ms);
}
