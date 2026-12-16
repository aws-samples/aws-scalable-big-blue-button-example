// The retention run (src/handlers/retention.ts) against the fake world of fake-cloud.ts: its own probe
// with the real allowlist (PROBE_CALLS=retention), Scalelite 1.8.7's recording semantics, the metrics, the report of a
// held run, partial failures, a second run, and nights over three months; then nights next to the scaler's minute runs.
// The files step after the deletions, with the real recording files handler on a temporary directory.
// The files of a recording Scalelite confirms deleted wait one day, not the retention period; recordings
// the run's own listing shows alive are not asked about; at most FILES_MAX_PER_RUN are asked; users delete recordings.
// owner-order: 2026-11-10 (recording retention as a scaler mode)
// owner-order: 2026-11-10 (recording files on EFS removed after retention)
// owner-order: 2026-11-10 (short wait for recordings Scalelite confirmed deleted)
// From a review of the one-day wait: the ctime alone holds a directory whose mtime tar set back.
// owner-order: 2026-11-13 (two generations side by side, max 8 hosts per generation; answered by the owner)
// RecordingsStored after the deletions, 0 for an empty list, never written when the listing is incomplete.
// owner-order: 2026-11-15
// Slices too large or too slow for the probe are listed by longer prefixes; a partial listing
// never writes RecordingsStored.
// owner-order: 2026-11-16
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FILES_RESERVE_MS, RETENTION_INPUT, RETENTION_MARGIN_MS, retentionSettings, runRetention } from '../../src/handlers/retention.ts';
import type { RetentionResult } from '../../src/handlers/retention.ts';
import { runScaler } from '../../src/handlers/scaler.ts';
import { FILES_MAX_PER_RUN } from '../../src/recording-files.ts';
import { DAY_MS } from '../../src/retention.ts';
import { RECORD_ID_PREFIXES, subPrefixes } from '../../src/scalelite.ts';
import { params, seeded } from '../scaler-world.ts';
import { ENV, FakeCloud, MIN, RETENTION_ENV_TEST } from './fake-cloud.ts';

const SLOTS = [{ slot: 'g1-1', az: 'eu-central-1a' }, { slot: 'g1-2', az: 'eu-central-1b' }];
const settings = (days = 30, maxPerRun = 100) => retentionSettings({ ...RETENTION_ENV_TEST, RETENTION_PARAMS: JSON.stringify({ days, maxPerRun }) });

/** What Scalelite would list of the run's states (published, unpublished) right now. */
const stored = (cloud: FakeCloud) => cloud.archive.filter((a) => a.state === 'published' || a.state === 'unpublished').length;

async function night(cloud: FakeCloud, s = settings(), remaining: () => number = () => 600_000) {
  const logs: string[] = [];
  const calls = cloud.calls.length;
  let result: RetentionResult | undefined;
  let error: Error | undefined;
  try {
    result = await runRetention(RETENTION_INPUT, remaining, s, cloud.retentionDeps((l) => logs.push(l)));
  } catch (e) {
    error = e as Error;
  }
  return { result, error, logs, calls: cloud.calls.slice(calls), metrics: Object.fromEntries((cloud.metrics.at(-1) ?? []).map((m) => [m.MetricName, m.Value])) };
}

test('settings: every variable required, RETENTION_PARAMS JSON within the schema\'s bounds', () => {
  assert.throws(() => retentionSettings({}), /STAGE, DOMAIN, PROBE_FUNCTION, FILES_FUNCTION, SCALELITE_SECRET_ARN, TOPIC_ARN, METRIC_NAMESPACE, RETENTION_PARAMS missing/);
  assert.throws(() => retentionSettings({ ...RETENTION_ENV_TEST, RETENTION_PARAMS: 'x' }), /not JSON/);
  assert.throws(() => retentionSettings({ ...RETENTION_ENV_TEST, RETENTION_PARAMS: '{"days":0,"maxPerRun":1001}' }), /days must be a whole number from 1 to 3653; maxPerRun must be a whole number from 0 to 1000/);
  assert.throws(() => retentionSettings({ ...RETENTION_ENV_TEST, RETENTION_PARAMS: 'null' }), /days must .* maxPerRun must/);
  assert.throws(() => retentionSettings({ ...RETENTION_ENV_TEST, RETENTION_PARAMS: '{"days":1.5,"maxPerRun":"3"}' }), /days must .* maxPerRun must/);
  assert.deepEqual(settings(3653, 0).params, { days: 3653, maxPerRun: 0 });
});

test('a start without {"mode":"retention"} does nothing at all: no secret, no probe, no metric', async () => {
  const cloud = new FakeCloud(SLOTS);
  cloud.addArchived(cloud.now - 40 * DAY_MS, true);
  for (const event of [{}, { source: 'schedule' }, { mode: 'scale' }, null, 'retention']) {
    await assert.rejects(runRetention(event, () => 600_000, settings(), cloud.retentionDeps()), /without \{"mode":"retention"\}; nothing done/);
  }
  assert.deepEqual([cloud.calls, cloud.deletions, cloud.metrics], [[], [], []]);
});

