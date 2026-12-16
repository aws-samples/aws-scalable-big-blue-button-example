// Landing F16 (stage proof PE2f, finding F1): what a failed browser check leaves in --out, against fake browser
// contexts and pages. No browser, no network.
// regression: PE2f-F1 (stage pe2, 2026-12-07): MEET-1 failed from 21:11Z in every run and left one line of evidence.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserContext } from 'playwright';
import { runMeeting, type Session } from '../src/checks/meeting.ts';
import { result } from '../src/core/check.ts';
import { Evidence, MAX_LINES, slotOfHost, slotsOf } from '../src/core/evidence.ts';
import { Redactor } from '../src/core/redact.ts';

type Handler = (x: any) => void;
/** A page that records its listeners, so a test can fire the events a browser would. */
function fakePage(url: string, screenshotFails = false) {
  const on = new Map<string, Handler[]>();
  const frame = { url: () => url };
  return {
    url: () => url,
    mainFrame: () => frame,
    on: (event: string, h: Handler) => on.set(event, [...(on.get(event) ?? []), h]),
    emit: (event: string, x: any) => (on.get(event) ?? []).forEach((h) => h(x)),
    frame,
    screenshot: async ({ path }: { path: string }) => {
      if (screenshotFails) throw new Error('page closed');
      writeFileSync(path, 'png');
    },
  };
}
function fakeContext(pages: ReturnType<typeof fakePage>[]) {
  const on = new Map<string, Handler[]>();
  const calls: string[] = [];
  return {
    calls,
    pages: () => pages,
    on: (event: string, h: Handler) => on.set(event, [...(on.get(event) ?? []), h]),
    emit: (event: string, x?: any) => (on.get(event) ?? []).forEach((h) => h(x)),
    tracing: {
      start: async (o: { screenshots: boolean; snapshots: boolean }) => { calls.push(`start ${o.screenshots} ${o.snapshots}`); },
      startChunk: async () => { calls.push('startChunk'); },
      stopChunk: async ({ path }: { path: string }) => { calls.push('stopChunk'); writeFileSync(path, 'zip'); },
      stop: async () => { calls.push('stop'); },
    },
  };
}
const asCtx = (c: ReturnType<typeof fakeContext>) => c as unknown as BrowserContext;

test('slotOfHost and slotsOf name the slot of a BigBlueButton host, and nothing else', () => {
  assert.equal(slotOfHost('g1-2.bbb.example.org'), 'g1-2');
  assert.equal(slotOfHost('g12-30.bbb.example.org:443'), 'g12-30');
  for (const h of ['conference.example.org', 'scalelite.example.org', 'g1-2.example.org', 'g0-1.bbb.example.org', 'xg1-2.bbb.example.org']) assert.equal(slotOfHost(h), undefined, h);
  assert.deepEqual(slotsOf(['https://conference.example.org/rooms/x', 'https://g1-2.bbb.example.org/html5client/join?sessionToken=t', 'not a url', 'https://g1-2.bbb.example.org/x', 'https://g1-1.bbb.example.org/']), ['g1-2', 'g1-1']);
});

