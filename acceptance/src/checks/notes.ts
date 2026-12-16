// NOTES-1: the moderator types a line into the shared notes; every viewer must see it within 15 s.
import type { Page } from 'playwright';
import { type CheckResult, result } from '../core/check.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LIMIT_MS = 15_000;

/** Pure: every viewer saw the line, in time. */
export function judgeNotes(seen: { name: string; ms?: number }[]): CheckResult {
  const problems = seen.filter((s) => s.ms === undefined).map((s) => `${s.name} does not see the line within ${LIMIT_MS} ms`);
  const m = Object.fromEntries(seen.map((s) => [`${s.name} sees it after ms`, s.ms ?? 'not seen'] as const));
  return result('NOTES-1', 'shared notes reach every viewer', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

export async function notesCheck(moderator: Page, viewers: { name: string; page: Page }[], line: string, timeoutMs = 30_000): Promise<CheckResult> {
  await moderator.locator('[data-test=sharedNotesSidebarButton]').click({ timeout: timeoutMs });
  const editor = moderator.locator('[data-test=notes] [contenteditable=true]').first();
  await editor.click({ timeout: timeoutMs });
  await Promise.all(viewers.map((v) => v.page.locator('[data-test=sharedNotesSidebarButton]').click({ timeout: timeoutMs })));
  const t0 = Date.now();
  await moderator.keyboard.type(line);
  const seen: { name: string; ms?: number }[] = viewers.map((v) => ({ name: v.name }));
  while (seen.some((s) => s.ms === undefined) && Date.now() - t0 < LIMIT_MS) {
    await Promise.all(
      viewers.map(async (v, i) => {
        if (seen[i].ms === undefined && (await v.page.locator('[data-test=notes]').innerText().catch(() => '')).includes(line)) seen[i].ms = Date.now() - t0;
      }),
    );
    await sleep(250);
  }
  return judgeNotes(seen);
}