test('a night: deletes exactly the published and unpublished recordings older than the period, through the retention probe only; a second run deletes nothing', async () => {
  const cloud = new FakeCloud(SLOTS);
  const now = cloud.now;
  const oldPublished = cloud.addArchived(now - 31 * DAY_MS, true);
  const oldUnpublished = cloud.addArchived(now - 45 * DAY_MS, false);
  const edge = cloud.addArchived(now - 30 * DAY_MS, true);
  const young = cloud.addArchived(now - 2 * DAY_MS, false);
  const processing = cloud.addArchived(now - 60 * DAY_MS, false, 'p', now - 61 * DAY_MS, 'processing');
  const undated = cloud.addArchived(0, true);
  const deleted = cloud.addArchived(now - 90 * DAY_MS, true, 'd', now - 91 * DAY_MS, 'deleted');
  // Sixteen slices: IDs of every first hex digit come back in their own call.
  const many = Array.from({ length: 40 }, (_, i) => cloud.addArchived(now - (35 + i) * DAY_MS, i % 3 !== 0, `bulk-${i}`));
  const n = await night(cloud);
  assert.equal(n.error, undefined);
  const gone = new Set(cloud.deletions.map((d) => d.id));
  assert.deepEqual([...gone].sort(), [oldPublished, oldUnpublished, ...many].map((a) => a.id).sort());
  for (const kept of [edge, young, processing, undated, deleted]) assert.ok(!gone.has(kept.id), kept.id);
  for (const d of cloud.deletions) assert.ok(d.ageMs > 30 * DAY_MS);
  // 16 old directories on EFS (the 15 just deleted unpublished ones and the processing one), 15 confirmed deleted.
  assert.deepEqual(n.result, { listed: 45, expired: 42, deleted: 42, gone: 0, held: false, undated: 1, left: 0, stored: 3, files: { candidates: 16, confirmed: 15, removed: 15, left: 0 } });
  // Only the retention probe, only the two recording calls, and the files function; nothing of Auto Scaling.
  assert.deepEqual([...new Set(n.calls)].sort(), ['Invoke', 'PutMetricDataCommand']);
  assert.deepEqual([...new Set(cloud.scaleliteCalls.map((c) => `${c.calls} ${c.call}`))].sort(), ['retention deleteRecordings', 'retention getRecordings']);
  assert.equal(cloud.scaleliteCalls.filter((c) => c.call === 'getRecordings').length, 16 + 16);
  assert.equal(cloud.scaleliteCalls.filter((c) => c.call === 'deleteRecordings').length, 42);
  // Order: every deleteRecordings before the files step; the files function is asked to list, then to delete the confirmed ones.
  assert.deepEqual(cloud.filesEvents.map((e) => e.mode), ['list', 'delete']);
  assert.equal(cloud.filesEvents[1].ids.length, 15);
  // Metrics: namespace, dimension, names and values.
  assert.deepEqual(n.metrics, { RecordingsExpired: 42, RecordingsDeleted: 42, RecordingFilesDeleted: 15, RecordingFilesLeft: 0, RecordingFileErrors: 0, RetentionErrors: 0, RecordingsStored: 3 });
  assert.ok(cloud.metrics.at(-1)!.every((m: any) => m.Unit === 'Count' && m.Dimensions[0].Name === 'Stage' && m.Dimensions[0].Value === 'test'));
  // The unpublished files Scalelite 1.8.7 leaves are gone; the processing recording keeps its directory (not deleted).
  assert.deepEqual(cloud.archive.filter((a) => a.state === 'deleted' && a.files !== 'none').map((a) => a.id), [deleted.id]);
  assert.equal(processing.files, 'unpublished');
  assert.equal(young.files, 'unpublished');
  // The log names IDs and dates, never the name or metadata.
  assert.ok(n.logs.some((l) => l.startsWith(`deleted ${oldUnpublished.id} (unpublished, ended `)));
  assert.ok(n.logs.every((l) => !/Room|co\b|forged/.test(l)), n.logs.join('\n'));
  assert.deepEqual(cloud.published, []);

  const again = await night(cloud);
  assert.equal(again.error, undefined);
  assert.deepEqual([again.result!.expired, again.result!.deleted, cloud.deletions.length], [0, 0, 42]);
  assert.deepEqual(again.metrics, { RecordingsExpired: 0, RecordingsDeleted: 0, RecordingFilesDeleted: 0, RecordingFilesLeft: 0, RecordingFileErrors: 0, RetentionErrors: 0, RecordingsStored: 3 });
  // The second night finds only the processing recording's directory, which Scalelite does not list as deleted.
  assert.deepEqual(again.result!.files, { candidates: 1, confirmed: 0, removed: 0, left: 0 });
});

test('the cap: more due than maxPerRun deletes none and reports once; maxPerRun 0 only reports; within the cap all go', async () => {
  const cloud = new FakeCloud(SLOTS);
  for (let i = 0; i < 5; i++) cloud.addArchived(cloud.now - (31 + i) * DAY_MS, true);
  const held = await night(cloud, settings(30, 4));
  assert.equal(held.error, undefined);
  assert.deepEqual([held.result!.held, held.result!.deleted, cloud.deletions.length], [true, 0, 0]);
  assert.equal(cloud.published.length, 1);
  assert.equal(cloud.published[0].Subject, 'BigBlueButton test: 5 recordings past retention, none deleted');
  assert.match(cloud.published[0].Message!, /ended more than 30 days ago \(the oldest on \d{4}-\d\d-\d\d\)\.\nThat is more than bbb.recordingRetentionMaxPerRun \(4\)/);
  assert.deepEqual(held.metrics, { RecordingsExpired: 5, RecordingsDeleted: 0, RecordingFilesDeleted: 0, RecordingFilesLeft: 0, RecordingFileErrors: 0, RetentionErrors: 0, RecordingsStored: 5 });
  const report = await night(cloud, settings(30, 0));
  assert.deepEqual([report.result!.held, cloud.deletions.length, cloud.published.length], [true, 0, 2]);
  assert.match(cloud.published[1].Message!, /bbb.recordingRetentionMaxPerRun is 0: the retention run only reports/);
  const within = await night(cloud, settings(30, 5));
  assert.deepEqual([within.result!.held, within.result!.deleted, cloud.published.length], [false, 5, 2]);
  // A report that cannot be sent is an error of the run.
  cloud.addArchived(cloud.now - 40 * DAY_MS, true);
  const sns = cloud.sns.send;
  (cloud.sns as any).send = async () => { throw new Error('KMS AccessDenied'); };
  const lost = await night(cloud, settings(30, 0));
  (cloud.sns as any).send = sns;
  assert.match(lost.error!.message, /1 retention error\(s\): report: KMS AccessDenied/);
});