test('a capture writes a screenshot of every page, a redacted console log with the slot, and the trace since the last capture', async () => {
  const out = mkdtempSync(join(tmpdir(), 'evidence-'));
  const redactor = new Redactor();
  redactor.add('a-known-secret-value');
  const logs: string[] = [];
  const ev = new Evidence(out, redactor, (l) => logs.push(l), () => new Date('2026-12-08T00:00:00Z'));
  const client = fakePage('https://g1-2.bbb.example.org/html5client/join?sessionToken=abc123');
  const gl = fakePage('https://conference.example.org/rooms/abc-def');
  const moderator = fakeContext([gl]);
  await ev.watch(asCtx(moderator), 'moderator');
  assert.deepEqual(moderator.calls, ['start true true', 'startChunk'], 'screenshots and DOM snapshots');
  moderator.emit('page', client);
  (moderator.pages() as unknown[]).push(client);
  client.emit('console', { type: () => 'error', text: () => 'WebSocket to wss://g1-2.bbb.example.org/graphql?token=xyz failed, a-known-secret-value' });
  client.emit('pageerror', new Error('boom'));
  client.emit('requestfailed', { method: () => 'GET', url: () => 'https://g1-2.bbb.example.org/bigbluebutton/api/join?checksum=c0ffee', failure: () => ({ errorText: 'net::ERR_TIMED_OUT' }) });
  client.emit('response', { status: () => 200, request: () => ({ method: () => 'GET' }), url: () => 'https://g1-2.bbb.example.org/ok' });
  client.emit('response', { status: () => 502, request: () => ({ method: () => 'POST' }), url: () => 'https://g1-2.bbb.example.org/bad?x=1' });
  client.emit('framenavigated', client.frame);
  client.emit('framenavigated', { url: () => 'https://g1-2.bbb.example.org/iframe' });
  // A closed context is left out.
  const gone = fakeContext([fakePage('https://conference.example.org/')]);
  await ev.watch(asCtx(gone), 'guest');
  gone.emit('close');

  const files = await ev.capture('MEET-1', { 'moderator join ms': 61000 });
  assert.deepEqual(files, ['MEET-1-moderator-page1.png', 'MEET-1-moderator-page2.png', 'MEET-1-moderator-console.log', 'MEET-1-moderator-trace.zip']);
  for (const f of files) assert.ok(existsSync(join(out, f)), f);
  const text = readFileSync(join(out, 'MEET-1-moderator-console.log'), 'utf8');
  assert.match(text, /^MEET-1, context moderator, written 2026-12-08T00:00:00.000Z\nmoderator join ms: 61000\nslots: g1-2\npage1: https:\/\/conference.example.org\/rooms\/abc-def\npage2: https:\/\/g1-2.bbb.example.org\/html5client\/join\?\(cut\)\nnavigations:\n/);
  assert.match(text, /console.error WebSocket to wss:\/\/g1-2.bbb.example.org\/graphql\?\(cut\) failed, <secret>/);
  assert.match(text, /pageerror boom/);
  assert.match(text, /requestfailed GET https:\/\/g1-2.bbb.example.org\/bigbluebutton\/api\/join\?\(cut\) net::ERR_TIMED_OUT/);
  assert.match(text, /http 502 POST https:\/\/g1-2.bbb.example.org\/bad\?\(cut\)/);
  assert.doesNotMatch(text, /abc123|c0ffee|xyz|a-known-secret-value|\/ok|iframe/, 'no query, no secret, no answer below 400, no sub-frame');
  assert.deepEqual(moderator.calls.slice(2), ['stopChunk', 'startChunk'], 'the chunk is written and the next one starts');
  assert.deepEqual(gone.calls, ['start true true', 'startChunk']);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^MEET-1 evidence moderator: slot g1-2; page1 https:\/\/conference.example.org\/rooms\/abc-def; page2 https:\/\/g1-2.bbb.example.org\/html5client\/join\?\(cut\)$/);
  assert.deepEqual(ev.files, files);

  await ev.close();
  assert.equal(moderator.calls.at(-1), 'stop', 'the open context ends its trace without writing it');
  assert.equal(gone.calls.at(-1), 'startChunk', 'a closed context is not touched');
});

test('a capture leaves out what fails (a closed page, a trace that cannot be written) and keeps only the newest lines', async () => {
  const out = mkdtempSync(join(tmpdir(), 'evidence-'));
  let t = 0;
  const ev = new Evidence(out, new Redactor(), () => {}, () => new Date(t++));
  const page = fakePage('https://conference.example.org/', true);
  const ctx = fakeContext([page]);
  ctx.tracing.stopChunk = async () => { throw new Error('trace failed'); };
  await ev.watch(asCtx(ctx), 'guest');
  for (let i = 0; i < MAX_LINES + 10; i++) page.emit('pageerror', new Error(`e${i}`));
  assert.deepEqual(await ev.capture('CHAT-1'), ['CHAT-1-guest-console.log']);
  const lines = readFileSync(join(out, 'CHAT-1-guest-console.log'), 'utf8').split('\n').filter((l) => l.includes('pageerror'));
  assert.equal(lines.length, MAX_LINES);
  assert.match(lines[0], / pageerror e10$/);
});

