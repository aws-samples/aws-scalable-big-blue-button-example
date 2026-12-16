// The full tier's judges (L2b): each check's pass criterion on the facts a browser run measures. No browser, no network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Browser, Page } from 'playwright';
import { judgeBreakout } from '../src/checks/breakout.ts';
import { judgeCallbacks, processingCount, raisedAfter } from '../src/checks/callbacks.ts';
import { closeMeeting, FULL_IN_MEETING, notReached, runMeeting, type Session } from '../src/checks/meeting.ts';
import { judgeNotes } from '../src/checks/notes.ts';
import { allAnswered, judgePoll, tally } from '../src/checks/poll.ts';
import { exportLink, judgeExport, judgePresentation, slideRef } from '../src/checks/presentation.ts';
import { findRecording, isRecordingText, processedSince, isStopped, judgeGreenlightRecording, judgePlayback, judgeRecordingStartStop, type PlaybackFacts, playbackCheck, processingWithoutMeeting } from '../src/checks/recording.ts';
import { judgeScreen } from '../src/checks/screenshare.ts';
import { judgeWhiteboard } from '../src/checks/whiteboard.ts';
import { parseMeetings, parseRecordings, ScaleliteApi } from '../src/core/bbb-api.ts';
import { result } from '../src/core/check.ts';
import { slidesPdf } from '../src/core/pdf.ts';
import { OFFICE_SLIDE_TEXT, officeSlides } from '../src/core/pptx.ts';
import { crc32 } from 'node:zlib';

const OK = '<response><returncode>SUCCESS</returncode>';