test('partial failures: one recording that fails, one slice that fails, one that is gone already; the others are deleted, the run fails after its metrics', async () => {
  const cloud = new FakeCloud(SLOTS);
  const all = Array.from({ length: 30 }, (_, i) => cloud.addArchived(cloud.now - (31 + i) * DAY_MS, true, `x-${i}`));
  const [bad, vanished] = [all[3], all[7]];
  cloud.failDelete.add(bad.id);
  cloud.vanished.add(vanished.id);
  const n = await night(cloud);
  assert.match(n.error!.message, new RegExp(`^1 retention error\\(s\\): deleteRecordings ${bad.id}: HTTP 500$`));
  assert.deepEqual(n.metrics, { RecordingsExpired: 30, RecordingsDeleted: 28, RecordingFilesDeleted: 0, RecordingFilesLeft: 0, RecordingFileErrors: 0, RetentionErrors: 1, RecordingsStored: 1 });
  assert.ok(n.logs.includes(`gone already ${vanished.id}`));
  assert.ok(n.logs.includes(`failed ${bad.id}: HTTP 500`));
  // The next night deletes the one that failed, and nothing else.
  cloud.failDelete.clear();
  const next = await night(cloud);
  assert.equal(next.error, undefined);
  assert.deepEqual(cloud.deletions.slice(28).map((d) => d.id), [bad.id]);

  // A slice whose getRecordings fails: the recordings of the other fifteen are deleted.
  const sliced = new FakeCloud(SLOTS);
  const rows = Array.from({ length: 40 }, (_, i) => sliced.addArchived(sliced.now - 40 * DAY_MS, true, `s-${i}`));
  const send = sliced.lambda.send;
  (sliced.lambda as any).send = async (command: any) => {
    const url: string = JSON.parse(new TextDecoder().decode(command.input.Payload)).url ?? '';
    if (url.includes('getRecordings?recordID=a&')) return { StatusCode: 200, FunctionError: 'Unhandled', Payload: new TextEncoder().encode('{"errorMessage":"Task timed out after 15.00 seconds"}') };
    if (url.includes('getRecordings?recordID=b&')) return { StatusCode: 200, Payload: new TextEncoder().encode(JSON.stringify({ status: 502, body: 'Bad Gateway' })) };
    return send(command);
  };
  const s = await night(sliced);
  // A Lambda timeout of the probe and an HTTP error are no reason to split (the probe's own timeout is).
  assert.match(s.error!.message, /2 retention error\(s\): getRecordings a: probe: Task timed out after 15.00 seconds; getRecordings b: HTTP 502/);
  // The listing is incomplete, so RecordingsStored is not written at all (the others are).
  assert.deepEqual(Object.keys(s.metrics).sort(), ['RecordingFileErrors', 'RecordingFilesDeleted', 'RecordingFilesLeft', 'RecordingsDeleted', 'RecordingsExpired', 'RetentionErrors']);
  assert.equal(s.result, undefined);
  assert.ok(s.logs.some((l) => /stored unknown \(listing incomplete\)/.test(l)), s.logs.join('\n'));
  const notInSlice = rows.filter((r) => !r.id.startsWith('a') && !r.id.startsWith('b'));
  assert.equal(sliced.deletions.length, notInSlice.length);
  assert.ok(notInSlice.length < rows.length, 'the seeded IDs reach slices a and b');
});

// The operator sets bbb.recordingsDeleted after nights with RecordingsStored 0, so a 0 must mean "none".
test('RecordingsStored: what Scalelite still lists after the deletions, not before; a failed deletion still counts, a gone one not; 0 for an empty list', async () => {
  const cloud = new FakeCloud(SLOTS);
  const old = Array.from({ length: 4 }, (_, i) => cloud.addArchived(cloud.now - (40 + i) * DAY_MS, i % 2 === 0, `st-${i}`));
  const young = [cloud.addArchived(cloud.now - DAY_MS, true, 'st-y1'), cloud.addArchived(cloud.now - 2 * DAY_MS, false, 'st-y2')];
  cloud.addArchived(cloud.now - 60 * DAY_MS, false, 'st-d', cloud.now - 61 * DAY_MS, 'deleted');
  cloud.failDelete.add(old[0].id);
  cloud.vanished.add(old[1].id);
  const n = await night(cloud);
  assert.match(n.error!.message, /^1 retention error\(s\): deleteRecordings /);
  // Listed 6 (the deleted one is not listed), deleted 2, gone 1: the failed one and the two young ones stay.
  assert.deepEqual([n.metrics.RecordingsDeleted, n.metrics.RecordingsStored], [2, 1 + young.length]);
  cloud.failDelete.clear();
  const next = await night(cloud);
  assert.equal(next.error, undefined);
  assert.deepEqual([next.result!.stored, next.metrics.RecordingsStored], [young.length, young.length]);
  const empty = await night(new FakeCloud(SLOTS));
  assert.equal(empty.error, undefined);
  assert.deepEqual([empty.result!.listed, empty.result!.stored, empty.metrics.RecordingsStored], [0, 0, 0]);
});

test('RecordingsStored: a listing cut off or refused is no 0; nothing is written for it, and the next complete night writes it again', async () => {
  const cloud = new FakeCloud(SLOTS);
  // Young ones only: nothing is due, so the count is the whole list; some of them are in slice f.
  const rows = Array.from({ length: 40 }, (_, i) => cloud.addArchived(cloud.now - DAY_MS, true, `cut-${i}`));
  assert.ok(rows.some((r) => r.id.startsWith('f')), 'the seeded IDs reach slice f');
  const send = cloud.lambda.send;
  for (const answer of [
    { status: 200, body: '<response><returncode>SUCCESS</returncode><recordings><recording><recordID>' },
    { status: 200, body: '<response><returncode>FAILED</returncode><messageKey>checksumError</messageKey></response>' },
    { status: 413, body: '' },
  ]) {
    (cloud.lambda as any).send = async (command: any) => {
      const url: string = JSON.parse(new TextDecoder().decode(command.input.Payload)).url ?? '';
      if (url.includes('getRecordings?recordID=f&')) return { StatusCode: 200, Payload: new TextEncoder().encode(JSON.stringify(answer)) };
      return send(command);
    };
    const n = await night(cloud);
    assert.match(n.error!.message, /^1 retention error\(s\): getRecordings f: /, JSON.stringify(answer));
    assert.equal(n.metrics.RecordingsStored, undefined, JSON.stringify(answer));
    assert.equal(n.metrics.RetentionErrors, 1);
  }
  (cloud.lambda as any).send = send;
  const whole = await night(cloud);
  assert.equal(whole.error, undefined);
  assert.equal(whole.metrics.RecordingsStored, rows.length);
});

