// Greenlight steps of a bot: sign-in, the test room, Start Meeting (moderator) and the room link (guest).
// Sign-in goes through Greenlight's own JSON API from inside its page (its CSRF token and cookie), so the password is
// never typed into a form, never on a screenshot and never in an error message.
import type { Page } from 'playwright';

export interface GlResult {
  status: number;
  data?: unknown;
  errors?: unknown;
}

export async function glApi(page: Page, method: string, path: string, body?: unknown): Promise<GlResult> {
  return page.evaluate(
    async ([method, path, body]) => {
      const token = document.querySelector('[name=csrf-token]')?.getAttribute('content') ?? '';
      const r = await fetch(`/api/v1/${path}`, {
        method,
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-TOKEN': token },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let j: { data?: unknown; errors?: unknown } | null = null;
      try {
        j = await r.json();
      } catch {
        // no JSON body
      }
      return { status: r.status, data: j?.data, errors: j?.errors };
    },
    [method, path, body] as const,
  );
}

/** Signs in and returns the HTTP status (200 on success). The result body is dropped. */
export async function signIn(page: Page, origin: string, email: string, password: string): Promise<number> {
  await page.goto(`${origin}/`);
  const r = await glApi(page, 'POST', 'sessions.json', { session: { email, password, extend_session: false } });
  await page.goto(`${origin}/`);
  return r.status;
}

/** Returns the friendly id of the signed-in user's room `name`, created when missing. */
export async function ensureRoom(page: Page, name: string): Promise<{ friendlyId: string; created: boolean }> {
  const find = async () => {
    const r = await glApi(page, 'GET', 'rooms.json');
    if (r.status !== 200) throw new Error(`Greenlight rooms: HTTP ${r.status}`);
    return (r.data as { name: string; friendly_id: string }[]).find((x) => x.name === name)?.friendly_id;
  };
  const found = await find();
  if (found) return { friendlyId: found, created: false };
  const me = await glApi(page, 'GET', 'sessions.json');
  const userId = (me.data as { id?: string } | undefined)?.id;
  const c = await glApi(page, 'POST', 'rooms.json', { room: { name, user_id: userId } });
  if (c.status !== 201) throw new Error(`Greenlight create room: HTTP ${c.status} ${JSON.stringify(c.errors ?? '')}`);
  const id = await find();
  if (!id) throw new Error('Greenlight create room: room not listed after create');
  return { friendlyId: id, created: true };
}

const leftOrigin = (origin: string) => (u: URL) => !u.href.startsWith(origin);

/** Moderator: the room page's Start Meeting button, until the browser is on the BigBlueButton client. */
export async function startMeeting(page: Page, origin: string, friendlyId: string, timeoutMs: number): Promise<void> {
  await page.goto(`${origin}/rooms/${friendlyId}`);
  await page.getByRole('button', { name: /start meeting/i }).click({ timeout: timeoutMs });
  await page.waitForURL(leftOrigin(origin), { timeout: timeoutMs });
}

/** Guest: the room link without sign-in, name, recording consent when asked, Join Meeting. */
export async function joinAsGuest(page: Page, origin: string, friendlyId: string, name: string, timeoutMs: number): Promise<void> {
  await page.goto(`${origin}/rooms/${friendlyId}/join`);
  await page.locator('#joinFormName').fill(name, { timeout: timeoutMs });
  const consent = page.locator('#consentCheck');
  if (await consent.count()) await consent.check();
  await page.getByRole('button', { name: /join meeting/i }).click();
  await page.waitForURL(leftOrigin(origin), { timeout: timeoutMs });
}

export async function signOut(page: Page, origin: string): Promise<number> {
  await page.goto(`${origin}/`);
  return (await glApi(page, 'DELETE', 'sessions/signout.json')).status;
}
