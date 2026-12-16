// CHAT-1: every bot sends one public chat message; every bot must see all of them.
import type { Page } from 'playwright';
import { type CheckResult, result } from '../core/check.ts';
import { chatSeen, sendChat } from '../core/client.ts';

export async function chatCheck(pages: { name: string; page: Page }[], prefix: string, timeoutMs = 15_000): Promise<CheckResult> {
  await Promise.all(pages.map((p, i) => sendChat(p.page, `${prefix}${String(i).padStart(2, '0')} hello`)));
  const t0 = Date.now();
  let seen: number[] = [];
  do {
    seen = await Promise.all(pages.map((p) => chatSeen(p.page, prefix)));
    if (seen.every((n) => n >= pages.length)) break;
    await new Promise((r) => setTimeout(r, 1000));
  } while (Date.now() - t0 < timeoutMs);
  const m = Object.fromEntries(pages.map((p, i) => [`${p.name} saw`, seen[i]]));
  const ok = seen.every((n) => n >= pages.length);
  return result('CHAT-1', 'public chat reaches everyone', 'smoke', ok ? 'pass' : 'fail', ok ? undefined : `not every bot saw all ${pages.length} messages within ${timeoutMs} ms`, { ...m, ms: Date.now() - t0 });
}