// Scalelite 1.8.7 has no paging on getRecordings, and the probe stops at MAX_BYTES (the fake
// cloud applies it) or TIMEOUT_MS. A slice above either is listed again by its 16 sub-prefixes.
// owner-order: 2026-11-16
const enc = (s: string) => new TextEncoder().encode(s);
/** Answers the retention run's listing calls by prefix: 'slow' as the probe's timeout, a status as that HTTP answer, 'pass' as the fake. */
function listingAs(cloud: FakeCloud, answer: (prefix: string) => 'slow' | 'pass' | number): string[] {
  const asked: string[] = [];
  const send = cloud.lambda.send;
  (cloud.lambda as any).send = async (command: any) => {
    const url: string = JSON.parse(new TextDecoder().decode(command.input.Payload)).url ?? '';
    const prefix = /getRecordings\?recordID=([0-9a-f]+)&state=published/.exec(url)?.[1];
    const a = prefix === undefined ? 'pass' : answer(prefix);
    if (prefix !== undefined) asked.push(prefix);
    if (a === 'slow') return { StatusCode: 200, FunctionError: 'Unhandled', Payload: enc('{"errorType":"Error","errorMessage":"no answer within 8000 ms"}') };
    if (typeof a === 'number') return { StatusCode: 200, Payload: enc(JSON.stringify({ status: a, body: 'Bad Gateway' })) };
    return send(command);
  };
  return asked;
}

test('20,000 recordings at 1 MiB per answer: the 16 slices above it are listed by two hex digits; every expired recording is deleted and RecordingsStored is written', async () => {
  const cloud = new FakeCloud(SLOTS);
  for (let i = 0; i < 800; i++) cloud.addArchived(cloud.now - (31 + (i % 300)) * DAY_MS, true, `big-old-${i}`);
  for (let i = 0; i < 200; i++) cloud.addArchived(cloud.now - (31 + i) * DAY_MS, false, `big-unpublished-${i}`);
  for (let i = 0; i < 19_000; i++) cloud.addArchived(cloud.now - ((i % 29) + 1) * DAY_MS, true, `big-young-${i}`);
  const asked = listingAs(cloud, () => 'pass');
  const n = await night(cloud, settings(30, 1000));
  assert.equal(n.error, undefined, n.error?.message);
  assert.deepEqual(asked.slice(0, 16).sort(), RECORD_ID_PREFIXES);
  assert.deepEqual(asked.slice(16).sort(), RECORD_ID_PREFIXES.flatMap(subPrefixes), 'one level of 256 two-digit slices');
  assert.ok(n.logs.some((l) => l.startsWith('retention: 20000 recording(s) listed (16 slice(s) split for size or time), 1000 older than 30 days')), n.logs.join('\n'));
  assert.deepEqual([n.result!.listed, n.result!.expired, n.result!.deleted, n.result!.left, n.result!.stored, cloud.deletions.length], [20_000, 1000, 1000, 0, 19_000, 1000]);
  assert.deepEqual(n.metrics, { RecordingsExpired: 1000, RecordingsDeleted: 1000, RecordingFilesDeleted: 200, RecordingFilesLeft: 0, RecordingFileErrors: 0, RetentionErrors: 0, RecordingsStored: 19_000 });
  const next = await night(cloud, settings(30, 1000));
  assert.equal(next.error, undefined);
  assert.deepEqual([next.result!.deleted, next.metrics.RecordingsStored, next.metrics.RetentionErrors], [0, 19_000, 0]);
});

test('a listing that stays partial never writes RecordingsStored, least of all 0: it counts in RetentionErrors and fails the run', async () => {
  // A slice too slow, then one of its sub-slices answering 502: the rest is listed and deleted.
  const cloud = new FakeCloud(SLOTS);
  const rows = Array.from({ length: 300 }, (_, i) => cloud.addArchived(cloud.now - 40 * DAY_MS, true, `part-${i}`));
  const broken = rows.find((r) => r.id.startsWith('a'))!.id.slice(0, 2);
  listingAs(cloud, (p) => (p === 'a' ? 'slow' : p === broken ? 502 : 'pass'));
  const n = await night(cloud, settings(30, 1000));
  assert.equal(n.error?.message, `1 retention error(s): getRecordings ${broken}: HTTP 502`);
  assert.deepEqual([n.metrics.RecordingsStored, n.metrics.RetentionErrors, n.metrics.RecordingsDeleted], [undefined, 1, rows.filter((r) => !r.id.startsWith(broken)).length]);
  assert.deepEqual(cloud.deletions.map((d) => d.id).sort(), rows.filter((r) => !r.id.startsWith(broken)).map((r) => r.id).sort());
  assert.ok(n.logs.some((l) => /stored unknown \(listing incomplete\)/.test(l)));

  // Every slice too slow and every sub-slice failing: nothing is listed, and still no 0.
  const none = new FakeCloud(SLOTS);
  for (let i = 0; i < 50; i++) none.addArchived(none.now - DAY_MS, true, `none-${i}`);
  listingAs(none, (p) => (p.length === 1 ? 'slow' : 503));
  const e = await night(none);
  assert.match(e.error!.message, /^256 retention error\(s\): getRecordings [0-9a-f]{2}: HTTP 503/);
  assert.deepEqual([e.metrics.RecordingsStored, e.metrics.RetentionErrors], [undefined, 256]);

  // The time runs out inside the listing: the slices not asked are no 0 either.
  const late = new FakeCloud(SLOTS);
  for (let i = 0; i < 50; i++) late.addArchived(late.now - DAY_MS, true, `late-${i}`);
  let reads = 0;
  const l = await night(late, settings(), () => (reads++ < 8 ? 600_000 : RETENTION_MARGIN_MS + FILES_RESERVE_MS - 1));
  assert.match(l.error!.message, /^1 retention error\(s\): getRecordings: 8 slice\(s\) not listed for time$/);
  assert.deepEqual([l.metrics.RecordingsStored, l.metrics.RetentionErrors], [undefined, 1]);

  // One meeting's 40 hex digits too slow still: no prefix is longer, so that is an error and the others go on.
  const deep = new FakeCloud(SLOTS);
  const others = Array.from({ length: 20 }, (_, i) => deep.addArchived(deep.now - 40 * DAY_MS, true, `deep-${i}`));
  const meeting = others[0].id.slice(0, 40);
  const asked = listingAs(deep, (p) => (meeting.startsWith(p) ? 'slow' : 'pass'));
  const d = await night(deep, settings(30, 1000));
  assert.equal(d.error?.message, `1 retention error(s): getRecordings ${meeting}: probe: no answer within 8000 ms`);
  assert.deepEqual([asked.length, Math.max(...asked.map((p) => p.length)), d.metrics.RecordingsStored, d.metrics.RecordingsDeleted], [16 * 40, 40, undefined, others.length - 1]);
});