// regression: PE2g-F2 (stage pe2, 2026-12-08, landing F17): TURN-1 erred with "Target page, context or browser has been
// closed", and the capture wrote no file and no note.
test('a capture that cannot write says so and why, in notes and in the log line: closed contexts, a closed page, a failed trace', async () => {
  const out = mkdtempSync(join(tmpdir(), 'evidence-'));
  const logs: string[] = [];
  const ev = new Evidence(out, new Redactor(), (l) => logs.push(l));
  assert.deepEqual(await ev.capture('MEET-1'), []);
  assert.deepEqual(ev.notes, ['MEET-1 evidence not captured: no browser context was watched']);

  const moderator = fakeContext([fakePage('https://conference.example.org/')]);
  const guest = fakeContext([fakePage('https://g1-1.bbb.example.org/html5client/join?sessionToken=abc123')]);
  await ev.watch(asCtx(moderator), 'turn-moderator');
  await ev.watch(asCtx(guest), 'turn-guest');
  moderator.emit('close');
  guest.emit('close');
  logs.length = 0;
  assert.deepEqual(await ev.capture('TURN-1'), []);
  assert.equal(ev.notes[1], 'TURN-1 evidence not captured: every watched browser context was already closed (turn-moderator, turn-guest)');
  assert.deepEqual(logs, [ev.notes[1]], 'the stdout line says the same');

  // An open context whose page is closed (the browser went away before its close event) and whose trace fails.
  const closed = 'page.screenshot: Target page, context or browser has been closed\nCall log: …';
  const page = fakePage('https://g1-2.bbb.example.org/html5client/join?sessionToken=abc123');
  page.screenshot = async () => { throw new Error(closed); };
  const late = fakeContext([page]);
  late.tracing.stopChunk = async () => { throw new Error('tracing.stopChunk: Target page, context or browser has been closed'); };
  await ev.watch(asCtx(late), 'moderator');
  assert.deepEqual(await ev.capture('MEET-1'), ['MEET-1-moderator-console.log']);
  assert.deepEqual(ev.notes.slice(2), [
    'MEET-1 evidence moderator: MEET-1-moderator-page1.png not captured: page.screenshot: Target page, context or browser has been closed',
    'MEET-1 evidence moderator: MEET-1-moderator-trace.zip not captured: tracing.stopChunk: Target page, context or browser has been closed',
  ]);
  assert.doesNotMatch(ev.notes.join('\n'), /abc123/);
});

test('the redactor cuts a token outside a URL: a JSON field, JSON-escaped, key=value and key: value', () => {
  const r = new Redactor();
  assert.equal(r.text('console.log {"sessionToken":"t0k3nA","authToken":"t0k3nB","meetingId":"m1"}'), 'console.log {"sessionToken":"(cut)","authToken":"(cut)","meetingId":"m1"}');
  assert.equal(r.text('console.debug "{\\"sessionToken\\": \\"t0k3nC\\"}"'), 'console.debug "{\\"sessionToken\\": \\"(cut)\\"}"');
  assert.equal(r.text('join sessionToken=t0k3nD&x=1 checksum=c0ffee; authToken: t0k3nE, SessionToken = t0k3nF'), 'join sessionToken=(cut)&x=1 checksum=(cut); authToken: (cut), SessionToken = (cut)');
  // Words that only name a token keep their text: Scalelite's refusal, a check's measurement.
  assert.equal(r.text('FAILED/checksumError; API without checksum FAILED; wrongChecksum=1; Session token replaced.'), 'FAILED/checksumError; API without checksum FAILED; wrongChecksum=1; Session token replaced.');
});

const bot = { name: 'moderator', page: {} } as Session['bots'][number];
const session: Session = { bots: [bot, { ...bot, name: 'guest' }], clientHosts: ['g1-1.bbb.example.org'], meet: result('MEET-1', 'start', 'smoke', 'pass') };

test('runMeeting: a failed open is captured as MEET-1 before the abandon; later failures by their step, passes not at all', async () => {
  const order: string[] = [];
  const failedOpen = await runMeeting({
    open: async () => { throw new Error('locator.click: Timeout 60000ms exceeded.'); },
    chat: async () => result('CHAT-1', 'chat', 'smoke', 'pass'),
    close: async () => result('END-1', 'end', 'smoke', 'pass'),
    capture: async (id) => { order.push(`capture ${id}`); },
    abandon: async () => { order.push('abandon'); },
  });
  assert.deepEqual(order, ['capture MEET-1', 'abandon']);
  assert.equal(failedOpen.checks[0].status, 'error');

  const captured: string[] = [];
  await runMeeting({
    open: async () => session,
    chat: async () => result('CHAT-1', 'chat', 'smoke', 'fail', 'not seen'),
    inMeeting: async () => [result('SCR-1', 'screen', 'full', 'pass'), result('WB-1', 'whiteboard', 'full', 'fail'), result('POLL-1', 'poll', 'full', 'error')],
    close: async () => { throw new Error('no end button'); },
    afterEnd: async () => [result('REC-2', 'processing', 'full', 'pass')],
    capture: async (id) => { captured.push(id); throw new Error('a capture that fails stops nothing'); },
  });
  // AUD-1 and VID-1 fail without media facts (no getStats readings in this fake session).
  assert.deepEqual(captured, ['AUD-1_VID-1', 'CHAT-1', 'WB-1_POLL-1', 'END-1']);
});
