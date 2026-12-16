// POLL-1: the moderator starts a Yes/No/Abstention poll, every viewer answers Yes; the moderator's poll status must
// say that all answered and its live result must list every viewer with Yes; then the moderator publishes the result.
import type { Page } from 'playwright';
import { type CheckResult, result } from '../core/check.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LIMIT_MS = 20_000;

/** Pure: the moderator's poll status says every viewer answered: "Done", or a count "(n/n)" while it still waits. */
export function allAnswered(status: string, viewers: number): boolean {
  const m = status.match(/\((\d+)\s*\/\s*(\d+)\)/);
  return m ? Number(m[1]) === viewers && Number(m[2]) === viewers : /\bdone\b/i.test(status);
}

/** Pure: how many of the viewers the live result table lists with `answer`. */
export function tally(live: string, names: string[], answer: string): number {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return names.filter((n) => new RegExp(`${esc(n)}\\s*${esc(answer)}`).test(live)).length;
}

export function judgePoll(status: string, counted: number, answers: number, ms: number | undefined): CheckResult {
  const m: Record<string, string | number | boolean> = { answers, 'listed with their answer': counted, status: status || 'none', 'answers counted ms': ms ?? 'not reached' };
  const problems: string[] = [];
  if (!allAnswered(status, answers)) problems.push(`the moderator's poll status says "${status || 'nothing'}", not that all ${answers} answered`);
  if (counted !== answers) problems.push(`the live result lists ${counted} of ${answers} answers`);
  return result('POLL-1', 'a poll: every answer is counted', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

/** `viewers` carry the name the meeting shows for them; each answers Yes. */
export async function pollCheck(moderator: Page, viewers: { page: Page; displayName: string }[], timeoutMs = 30_000): Promise<CheckResult> {
  await moderator.locator('[data-test=pollSidebarButton]').click({ timeout: timeoutMs });
  await moderator.locator('[data-test=pollYesNoAbstentionBtn]').click({ timeout: timeoutMs });
  await moderator.locator('[data-test=startPoll]').click({ timeout: timeoutMs });
  const t0 = Date.now();
  for (const v of viewers) await v.page.locator('[data-test=pollAnswerOption]').filter({ hasText: /^\s*Yes\s*$/ }).first().click({ timeout: timeoutMs });
  const names = viewers.map((v) => v.displayName);
  let status = '';
  let counted = 0;
  let ms: number | undefined;
  do {
    status = (await moderator.locator('[data-test=pollStatus]').first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    // The live result is a table "Users / Response" in the poll panel.
    counted = tally(await moderator.locator('[data-test=sidebarContentMain]').first().innerText().catch(() => ''), names, 'Yes');
    if (allAnswered(status, viewers.length) && counted === viewers.length) {
      ms = Date.now() - t0;
      break;
    }
    await sleep(500);
  } while (Date.now() - t0 < LIMIT_MS);
  await moderator.locator('[data-test=publishPollingLabel]').click({ timeout: 5000 }).catch(() => moderator.locator('[data-test=cancelPollLabel]').click({ timeout: 5000 }).catch(() => undefined));
  return judgePoll(status, counted, viewers.length, ms);
}