test('a Scalelite that never answers in time: the splitting stops at the files step\'s reserve, and the files step still runs', async () => {
  const cloud = new FakeCloud(SLOTS);
  cloud.addArchived(cloud.now - 40 * DAY_MS, false, 'hang', cloud.now - 41 * DAY_MS, 'deleted');
  const asked = listingAs(cloud, () => 'slow');
  // Each listing call costs the probe's 8 s; the run starts with its 15 minutes.
  const n = await night(cloud, settings(), () => 900_000 - 8_000 * asked.length);
  const most = Math.ceil((900_000 - RETENTION_MARGIN_MS - FILES_RESERVE_MS) / 8_000);
  assert.ok(asked.length >= most && asked.length <= most + 1, `${asked.length} listing calls`);
  assert.match(n.error!.message, /^1 retention error\(s\): getRecordings: \d+ slice\(s\) not listed for time$/);
  assert.equal(n.metrics.RecordingsStored, undefined);
  assert.deepEqual([cloud.filesEvents.map((e) => e.mode), cloud.archive[0].files], [['list', 'delete'], 'none']);
});

test('at most two probe calls in flight, listing and deleting (the retention probe\'s reserved concurrency)', async () => {
  const cloud = new FakeCloud(SLOTS);
  for (let i = 0; i < 12; i++) cloud.addArchived(cloud.now - 40 * DAY_MS, true, `c-${i}`);
  const send = cloud.lambda.send;
  let inFlight = 0;
  let most = 0;
  (cloud.lambda as any).send = async (command: any) => {
    inFlight++;
    most = Math.max(most, inFlight);
    await new Promise((resolve) => setImmediate(resolve));
    try {
      return await send(command);
    } finally {
      inFlight--;
    }
  };
  const n = await night(cloud);
  assert.equal(n.error, undefined);
  assert.deepEqual([most, n.result!.deleted], [2, 12]);
});

test('time: with less than the margin left no deletion starts; the rest waits for the next night', async () => {
  const cloud = new FakeCloud(SLOTS);
  for (let i = 0; i < 6; i++) cloud.addArchived(cloud.now - 40 * DAY_MS, true, `t-${i}`);
  // Two at a time: both lanes start one deletion with time left, then the time is below the margin. The
  // 16 listing calls read the clock first.
  let asked = 0;
  // The deletions stop where the files step's reserve begins, and the files step still runs.
  const n = await night(cloud, settings(), () => (asked++ < 16 + 2 ? RETENTION_MARGIN_MS + FILES_RESERVE_MS : RETENTION_MARGIN_MS + FILES_RESERVE_MS - 1));
  assert.equal(n.error, undefined);
  assert.deepEqual(cloud.filesEvents.map((e) => e.mode), ['list']);
  assert.deepEqual([n.result!.deleted, n.result!.left], [2, 4]);
  assert.ok(n.logs.includes('retention: stopped for time, 4 due recording(s) left for the next run'));
});

// The files step.
test('files: the order is deleteRecordings, then list, then one deleted-check per old directory, then one removal of the confirmed', async () => {
  const cloud = new FakeCloud(SLOTS);
  const a = cloud.addArchived(cloud.now - 40 * DAY_MS, false, 'o-1');
  const b = cloud.addArchived(cloud.now - 41 * DAY_MS, false, 'o-2');
  const sequence: string[] = [];
  const send = cloud.lambda.send;
  (cloud.lambda as any).send = async (command: any) => {
    const input = JSON.parse(new TextDecoder().decode(command.input.Payload));
    const what = input.url ? new URL(input.url) : undefined;
    sequence.push(what ? `${what.pathname.split('/').pop()} ${what.searchParams.get('state') ?? ''}`.trim() : `files ${input.mode}`);
    return send(command);
  };
  const n = await night(cloud);
  assert.equal(n.error, undefined);
  assert.deepEqual(sequence, [
    ...Array(16).fill('getRecordings published,unpublished'), 'deleteRecordings', 'deleteRecordings',
    'files list', 'getRecordings deleted', 'getRecordings deleted', 'files delete',
  ]);
  assert.deepEqual(cloud.filesEvents.map((e) => [e.mode, e.ids]), [['list', undefined], ['delete', [b.id, a.id]]]);
  assert.deepEqual(cloud.filesEvents.map((e) => e.budgetMs), [60_000, 240_000]);
  assert.deepEqual([a.files, b.files], ['none', 'none']);
});

