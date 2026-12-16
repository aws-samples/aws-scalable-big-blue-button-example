// FAIL-1's live stand-in for the browser: liveDeps.open() against a stub page that, like a real one, cannot call
// Greenlight's API while it shows about:blank. No AWS call (the SDK clients are made, never sent).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Browser } from 'playwright';
import { liveDeps } from '../src/checks/failure.ts';
import type { ScaleliteApi } from '../src/core/bbb-api.ts';
import type { Target } from '../src/core/target.ts';

const ORIGIN = 'https://conference.example.com';

/** A browser whose pages answer Greenlight's API only from a document on ORIGIN. */
function stubBrowser() {
  const rooms: { name: string; friendly_id: string }[] = [];
  const calls: string[] = [];
  const newPage = async () => {
    let url = 'about:blank';
    return {
      url: () => url,
      goto: async (u: string) => {
        url = u;
      },
      evaluate: async (_fn: unknown, [method, path, body]: [string, string, any]) => {
        // fetch('/api/v1/...') from about:blank has no origin: the browser refuses it, nothing reaches Greenlight.
        if (!url.startsWith(ORIGIN)) throw new TypeError(`Failed to execute 'fetch': the URL /api/v1/${path} is invalid (page ${url})`);
        calls.push(`${method} ${path}`);
        if (path === 'sessions.json' && method === 'POST') return { status: 200 };
        if (path === 'sessions.json') return { status: 200, data: { id: 'u1' } };
        if (path === 'rooms.json' && method === 'GET') return { status: 200, data: rooms };
        if (path === 'rooms.json' && method === 'POST') {
          rooms.push({ name: body.room.name, friendly_id: `f-${rooms.length + 1}` });
          return { status: 201 };
        }
        return { status: 404 };
      },
      getByRole: () => ({
        click: async () => {
          url = 'https://g1-3.bbb.example.com/html5client/join';
        },
      }),
      waitForURL: async () => undefined,
      locator: () => ({ waitFor: async () => undefined }),
    };
  };
  const browser = { newContext: async () => ({ newPage, close: async () => undefined }) } as unknown as Browser;
  return { browser, calls, rooms };
}

// regression: FAIL-1 on test1 (2026-11-20) every try after the first called Greenlight's API from about:blank and never reached Greenlight
test('FAIL-1 opens a meeting in a new room on every try, not only on the first', async () => {
  const target = { name: 't', schemaVersion: 2, greenlight: { url: ORIGIN, admin: { secretArn: 'x' } }, bbbApi: { url: 'https://scalelite.example.com' }, aws: { account: '123456789012', region: 'eu-central-1' }, hosts: { ec2Filter: [{ name: 'tag:stage', values: ['t'] }] } } as unknown as Target;
  const s = stubBrowser();
  const deps = await liveDeps(s.browser, target, { email: 'a@example.com', password: 'p' }, {} as ScaleliteApi);
  assert.equal(await deps.open('acceptance-fail1', 1000), 'g1-3.bbb.example.com');
  assert.equal(await deps.open('acceptance-fail1-after-x-1', 1000), 'g1-3.bbb.example.com');
  assert.equal(await deps.open('acceptance-fail1-after-x-2', 1000), 'g1-3.bbb.example.com');
  assert.deepEqual(s.rooms.map((r) => r.name), ['acceptance-fail1', 'acceptance-fail1-after-x-1', 'acceptance-fail1-after-x-2']);
  // Signed in once; each new room was looked up and made from Greenlight's own page.
  assert.equal(s.calls.filter((c) => c === 'POST sessions.json').length, 1);
  assert.equal(s.calls.filter((c) => c === 'POST rooms.json').length, 3);
});