test('the slides PDF has three pages and a cross-reference table that points at every object', () => {
  const pdf = slidesPdf(3).toString('latin1');
  assert.ok(pdf.startsWith('%PDF-1.4\n') && pdf.endsWith('%%EOF\n'));
  assert.equal(pdf.match(/\/Type \/Page /g)?.length, 3);
  assert.match(pdf, /\/Count 3/);
  for (const n of [1, 2, 3]) assert.ok(pdf.includes(`(Acceptance slide ${n}) Tj`));
  const xref = Number(pdf.match(/startxref\n(\d+)/)?.[1]);
  assert.ok(pdf.slice(xref).startsWith('xref\n0 10\n'));
  const offsets = [...pdf.slice(xref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  assert.equal(offsets.length, 9);
  offsets.forEach((o, i) => assert.ok(pdf.slice(o).startsWith(`${i + 1} 0 obj\n`), `object ${i + 1} at ${o}`));
  for (const m of pdf.matchAll(/<< \/Length (\d+) >>\nstream\n([^\n]*)\nendstream/g)) assert.equal(Number(m[1]), m[2].length);
});

test('PRES-3: the office file is a ZIP of stored parts with its slide, and slide 1 of it on every viewer passes', () => {
  const zip = officeSlides();
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50);
  const [count, size, start] = [zip.readUInt16LE(end + 10), zip.readUInt32LE(end + 12), zip.readUInt32LE(end + 16)];
  assert.equal(start + size, end);
  const names: string[] = [];
  for (let at = start, i = 0; i < count; i++) {
    const [crc, length, nameLength, offset] = [zip.readUInt32LE(at + 16), zip.readUInt32LE(at + 20), zip.readUInt16LE(at + 28), zip.readUInt32LE(at + 42)];
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString();
    const data = zip.subarray(offset + 30 + nameLength, offset + 30 + nameLength + length);
    assert.equal(crc32(data), crc, name);
    names.push(name);
    if (name === 'ppt/slides/slide1.xml') assert.ok(data.toString().includes(`<a:t>${OFFICE_SLIDE_TEXT}</a:t>`));
    at += 46 + nameLength;
  }
  assert.deepEqual(names.slice(0, 2), ['[Content_Types].xml', '_rels/.rels']);
  assert.ok(names.includes('ppt/slides/slide1.xml'));
  const old = { presentation: 'p1', page: 1 };
  assert.equal(judgePresentation([{ name: 'guest', before: old, after: { presentation: 'p3', page: 1 } }], 30_000, 1).id, 'PRES-3');
  assert.equal(judgePresentation([{ name: 'guest', before: old, after: { presentation: 'p3', page: 1 } }], 30_000, 1).status, 'pass');
  assert.equal(judgePresentation([{ name: 'guest', before: old, after: old }], 30_000, 1).status, 'fail');
  assert.equal(judgePresentation([{ name: 'guest', before: old, after: { presentation: 'p3', page: 1 } }], 61_000, 1).status, 'fail');
});

test('SCR-1: every viewer needs one more video stream while the screen is shared', () => {
  assert.equal(judgeScreen([{ name: 'guest', before: 1, during: 2 }], 900).status, 'pass');
  assert.equal(judgeScreen([{ name: 'guest', before: 1, during: 1 }], 900).status, 'fail');
  assert.equal(judgeScreen([{ name: 'guest', before: 1, during: 2 }], undefined).status, 'fail');
});

test('PRES-1 and PRES-2: slide 2 of the new presentation on every viewer; the export is a larger PDF', () => {
  const html = '<div style="background-image:url(&quot;https://g1-1.bbb.example.com/bigbluebutton/presentation/m1/m1/p2/svg/2&quot;)"></div>';
  assert.deepEqual(slideRef(html), { presentation: 'p2', page: 2 });
  assert.equal(slideRef('<div></div>'), undefined);
  const old = { presentation: 'p1', page: 1 };
  assert.equal(judgePresentation([{ name: 'guest', before: old, after: { presentation: 'p2', page: 2 } }], 20_000).status, 'pass');
  assert.equal(judgePresentation([{ name: 'guest', before: old, after: { presentation: 'p1', page: 2 } }], 20_000).status, 'fail');
  assert.equal(judgePresentation([{ name: 'guest', before: old, after: { presentation: 'p2', page: 1 } }], 20_000).status, 'fail');
  assert.equal(judgePresentation([{ name: 'guest', before: old, after: { presentation: 'p2', page: 2 } }], 61_000).status, 'fail');
  assert.equal(exportLink('<a href="/bigbluebutton/presentation/m/m/p/pdf/x/annotated_slides.pdf?a=1&amp;b=2">x</a>', 'https://g1-1.bbb.example.com/html5client/?s=1'), 'https://g1-1.bbb.example.com/bigbluebutton/presentation/m/m/p/pdf/x/annotated_slides.pdf?a=1&b=2');
  assert.equal(exportLink('<a href="/other.pdf">x</a>', 'https://g1-1.bbb.example.com/'), undefined);
  const dl = { status: 200, type: 'application/pdf', bytes: 5000, magic: '%PDF' };
  assert.equal(judgeExport(dl, 1500, 9000).status, 'pass');
  assert.equal(judgeExport({ ...dl, bytes: 1500 }, 1500, 9000).status, 'fail');
  assert.equal(judgeExport({ ...dl, status: 404 }, 1500, 9000).status, 'fail');
  assert.equal(judgeExport({ ...dl, magic: '<htm' }, 1500, 9000).status, 'fail');
  assert.equal(judgeExport(undefined, 1500, undefined).status, 'fail');
});

test('WB-1, POLL-1 and NOTES-1: the stroke, every answer and the line reach every bot', () => {
  assert.equal(judgeWhiteboard([{ name: 'moderator', before: 1, after: 2 }, { name: 'guest', before: 1, after: 2 }], 800).status, 'pass');
  assert.equal(judgeWhiteboard([{ name: 'moderator', before: 1, after: 2 }, { name: 'guest', before: 1, after: 1 }], undefined).status, 'fail');
  assert.equal(judgeWhiteboard([{ name: 'moderator', before: 1, after: 2 }, { name: 'guest', before: 1, after: 1 }], 800).status, 'fail');
  assert.ok(allAnswered('Done', 1) && allAnswered('Waiting for responses (2/2)', 2));
  assert.ok(!allAnswered('Waiting for responses (0/1)', 1) && !allAnswered('', 1));
  assert.equal(tally('Users Response acceptance-guest Yes', ['acceptance-guest'], 'Yes'), 1);
  assert.equal(tally('Users Response acceptance-guest No', ['acceptance-guest'], 'Yes'), 0);
  assert.equal(judgePoll('Done', 1, 1, 900).status, 'pass');
  assert.equal(judgePoll('Done', 0, 1, undefined).status, 'fail');
  assert.equal(judgePoll('Waiting for responses (0/1)', 1, 1, undefined).status, 'fail');
  assert.equal(judgeNotes([{ name: 'guest', ms: 1200 }]).status, 'pass');
  assert.equal(judgeNotes([{ name: 'guest' }]).status, 'fail');
});

test('BRK-1: viewers get into a breakout client and back; getMeetings lists two breakout meetings, then none', () => {
  const xml = `${OK}<meetings><meeting><meetingName>a</meetingName><isBreakout>false</isBreakout></meeting><meeting><meetingName>a (Room 1)</meetingName><isBreakout>true</isBreakout></meeting></meetings></response>`;
  assert.deepEqual(parseMeetings(xml).map((m) => m.isBreakout), [false, true]);
  const viewer = { name: 'guest', joinedMs: 4000, backInMain: true };
  assert.equal(judgeBreakout({ viewers: [viewer], listed: 2, listedAfterEnd: 0 }).status, 'pass');
  assert.equal(judgeBreakout({ viewers: [viewer] }).status, 'pass');
  assert.equal(judgeBreakout({ viewers: [viewer], listed: 1, listedAfterEnd: 0 }).status, 'fail');
  assert.equal(judgeBreakout({ viewers: [viewer], listed: 2, listedAfterEnd: 2 }).status, 'fail');
  assert.equal(judgeBreakout({ viewers: [{ ...viewer, joinedMs: undefined }], listed: 2, listedAfterEnd: 0 }).status, 'fail');
  assert.equal(judgeBreakout({ viewers: [{ ...viewer, backInMain: false }], listed: 2, listedAfterEnd: 0 }).status, 'fail');
});

test('END-1: a meeting the client cannot end is ended with the API end call, and END-1 fails', async () => {
  const page = { locator: () => ({ click: async () => Promise.reject(new Error('no leaveMeetingDropdown')) }) };
  const session = { bots: [{ name: 'moderator', page }], clientHosts: [], meet: result('MEET-1', '', 'smoke', 'pass') } as unknown as Session;
  const calls: string[] = [];
  const api = new ScaleliteApi('https://sl.example', 'not-a-real-secret', async (url) => {
    const call = new URL(url).pathname.split('/').pop() ?? '';
    calls.push(call);
    const body = call === 'end' ? '' : '<meetings><meeting><meetingName>acceptance</meetingName><meetingID>m1</meetingID></meeting></meetings>';
    return { status: 200, text: async () => `${OK}${body}</response>` };
  });
  const c = await closeMeeting(session, api, 10);
  assert.equal(c.status, 'fail');
  assert.match(c.reason ?? '', /client could not end it.*ended with the API end call/);
  assert.deepEqual(calls, ['getMeetings', 'end']);
  await assert.rejects(closeMeeting(session, undefined, 10), /no leaveMeetingDropdown/);
});

test('REC-1 to REC-4 and CB-1: the recording chain and the callbacks', () => {
  assert.ok(isRecordingText('00:03') && !isRecordingText('Start recording') && !isRecordingText(''));
  assert.ok(isStopped('Resume recording', '') && isStopped('00:41', '00:41') && !isStopped('00:41', '00:44'));
  const run = { startedText: '00:02', stoppedText: '00:40', stoppedText2: '00:40', apiRecording: true };
  assert.equal(judgeRecordingStartStop(run, true).status, 'pass');
  assert.equal(judgeRecordingStartStop({ ...run, apiRecording: false }, true).status, 'fail');
  assert.equal(judgeRecordingStartStop({ ...run, apiRecording: false }, false).status, 'pass');
  assert.equal(judgeRecordingStartStop({ ...run, startedText: 'Start recording' }, true).status, 'fail');
  assert.equal(judgeRecordingStartStop({ ...run, stoppedText2: '00:43' }, true).status, 'fail');
  assert.deepEqual(parseRecordings(`${OK}<recordings><recording><recordID>r1</recordID><state>unpublished</state><published>false</published></recording></recordings></response>`), [{ recordID: 'r1', state: 'unpublished', published: false, startTime: 0 }]);
  const recs = [{ recordID: 'old', state: 'published', published: true, startTime: 1000 }, { recordID: 'new', state: 'processing', published: false, startTime: 5000 }];
  assert.equal(processedSince(recs, 4000), undefined); // the room's older recording does not count
  assert.equal(processedSince([...recs, { ...recs[1], state: 'unpublished' }], 4000)?.recordID, 'new');
  const list = [{ record_id: 'old', visibility: 'Published', recorded_at: '2026-11-18T10:00:00Z' }, { record_id: 'r1', visibility: 'Unpublished', recorded_at: '2026-11-19T04:00:00Z' }];
  assert.equal(findRecording(list, 'r1', 0)?.record_id, 'r1');
  assert.equal(findRecording(list, undefined, Date.parse('2026-11-19T03:59:30Z'))?.record_id, 'r1');
  assert.equal(findRecording(list, undefined, Date.parse('2026-11-19T05:00:00Z')), undefined);
  assert.equal(judgeGreenlightRecording(list[1], 'unpublished', 30_000).status, 'pass');
  assert.equal(judgeGreenlightRecording(list[1], 'published', 30_000).status, 'fail');
  assert.equal(judgeGreenlightRecording(undefined, 'unpublished', 300_000).status, 'fail');
  const f: PlaybackFacts = { publishStatus: 200, listedAfterPublish: 'Published', apiPublished: true, protectable: true, protectStatus: 200, linkHasToken: true, playerStatus: 200, playerPath: '/playback/presentation/2.3/x', mediaWithCookie: 200, mediaWithout: 404, restoreStatus: 200 };
  assert.equal(judgePlayback(f, true).status, 'pass');
  for (const bad of [{ mediaWithout: 200 }, { mediaWithCookie: 404 }, { linkHasToken: false }, { protectable: false }, { apiPublished: false }, { listedAfterPublish: 'Unpublished' }, { restoreStatus: 403 }]) assert.equal(judgePlayback({ ...f, ...bad }, true).status, 'fail', JSON.stringify(bad));
  // CB-1 (V-L2b finding 1): judged on recordings_processing, which only the callbacks write.
  const cb = { before: 0, raisedMs: 2100, afterReady: 0, recordingReady: 'pass' as const };
  assert.equal(judgeCallbacks(cb).status, 'pass');
  // A stage whose meeting-ended callback never arrives: the counter does not rise, CB-1 fails.
  assert.match(judgeCallbacks({ ...cb, raisedMs: undefined }).reason ?? '', /meeting-ended callback did not reach Greenlight/);
  // Recording-ready missing: REC-3 failed, or the counter stays raised.
  assert.equal(judgeCallbacks({ ...cb, recordingReady: 'fail' }).status, 'fail');
  assert.match(judgeCallbacks({ ...cb, afterReady: 1 }).reason ?? '', /recordings_processing is 1 after the recording arrived, want 0/);
  // V-L2b V11: a value that was not read never counts.
  assert.equal(judgeCallbacks({ ...cb, before: undefined }).status, 'fail');
  // Two unread values are equal, so "back at its value" alone would pass them.
  assert.equal(judgeCallbacks({ ...cb, before: undefined, afterReady: undefined }).status, 'fail');
  assert.equal(judgeCallbacks({ ...cb, afterReady: undefined }).status, 'fail');
  assert.equal(judgeCallbacks({}).status, 'fail');
});

// regression: lead after V-L2a-2 (2026-11-19): a full-tier check that did not run must never pass as a skip.
test('the full tier runs in the meeting and after its end; a check it did not reach is an error once the meeting opened', async () => {
  const session = { bots: [], clientHosts: [], meet: result('MEET-1', 'meet', 'smoke', 'pass') } as unknown as Session;
  const pass = (id: string) => async () => result(id, id, 'smoke', 'pass');
  let endedAtSeen = 0;
  const ran = await runMeeting({
    open: async () => session,
    chat: pass('CHAT-1'),
    inMeeting: async () => [result('SCR-1', 's', 'full', 'pass')],
    close: pass('END-1'),
    afterEnd: async (_s, endedAt) => ((endedAtSeen = endedAt), [result('CB-1', 'c', 'full', 'pass')]),
  });
  assert.deepEqual(ran.checks.map((c) => c.id), ['MEET-1', 'AUD-1', 'VID-1', 'CHAT-1', 'SCR-1', 'END-1', 'CB-1']);
  assert.ok(endedAtSeen > 0 && ran.stopped === undefined);
  const broken = await runMeeting({ open: async () => session, chat: pass('CHAT-1'), inMeeting: async () => Promise.reject(new Error('no Greenlight page')), close: pass('END-1'), afterEnd: async () => [result('CB-1', 'c', 'full', 'pass')] });
  assert.deepEqual([broken.checks.map((c) => c.id), broken.stopped], [['MEET-1', 'AUD-1', 'VID-1', 'CHAT-1', 'END-1'], 'no Greenlight page']);
  const missing = notReached(broken.checks, broken.stopped);
  assert.equal(missing.length, 13);
  assert.ok(missing.every((c) => c.status === 'error' && /stopped early \(no Greenlight page\)/.test(c.reason ?? '')));
  const neverOpened = notReached([result('MEET-1', 'meet', 'smoke', 'error', 'boom')]);
  assert.ok(neverOpened.every((c) => c.status === 'skip'));
  assert.deepEqual(notReached([...ran.checks, ...Object.keys(FULL_IN_MEETING).map((id) => result(id, id, 'full', 'pass'))]), []);
});

// regression: V-L2b (2026-11-19) findings 3 and 4: REC-2 skipped without a meeting ID; REC-4 left the visibility changed on an error.
test('REC-2 without a meeting ID is an error, and REC-4 sets the visibility back even when a step throws', async () => {
  assert.equal(processingWithoutMeeting(true).status, 'error');
  assert.equal(processingWithoutMeeting(false).status, 'skip');
  const visibilities: string[] = [];
  // A Greenlight page whose room read fails after the publish.
  const gl = {
    evaluate: async (_f: unknown, [method, path, body]: [string, string, { visibility?: string }]) => {
      if (path === 'recordings/update_visibility.json') return (visibilities.push(`${method} ${body.visibility}`), { status: 200 });
      throw new Error(`Greenlight ${path} failed`);
    },
  } as unknown as Page;
  const rec = { record_id: 'r1', visibility: 'Unpublished', protectable: true };
  await assert.rejects(playbackCheck({} as Browser, gl, 'room-1', rec, 'unpublished'), /rooms\/room-1\/recordings.json failed/);
  assert.deepEqual(visibilities, ['POST Published', 'POST Unpublished']);
});

// regression: V-L2b-2 (2026-11-19) mutants W5 to W7 survived in CB-1's counter polling; two would let a broken callback pass.
test("CB-1's counter: only a readable number counts, and only a rise above the value before the end", async () => {
  /** A Greenlight page whose recordings_processing answers come from `answers`, one per read (the last repeats). */
  const page = (answers: { status: number; data?: unknown }[]) => {
    let i = 0;
    return { evaluate: async () => answers[Math.min(i++, answers.length - 1)] } as unknown as Page;
  };
  assert.equal(await processingCount(page([{ status: 200, data: 2 }]), 'r'), 2);
  assert.equal(await processingCount(page([{ status: 200, data: 0 }]), 'r'), 0);
  assert.equal(await processingCount(page([{ status: 200, data: 'x' }]), 'r'), undefined); // W7
  assert.equal(await processingCount(page([{ status: 200 }]), 'r'), undefined);
  assert.equal(await processingCount(page([{ status: 500, data: 1 }]), 'r'), undefined);
  const now = Date.now();
  assert.equal(typeof (await raisedAfter(page([{ status: 200, data: 0 }, { status: 200, data: 1 }]), 'r', 0, now, 100, 1)), 'number');
  assert.equal(await raisedAfter(page([{ status: 200, data: 0 }]), 'r', 0, Date.now(), 30, 5), undefined); // W5: unchanged
  assert.equal(await raisedAfter(page([{ status: 500 }]), 'r', 0, Date.now(), 30, 5), undefined); // W6: unreadable
  assert.equal(await raisedAfter(page([{ status: 200, data: 'x' }]), 'r', 0, Date.now(), 30, 5), undefined);
});