test('files: only directories of recordings Scalelite lists as deleted, after one day unchanged, not the period; a user\'s deletion goes the same night', async () => {
  const cloud = new FakeCloud(SLOTS);
  const now = cloud.now;
  // Deleted by a user in Greenlight, five days after its end, while unpublished: Scalelite left its files.
  const user = cloud.addArchived(now - 5 * DAY_MS, false, 'user');
  // Deleted by a user too, but its directory arrived on EFS twelve hours ago: it waits for the next night.
  const fresh = cloud.addArchived(now - 12 * 3_600_000, false, 'fresh');
  cloud.deleteUser(user);
  cloud.deleteUser(fresh);
  // Not deleted: processed (not yet imported as published or unpublished), its directory old.
  const processed = cloud.addArchived(now - 50 * DAY_MS, false, 'proc', now - 51 * DAY_MS, 'processed');
  // Deleted, its directory old, but Scalelite's end time inside the wait: the two disagree, so it stays tonight.
  const odd = cloud.addArchived(now - 50 * DAY_MS, false, 'odd', now - 51 * DAY_MS, 'deleted');
  odd.endTime = now - 3_600_000;
  // Alive and unpublished, three days old: listed by the run itself, so never asked about and never touched.
  const alive = cloud.addArchived(now - 3 * DAY_MS, false, 'alive');
  const checked: string[] = [];
  const send = cloud.lambda.send;
  (cloud.lambda as any).send = async (command: any) => {
    const url: string = JSON.parse(new TextDecoder().decode(command.input.Payload)).url ?? '';
    if (url.includes('state=deleted')) checked.push(new URL(url).searchParams.get('recordID')!);
    return send(command);
  };
  const n = await night(cloud);
  assert.equal(n.error, undefined);
  assert.deepEqual(n.result!.files, { candidates: 3, confirmed: 1, removed: 1, left: 0 });
  assert.deepEqual([user.files, fresh.files, processed.files, odd.files, alive.files], ['none', 'unpublished', 'unpublished', 'unpublished', 'unpublished']);
  assert.ok(n.logs.includes('retention: recording files: 4 unchanged for a day on EFS, 1 still listed at Scalelite, 3 checked, 1 deleted at Scalelite, 1 removed, 0 left'), n.logs.join('\n'));
  assert.deepEqual(checked.sort(), [user.id, processed.id, odd.id].sort(), 'the alive one is not asked about');
  cloud.now += DAY_MS;
  const later = await night(cloud);
  assert.equal(later.error, undefined);
  assert.deepEqual([fresh.files, processed.files, odd.files, alive.files], ['none', 'unpublished', 'none', 'unpublished']);
  assert.deepEqual(later.metrics, { RecordingsExpired: 0, RecordingsDeleted: 0, RecordingFilesDeleted: 2, RecordingFilesLeft: 0, RecordingFileErrors: 0, RetentionErrors: 0, RecordingsStored: 1 });
  assert.deepEqual(cloud.filesEvents.filter((e) => e.mode === 'delete').map((e) => e.ids), [[user.id], [odd.id, fresh.id]]);
  // Every removal: a recording deleted at Scalelite, its directory unchanged for more than a day.
  for (const r of cloud.removals) assert.ok(r.state === 'deleted' && r.unchangedMs > DAY_MS, JSON.stringify(r));
});

test('files: the wait runs from the import (ctime) when tar set the mtime back: imported two hours ago, processed 40 days ago, deleted: kept tonight, removed a day later', async () => {
  const cloud = new FakeCloud(SLOTS);
  const now = cloud.now;
  // Scalelite's end time and the directory's mtime are 40 days old; only the ctime (the import) is recent.
  const late = cloud.addArchived(now - 40 * DAY_MS, false, 'late', now - 40 * DAY_MS - 3_600_000, 'deleted', now - 2 * 3_600_000);
  const n = await night(cloud);
  assert.equal(n.error, undefined);
  assert.equal(late.files, 'unpublished', 'kept: its directory changed two hours ago');
  assert.deepEqual(n.result!.files, { candidates: 0, confirmed: 0, removed: 0, left: 0 });
  cloud.now += DAY_MS;
  const later = await night(cloud);
  assert.equal(later.error, undefined);
  assert.equal(late.files, 'none');
  assert.deepEqual(cloud.removals.map((r) => [r.id, r.unchangedMs > DAY_MS]), [[late.id, true]]);
});

test('files: at most FILES_MAX_PER_RUN recordings asked about and removed per night, the oldest first; the rest the next night', async () => {
  const cloud = new FakeCloud(SLOTS);
  const rows = Array.from({ length: FILES_MAX_PER_RUN + 2 }, (_, i) => cloud.addArchived(cloud.now - 3 * DAY_MS - i * 60_000, false, `cap-${i}`, cloud.now - 3 * DAY_MS - i * 60_000 - 3_600_000, 'deleted'));
  const n = await night(cloud);
  assert.equal(n.error, undefined);
  assert.deepEqual(n.result!.files, { candidates: FILES_MAX_PER_RUN, confirmed: FILES_MAX_PER_RUN, removed: FILES_MAX_PER_RUN, left: 0 });
  assert.equal(cloud.filesEvents[1].ids.length, FILES_MAX_PER_RUN);
  assert.deepEqual([rows[0].files, rows[1].files, rows[2].files, rows.at(-1)!.files], ['unpublished', 'unpublished', 'none', 'none']);
  assert.ok(n.logs.some((l) => l.includes(`${FILES_MAX_PER_RUN + 2} unchanged for a day on EFS, 0 still listed at Scalelite, ${FILES_MAX_PER_RUN} checked (more for the next run)`)), n.logs.join('\n'));
  const next = await night(cloud);
  assert.deepEqual([next.result!.files.removed, rows[0].files, rows[1].files], [2, 'none', 'none']);
});

test('files: maxPerRun 0 only reports what it would remove; the cap of the deletions does not hold the files of recordings deleted already', async () => {
  const cloud = new FakeCloud(SLOTS);
  const gone = cloud.addArchived(cloud.now - 40 * DAY_MS, false, 'g', cloud.now - 41 * DAY_MS, 'deleted');
  const report = await night(cloud, settings(30, 0));
  assert.equal(report.error, undefined);
  assert.deepEqual(report.result!.files, { candidates: 1, confirmed: 1, removed: 0, left: 1 });
  assert.equal(report.metrics.RecordingFilesLeft, 1);
  assert.deepEqual([gone.files, cloud.filesEvents.map((e) => e.mode)], ['unpublished', ['list']]);
  for (let i = 0; i < 5; i++) cloud.addArchived(cloud.now - (31 + i) * DAY_MS, true);
  const held = await night(cloud, settings(30, 4));
  assert.deepEqual([held.result!.held, held.result!.deleted, held.result!.files.removed, gone.files], [true, 0, 1, 'none']);
});

