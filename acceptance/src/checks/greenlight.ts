// GL-1: the administrator signs in to Greenlight and the suite's room exists (created when missing).
import type { Page } from 'playwright';
import { type CheckResult, result } from '../core/check.ts';
import { ensureRoom, signIn } from '../core/greenlight.ts';

export const ROOM = 'acceptance';

export async function greenlightCheck(page: Page, url: string, admin: { email: string; password: string }): Promise<{ check: CheckResult; friendlyId?: string }> {
  const status = await signIn(page, url, admin.email, admin.password);
  if (status !== 200) return { check: result('GL-1', 'administrator sign-in and room', 'smoke', 'fail', `sign-in answered HTTP ${status}`, { signIn: status }) };
  const room = await ensureRoom(page, ROOM);
  return { check: result('GL-1', 'administrator sign-in and room', 'smoke', 'pass', undefined, { signIn: status, room: ROOM, created: room.created }), friendlyId: room.friendlyId };
}