test('files: a listing that fails, a check that fails, a removal that fails: counted, the others go on, the run fails after its metrics', async () => {
  const cloud = new FakeCloud(SLOTS);
  const rows = Array.from({ length: 4 }, (_, i) => cloud.addArchived(cloud.now - (40 + i) * DAY_MS, false, `f-${i}`, cloud.now - (41 + i) * DAY_MS, 'deleted'));
  const fsp = cloud.filesFs;
  cloud.filesFs = { ...fsp, readdir: async () => { throw Object.assign(new Error('EIO: i/o error, scandir'), { code: 'EIO' }); } };
  const listing = await night(cloud);
  assert.match(listing.error!.message, /^1 retention error\(s\): recording files list: EIO/);
  assert.deepEqual([listing.metrics.RecordingFileErrors, listing.metrics.RetentionErrors, listing.metrics.RecordingFilesDeleted], [1, 1, 0]);

  cloud.filesFs = { ...fsp, unlink: async (p: string) => (p.includes(rows[1].id) ? Promise.reject(Object.assign(new Error(`EACCES ${p}`), { code: 'EACCES' })) : fsp.unlink(p)) };
  const send = cloud.lambda.send;
  (cloud.lambda as any).send = async (command: any) => {
    const url: string = JSON.parse(new TextDecoder().decode(command.input.Payload)).url ?? '';
    if (url.includes(`recordID=${rows[2].id}&state=deleted`)) return { StatusCode: 200, Payload: new TextEncoder().encode(JSON.stringify({ status: 502, body: 'Bad Gateway' })) };
    return send(command);
  };
  const n = await night(cloud);
  (cloud.lambda as any).send = send;
  cloud.filesFs = fsp;
  const short = (x: { id: string }) => `${x.id.slice(0, 8)}…`;
  assert.equal(n.error!.message, `2 retention error(s): getRecordings deleted ${short(rows[2])}: HTTP 502; recording files ${short(rows[1])}: EACCES`);
  assert.deepEqual(n.metrics, { RecordingsExpired: 0, RecordingsDeleted: 0, RecordingFilesDeleted: 2, RecordingFilesLeft: 1, RecordingFileErrors: 2, RetentionErrors: 2, RecordingsStored: 0 });
  assert.deepEqual(rows.map((r) => r.files), ['none', 'unpublished', 'unpublished', 'none']);
  assert.ok(n.logs.every((l) => !l.includes(rows[1].id) && !/presentation|metadata|slides/.test(l)), n.logs.join('\n'));
  const next = await night(cloud);
  assert.equal(next.error, undefined);
  assert.deepEqual(rows.map((r) => r.files), ['none', 'none', 'none', 'none']);
});

test('files: without time for the step, or for the removal, it is an error and the files stay', async () => {
  const cloud = new FakeCloud(SLOTS);
  const r = cloud.addArchived(cloud.now - 40 * DAY_MS, false, 'late', cloud.now - 41 * DAY_MS, 'deleted');
  const n = await night(cloud, settings(), () => RETENTION_MARGIN_MS + 29_999);
  assert.match(n.error!.message, /recording files: no time left for the files step/);
  assert.deepEqual([cloud.filesEvents.length, r.files, n.metrics.RecordingFileErrors], [0, 'unpublished', 1]);
  // Time for the listing and the one check (three readings of the clock after the 16 of the listing), not for the removal.
  let asked = 0;
  const m = await night(cloud, settings(), () => (asked++ < 16 + 3 ? 600_000 : RETENTION_MARGIN_MS + 29_999));
  assert.match(m.error!.message, /^1 retention error\(s\): recording files: no time left to remove$/);
  assert.deepEqual([r.files, m.metrics.RecordingFilesLeft, cloud.filesEvents.map((e) => e.mode)], ['unpublished', 1, ['list']]);
  // Time for the listing only: the check does not start (not an error: nothing is known about it), the files stay.
  asked = 0;
  const l = await night(cloud, settings(), () => (asked++ < 16 + 2 ? 600_000 : RETENTION_MARGIN_MS + 29_999));
  assert.equal(l.error, undefined);
  assert.ok(l.logs.some((x) => /1 unchanged for a day on EFS, 0 still listed at Scalelite, 1 checked, 0 deleted at Scalelite, 0 removed, 0 left, 1 not checked for time$/.test(x)), l.logs.join('\n'));
  assert.equal(r.files, 'unpublished');
});

test('a failed metric write fails the run (after the deletions)', async () => {
  const cloud = new FakeCloud(SLOTS);
  cloud.addArchived(cloud.now - 40 * DAY_MS, true);
  const cw = cloud.cloudwatch.send;
  (cloud.cloudwatch as any).send = async () => { throw new Error('Throttling'); };
  const n = await night(cloud);
  (cloud.cloudwatch as any).send = cw;
  assert.match(n.error!.message, /metrics: Throttling/);
  assert.equal(cloud.deletions.length, 1);
});

test('three months of nights with Scalelite 5xx, probe timeouts and users deleting recordings: nothing younger than the period is deleted, nothing stays more than five nights past it, and the files of a deleted recording go within three nights of its deletion and a day unchanged', async () => {
  for (const seed of [21, 22, 23]) {
    const { next: random, int } = seeded(seed);
    const cloud = new FakeCloud(SLOTS, random);
    cloud.faults = { probeTimeout: 0.03, scalelite5xx: 0.05, throttle: 0, lostAnswer: 0 };
    const days = 1 + int(0, 29);
    let failedNights = 0;
    for (let d = 0; d < 90; d++) {
      // A day of recordings, ending at random times; a few never get an end time.
      for (let k = int(0, 12); k > 0; k--) cloud.addArchived(random() < 0.03 ? 0 : cloud.now + int(0, 23 * 60) * MIN, random() < 0.5, `seed${seed}-day${d}-${k}`);
      // Users delete a few recordings in Greenlight during the day (Scalelite removes only a published copy).
      for (const a of cloud.archive) if ((a.state === 'published' || a.state === 'unpublished') && a.endTime > 0 && a.endTime < cloud.now && random() < 0.02) cloud.deleteUser(a);
      cloud.now += DAY_MS;
      const n = await night(cloud, settings(days, 1000));
      if (n.error) failedNights++;
      // RecordingsStored, when written, is what Scalelite really still lists; never written after a failed slice.
      if (n.error && /getRecordings [0-9a-f]+:/.test(n.error.message)) assert.equal(n.metrics.RecordingsStored, undefined, `seed ${seed} day ${d}: stored written for an incomplete listing`);
      else assert.equal(n.metrics.RecordingsStored, stored(cloud), `seed ${seed} day ${d}: RecordingsStored`);
      // The bounds are measured, not derived: over seeds 1 to 100, at most 4.85 nights past the period (4.72 before the one-day wait,
      // whose bound of three held for 84 of them only) and 3.0 nights for the files.
      for (const a of cloud.archive) {
        if ((a.state === 'published' || a.state === 'unpublished') && a.endTime > 0) assert.ok(cloud.now - a.endTime <= (days + 5) * DAY_MS, `seed ${seed} day ${d}: ${a.id} kept ${(cloud.now - a.endTime) / DAY_MS} days`);
        // The files of a deleted recording are gone at most three nights after its deletion and its directory's day.
        if (a.state === 'deleted' && a.files === 'unpublished') assert.ok(cloud.now - Math.max(a.deletedAt!, a.importedAt! + DAY_MS) <= 3 * DAY_MS, `seed ${seed} day ${d}: files of ${a.id} kept ${(cloud.now - a.deletedAt!) / DAY_MS} days after its deletion`);
        if (a.state !== 'deleted') assert.notEqual(a.files, 'none', `seed ${seed} day ${d}: files of ${a.id} (${a.state}) removed`);
      }
    }
    for (const x of cloud.deletions) assert.ok(x.ageMs > days * DAY_MS, `seed ${seed}: deleted at ${x.ageMs / DAY_MS} days`);
    for (const r of cloud.removals) assert.ok(r.state === 'deleted' && r.unchangedMs > DAY_MS, `seed ${seed}: ${JSON.stringify(r)}`);
    assert.equal(new Set(cloud.deletions.map((x) => x.id)).size, cloud.deletions.length, 'each recording deleted once');
    assert.ok(cloud.archive.filter((a) => a.state === 'deleted' && !a.published && a.files === 'none').length > 100, 'unpublished files removed');
    const byUser = new Set(cloud.archive.filter((a) => a.state === 'deleted').map((a) => a.id));
    for (const x of cloud.deletions) byUser.delete(x.id);
    assert.ok(cloud.removals.filter((r) => byUser.has(r.id)).length > 10, `files of user deletions removed: ${cloud.removals.filter((r) => byUser.has(r.id)).length}`);
    assert.ok(cloud.deletions.length > 200, `deletions ${cloud.deletions.length}`);
    assert.ok(failedNights > 0, 'the faults reached the run');
    assert.ok(cloud.archive.filter((a) => a.endTime === 0).every((a) => a.state !== 'deleted'), 'undated recordings stay');

    // Turning recording off (cdk/README.md): no new recordings, recordingRetentionDays 1, nights until
    // RecordingsStored is 0 twice in a row. Recordings without an end time are never deleted, so it ends at their number.
    let zeros = 0;
    let last: number | undefined;
    for (let d = 0; d < 10; d++) {
      cloud.now += DAY_MS;
      const n = await night(cloud, settings(1, 1000));
      if (n.metrics.RecordingsStored !== undefined) last = n.metrics.RecordingsStored;
      zeros = n.metrics.RecordingsStored === 0 ? zeros + 1 : n.metrics.RecordingsStored === undefined ? zeros : 0;
    }
    const undated = cloud.archive.filter((a) => (a.state === 'published' || a.state === 'unpublished') && a.endTime === 0).length;
    assert.deepEqual([last, stored(cloud)], [undated, undated], `seed ${seed}: only the undated ones are left`);
    assert.equal(zeros >= 2, undated === 0, `seed ${seed}: two nights at 0 exactly when nothing undated is left`);
  }
});

test('next to the scaler: two days of meetings and recordings with minute runs and a nightly retention run; the scaler keeps its promises, the retention run changes no host and no server', async () => {
  const { next: random, int, chance } = seeded(31);
  const cloud = new FakeCloud(SLOTS, random);
  const scaler = { env: ENV, params: params({ minHosts: 1, maxHosts: 2 }) };
  const scalerErrors: string[] = [];
  const nights: Awaited<ReturnType<typeof night>>[] = [];
  for (let t = 0; t < 2 * 24 * 60 + 5; t++) {
    cloud.advance((c) => { if (chance(0.15)) c.createMeeting(int(2, 30), int(10, 90), chance(0.6)); });
    try {
      await runScaler({}, () => 50_000, scaler, cloud.deps());
    } catch (e) {
      scalerErrors.push((e as Error).message);
    }
    if (t % (24 * 60) === 24 * 60 - 1) {
      const servers = JSON.stringify(cloud.servers);
      const desired = JSON.stringify([...cloud.groups.values()].map((g) => g.desired));
      const n = await night(cloud, settings(1, 1000));
      nights.push(n);
      assert.equal(JSON.stringify(cloud.servers), servers, 'no Scalelite server changed by the retention run');
      assert.equal(JSON.stringify([...cloud.groups.values()].map((g) => g.desired)), desired);
      assert.deepEqual([...new Set(n.calls)].sort(), ['Invoke', 'PutMetricDataCommand']);
    }
  }
  assert.deepEqual([cloud.violations, cloud.repeated, cloud.lostRecordings, scalerErrors], [[], [], 0, []]);
  assert.ok(cloud.archive.length > 20, `recordings ${cloud.archive.length}`);
  assert.equal(nights[0].result!.deleted, 0, 'the first night: nothing is a day old yet');
  assert.ok(nights[1].result!.deleted > 0, 'the second night deletes the first day\'s recordings');
  for (const d of cloud.deletions) assert.ok(d.ageMs > DAY_MS);
  for (const a of cloud.archive) if (a.state !== 'deleted') assert.ok(cloud.now - a.endTime <= DAY_MS + 5 * MIN);
  assert.deepEqual(cloud.scaleliteCalls.filter((c) => c.calls === 'retention' && c.call !== 'getRecordings' && c.call !== 'deleteRecordings'), []);
  assert.deepEqual(cloud.scaleliteCalls.filter((c) => c.calls === 'scaler' && (c.call === 'getRecordings' || c.call === 'deleteRecordings')), []);
});
