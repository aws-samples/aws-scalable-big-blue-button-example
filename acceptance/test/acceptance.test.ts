// Acceptance suite: statistics, Scalelite client (fake fetch, no network), /proc parsing, fake media, the load plan.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { headersCheck } from '../src/checks/headers.ts';
import { audioCheck, videoCheck } from '../src/checks/media.ts';
import { runMeeting, type Session } from '../src/checks/meeting.ts';
import { reach } from '../src/checks/reach.ts';
import { tlsCheck } from '../src/checks/tls.ts';
import { type CheckResult, inTier, result } from '../src/core/check.ts';
import { Redactor } from '../src/core/redact.ts';
import { buildReport, writeReport } from '../src/core/report.ts';
import { resolveAdmin, resolveSecret } from '../src/core/secrets.ts';
import { CONFIG_DIR, convertV1, loadTarget, parseTarget } from '../src/core/target.ts';
import { parseMeetings, parseRecordings, ScaleliteApi, signedUrl } from '../src/core/bbb-api.ts';
import { cut, muteMicrophone } from '../src/core/client.ts';
import { parseStat, treeTotals } from '../src/core/cpu.ts';
import { percentile, type Stat, windowFacts } from '../src/core/evaluate.ts';
import { wavTone, y4mPicture } from '../src/core/media.ts';
import { computePlan, DEFAULT_STEP_LIMITS, duplicateGroups, evaluateSteps, type JoinRecord, quotaUse, ruleQuota, signalHandler, type SampleRecord, scaleOut, scalingLimits, type StageReading, type TaskLoad } from '../src/load/plan.ts';

/** Two getStats readings of a bot that receives from `others` senders, bytes rising between them. `silent`: audio
 * bytes rise without energy; `undecoded`: video bytes rise without decoded frames. */
function readings(others: number, opts: { lost?: number; jitter?: number; noAudio?: boolean; silent?: boolean; undecoded?: boolean } = {}): [Stat[], Stat[]] {
  const s = (k: number): Stat[] => [
    { t: 'out', id: 'oa', kind: 'audio', bytes: 1000 * k, packets: 50 * k },
    { t: 'out', id: 'ov', kind: 'video', bytes: 9000 * k, packets: 90 * k, frames: 30 * k },
    ...Array.from({ length: others }, (_, i): Stat[] => [
      { t: 'in', id: `a${i}`, kind: 'audio', bytes: opts.noAudio ? 0 : 1000 * k, packets: 100 * k, lost: k === 2 ? (opts.lost ?? 0) : 0, jitter: (opts.jitter ?? 5) / 1000, energy: opts.noAudio || opts.silent ? 0 : k },
      { t: 'in', id: `v${i}`, kind: 'video', bytes: 9000 * k, packets: 100 * k, lost: 0, frames: opts.undecoded ? 30 : 30 * k },
    ]).flat(),
    { t: 'pair', id: 'p', rtt: 0.04 },
  ];
  return [s(1), s(2)];
}

test('window facts count rising streams, sound, loss, jitter and round trip', () => {
  assert.deepEqual(windowFacts(...readings(2)), { inAudioRising: 2, inAudioWithSound: 2, inVideoRising: 2, outAudio: true, outVideo: true, maxLossPct: 0, maxAudioJitterMs: 5, maxRttMs: 40 });
  assert.equal(windowFacts(...readings(1, { lost: 10 })).maxLossPct, 9.09); // 10 lost of 110
  assert.equal(windowFacts(...readings(1, { noAudio: true })).inAudioWithSound, 0);
});

test('percentile is nearest rank and skips missing values', () => {
  assert.equal(percentile([5, undefined, 1, 3, 2, 4], 50), 3);
  assert.equal(percentile([5, 1, 3, 2, 4], 95), 5);
  assert.equal(percentile([undefined], 50), undefined);
});

test('Scalelite client signs with SHA-256 and parses the responses', async () => {
  const secret = 'not-a-real-secret';
  const u = signedUrl('https://sl.example/', 'getMeetings', {}, secret);
  assert.equal(u, `https://sl.example/bigbluebutton/api/getMeetings?checksum=${createHash('sha256').update('getMeetings' + secret).digest('hex')}`);
  const xml = `<response><returncode>SUCCESS</returncode><meetings><meeting><meetingName><![CDATA[loadtest]]></meetingName><meetingID>abc</meetingID>
    <participantCount>4</participantCount><voiceParticipantCount>4</voiceParticipantCount><videoCount>3</videoCount><recording>true</recording><createTime>1795100000123</createTime></meeting></meetings></response>`;
  const seen: string[] = [];
  const api = new ScaleliteApi('https://sl.example', secret, async (url) => (seen.push(url), { status: 200, text: async () => xml }));
  assert.deepEqual(await api.meetingByName('loadtest'), { meetingID: 'abc', meetingName: 'loadtest', participantCount: 4, voiceParticipantCount: 4, videoCount: 3, recording: true, isBreakout: false, createTime: 1795100000123 });
  assert.equal(seen.length, 1);
  assert.ok(!seen[0].includes(secret));
  assert.throws(() => parseMeetings('<response><returncode>FAILED</returncode><messageKey>checksumError</messageKey></response>'), /checksumError/);
  assert.deepEqual(parseRecordings('<response><returncode>SUCCESS</returncode><recordings></recordings></response>'), []);
  assert.deepEqual(parseRecordings('<response><returncode>SUCCESS</returncode><recordings><recording><recordID>r</recordID><state>published</state><published>true</published><startTime>5</startTime></recording></recordings></response>'), [{ recordID: 'r', state: 'published', published: true, startTime: 5 }]);
  const down = new ScaleliteApi('https://sl.example', secret, async () => ({ status: 502, text: async () => '' }));
  await assert.rejects(down.meetings(), /HTTP 502/);
});

test('cut removes the query of every URL', () => {
  assert.equal(cut('goto "https://h.example/join?a=1&checksum=x" failed'), 'goto "https://h.example/join?(cut)" failed');
});

test('/proc stat parsing survives spaces and parentheses in the name and sums a tree', () => {
  const line = '42 (chrome (x) y) S 7 1 1 0 -1 0 0 0 0 0 150 50 0 0 20 0 1 0 0 0 1234 0';
  assert.deepEqual(parseStat(line), { pid: 42, ppid: 7, ticks: 200, rssPages: 1234 });
  const all = [
    { pid: 7, ppid: 1, ticks: 10, rssPages: 1 },
    { pid: 42, ppid: 7, ticks: 200, rssPages: 2 },
    { pid: 43, ppid: 42, ticks: 5, rssPages: 3 },
    { pid: 99, ppid: 1, ticks: 1000, rssPages: 9 },
  ];
  assert.deepEqual(treeTotals(all, 7), { processes: 3, ticks: 215, rssPages: 6 });
});

test('fake media files have valid headers and sizes', () => {
  const w = wavTone(1, 440, 8000);
  assert.equal(w.toString('ascii', 0, 4), 'RIFF');
  assert.equal(w.readUInt32LE(24), 8000);
  assert.equal(w.length, 44 + 8000 * 2);
  assert.ok(w.readInt16LE(44 + 2 * 5) > 0); // the tone is not silence
  const y = y4mPicture(16, 8, 2, 1);
  const header = 'YUV4MPEG2 W16 H8 F2:1 Ip A1:1 C420jpeg\n';
  assert.equal(y.toString('ascii', 0, header.length), header);
  assert.equal(y.length, header.length + 2 * (6 + 16 * 8 + 2 * 8 * 4));
});

// owner-order: 2026-11-18 (200-bot load test, L1 step 3): the ramp plan and the verdict per step.
test('the plan fills rooms of 10 in order, one moderator each, tasks of 6 per step', () => {
  const p = computePlan({ steps: [10, 25, 50, 100, 200], meetingSize: 10, botsPerTask: 6, rampS: 2, holdS: 600, leadS: 300, firstLaunchAt: 0 });
  assert.equal(p.rooms.length, 20);
  assert.deepEqual(p.steps.map((s) => s.bots), [10, 25, 50, 100, 200]);
  assert.deepEqual(p.steps.map((_, k) => p.tasks.filter((t) => t.step === k).length), [2, 3, 5, 9, 17]);
  const bots = p.tasks.flatMap((t) => t.bots);
  assert.equal(bots.length, 200);
  assert.equal(new Set(bots.map((b) => b.name)).size, 200);
  assert.deepEqual(p.rooms.map((r) => bots.filter((b) => b.room === r && b.role === 'moderator').length), Array(20).fill(1));
  // Room 3 starts with 5 bots in step 2 and gets 5 more in step 3; its moderator joins first.
  assert.deepEqual(bots.filter((b) => b.room === 'loadtest-03').map((b) => p.tasks.find((t) => t.bots.includes(b))?.step), [1, 1, 1, 1, 1, 2, 2, 2, 2, 2]);
  assert.equal(p.steps[0].start, 300_000);
  assert.equal(p.steps[1].start, p.steps[0].end); // the next step joins right after the hold
  assert.ok(p.steps.every((s, k) => k === 0 || s.launchAt < p.steps[k - 1].end));
  assert.equal(p.endAt, p.steps[4].end);
  assert.throws(() => computePlan({ steps: [10, 10], meetingSize: 10, botsPerTask: 6, rampS: 2, holdS: 60, leadS: 60, firstLaunchAt: 0 }), /not more than/);
});

test('a step passes on full reception and fails on a missing stream, a failed join, a hot host or a wrong count', () => {
  const p = computePlan({ steps: [3], meetingSize: 3, botsPerTask: 3, rampS: 1, holdS: 300, leadS: 0, firstLaunchAt: 0 });
  const joins: JoinRecord[] = p.tasks[0].bots.map((b) => ({ name: b.name, room: b.room, role: b.role, task: 0, joinAt: b.joinAt, joinedAt: b.joinAt + 4000, joinMs: 4000, audioMs: 3000, videoMs: 400 }));
  const facts = { inAudioRising: 2, inAudioWithSound: 2, inVideoRising: 2, outAudio: true, outVideo: true, maxLossPct: 0, maxAudioJitterMs: 3, maxRttMs: 30 };
  const t = p.steps[0].rampEnd + 120_000;
  const samples: SampleRecord[] = joins.map((j) => ({ ...facts, t, name: j.name, room: j.room, task: 0 }));
  const loads: TaskLoad[] = [{ t, task: 0, cpuPct: 40 }];
  const readings: StageReading[] = [{ t, hosts: 1, hostCpuMax: 20, participants: { 'loadtest-01': 3 } }];
  const verdict = (j = joins, s = samples, r = readings) => evaluateSteps(p, j, s, loads, r, 60)[0];
  assert.equal(verdict().pass, true, JSON.stringify(verdict().checks.filter((c) => !c.pass)));
  const fails = (v: ReturnType<typeof verdict>) => v.checks.filter((c) => !c.pass).map((c) => c.check);
  assert.deepEqual(fails(verdict(joins, [{ ...samples[0], inVideoRising: 1 }, ...samples.slice(1)])), ['sound and picture from every other bot']);
  assert.ok(fails(verdict([{ ...joins[0], error: 'timeout' }, ...joins.slice(1)])).includes('join success rate'));
  assert.deepEqual(fails(verdict(joins, samples, [{ ...readings[0], hostCpuMax: 95 }])), ['host CPU, one-minute maximum']);
  assert.deepEqual(fails(verdict(joins, samples, [{ ...readings[0], participants: { 'loadtest-01': 2 } }])), ['getMeetings counts per room']);
});

test('scale-out is timed from the first reading short of reserve seats to the next host', () => {
  // The participant counts below are written for 120 seats per host; the default follows config/example.json (100, landing S1-06h).
  const L120 = { ...DEFAULT_STEP_LIMITS, seatsPerHost: 120 };
  const r = (t: number, hosts: number, n: number): StageReading => ({ t: t * 60_000, hosts, participants: { 'loadtest-01': n } });
  // A run whose free seats never fell short did not exercise scale-out: that is a fail, not a missing verdict.
  assert.match(scaleOut([r(0, 1, 10), r(1, 1, 20)], L120)?.value ?? '', /^not exercised: the free seats by participants never fell below 60 \(lowest 100\)$/);
  assert.equal(scaleOut([r(0, 1, 10), r(1, 1, 20)], L120)?.pass, false);
  const c = scaleOut([r(0, 1, 50), r(1, 1, 70), r(2, 1, 80), r(6, 2, 90)], L120);
  // SCALE-1 also wants a bot on the new host: without joins after it came, it fails.
  assert.equal(c?.pass, false);
  assert.equal(c?.value, 'the free seats by participants 50 < 60; 5 min, 1 -> 2 hosts; no meeting on a new host');
  const j = (name: string, min: number, host: string, error?: string): JoinRecord => ({ name, room: 'r', role: 'viewer', task: 0, joinAt: min * 60_000, joinedAt: min * 60_000, host, ...(error ? { error } : {}) });
  const seen = [j('a', 1, 'g1-1.example.com'), j('b', 7, 'g1-1.example.com')];
  assert.equal(scaleOut([r(0, 1, 50), r(1, 1, 70), r(2, 1, 80), r(6, 2, 90)], L120, seen)?.pass, false);
  // A failed join on the new host does not count.
  assert.equal(scaleOut([r(0, 1, 50), r(1, 1, 70), r(2, 1, 80), r(6, 2, 90)], L120, [...seen, j('c', 7, 'g1-2.example.com', 'timeout')])?.pass, false);
  const ok = scaleOut([r(0, 1, 50), r(1, 1, 70), r(2, 1, 80), r(6, 2, 90)], L120, [...seen, j('d', 6, 'g1-2.example.com')]);
  assert.equal(ok?.pass, true);
  assert.equal(ok?.value, 'the free seats by participants 50 < 60; 5 min, 1 -> 2 hosts; new meetings on g1-2.example.com');
  // A join that fails after the trigger fails SCALE-1, also when the new host got meetings.
  const late = scaleOut([r(0, 1, 50), r(1, 1, 70), r(2, 1, 80), r(6, 2, 90)], L120, [...seen, j('d', 6, 'g1-2.example.com'), j('x', 3, 'g1-1.example.com', 'timeout')]);
  assert.equal(late?.pass, false);
  assert.match(late?.value ?? '', /1 join\(s\) failed after the trigger$/);
  // A join that failed before the trigger is the steps' business, not SCALE-1's.
  assert.equal(scaleOut([r(1, 1, 50), r(2, 1, 70), r(3, 1, 80), r(7, 2, 90)], L120, [...seen.map((x) => ({ ...x, joinAt: x.joinAt + 60_000, joinedAt: (x.joinedAt as number) + 60_000 })), j('d', 7, 'g1-2.example.com'), j('y', 0, 'g1-1.example.com', 'timeout')])?.pass, true);
  // The scaler's own free seats decide when the target names scaling.stage: here they fall short at minute 2, not at 0.
  const S = { scalerSeats: true };
  const sr = (t: number, hosts: number, n: number, free?: number, atMin?: number): StageReading => ({ ...r(t, hosts, n), ...(free === undefined ? {} : { scalerFreeSeats: free }), ...(atMin === undefined ? {} : { scalerAt: atMin * 60_000 }) });
  const sc = scaleOut([sr(0, 1, 50, 100), sr(2, 1, 52, 40), sr(5, 2, 55, 160)], undefined, [j('d', 6, 'g1-2.example.com')], S);
  assert.equal(sc?.value, "the scaler's free seats 40 < 60; 3 min, 1 -> 2 hosts; new meetings on g1-2.example.com");
  assert.equal(sc?.pass, true);
  // With the scaler's seats, participants alone do not trigger; seats it never lacked give a fail.
  assert.match(scaleOut([sr(0, 1, 100, 70), sr(1, 1, 110, 61)], undefined, [], S)?.value ?? '', /^not exercised: the scaler's free seats never fell below 60 \(lowest 61\)$/);
  // The boundary: the scaler starts a host only below the reserve, so 60 free seats is no trigger.
  assert.match(scaleOut([sr(0, 1, 100, 60), sr(1, 1, 110, 60)], undefined, [], S)?.value ?? '', /^not exercised: .* \(lowest 60\)$/);
  // A reading without the scaler's value never triggers, also when the participants would.
  const mixed = scaleOut([sr(0, 1, 90), sr(1, 1, 100, 70), sr(2, 1, 110, 50), sr(4, 2, 110, 150)], undefined, [j('d', 5, 'g1-2.example.com')], S);
  assert.equal(mixed?.value, "the scaler's free seats 50 < 60; 2 min, 1 -> 2 hosts; new meetings on g1-2.example.com");
  // A reading without a host count never triggers.
  assert.match(scaleOut([sr(0, 1, 50, 100), sr(1, -1, 50, 20), sr(2, 1, 52, 100)], undefined, [], S)?.value ?? '', /^not exercised: .* \(lowest 100\)$/);
  // The metric came late: the reading that first shows 40 already counts the new host; 'before' is the reading at the
  // metric's own time (minute 1), so the scale-out is seen (the reviewer's probe gave "no new host (2 hosts)").
  const lateMetric = scaleOut([sr(0, 1, 50, 100), sr(1, 1, 52, 100), sr(3, 2, 55, 40, 1)], undefined, [j('d', 4, 'g1-2.example.com')], S);
  assert.equal(lateMetric?.value, "the scaler's free seats 40 < 60; 2 min, 1 -> 2 hosts; new meetings on g1-2.example.com");
  assert.equal(lateMetric?.pass, true);
  // scaling.stage named but the metric never read: not checked, a fail, no fall back to the participants.
  const unread = scaleOut([r(0, 1, 50), r(6, 2, 90)], undefined, [j('d', 7, 'g1-2.example.com')], S);
  assert.equal(unread?.pass, false);
  assert.match(unread?.value ?? '', /^not checked: the scaler's FreeSeats could not be read/);
  // Without scaling.stage the participants decide, even if a reading carries a scaler value.
  assert.match(scaleOut([sr(0, 1, 70, 100), sr(5, 2, 75, 160)], L120, [j('d', 6, 'g1-2.example.com')])?.value ?? '', /^the free seats by participants 50 < 60;/);
  // A host that already had a bot before the scale-out is not new.
  assert.equal(scaleOut([r(0, 1, 50), r(1, 1, 70), r(2, 1, 80), r(6, 2, 90)], L120, [j('e', 2, 'g1-2.example.com'), j('f', 7, 'g1-2.example.com')])?.pass, false);
  // The scaler's startTimeoutMin is the limit (scalingLimits): 5 min against 4 fails.
  assert.equal(scaleOut([r(0, 1, 50), r(1, 1, 70), r(2, 1, 80), r(6, 2, 90)], scalingLimits({ startTimeoutMin: 4 }, { seatsPerHost: 120 }), [...seen, j('d', 6, 'g1-2.example.com')])?.pass, false);
  // Hosts not measured: no verdict.
  assert.equal(scaleOut([{ t: 0, hosts: -1, participants: { r: 200 } }]), undefined);
  assert.equal(scaleOut([r(0, 1, 70), r(30, 1, 90)])?.pass, false);
});

// owner-order: 2026-11-18 (V-L1: the rule quota of the admitted groups, the host group included).
test('quota use counts a prefix list rule by its size, and the generator list once', () => {
  const host = [{}, {}, {}, {}, {}, {}, {}, {}, {}]; // 6 addresses and 3 groups, as the test1 host group
  assert.equal(quotaUse(host, {}, { maxEntries: 40 }), 49); // before the deploy
  assert.equal(quotaUse([...host, { prefixListId: 'pl-gen' }], { 'pl-gen': 40 }, { id: 'pl-gen', maxEntries: 40 }), 49); // after it
  assert.equal(quotaUse([{}, { prefixListId: 'pl-other' }], { 'pl-other': 50 }, { maxEntries: 10 }), 61);
  assert.equal(quotaUse(host, {}, { maxEntries: 52 }), 61);
});

// owner-order: 2026-11-25 (S1-01c step 0: the rule quota is the account's, read at run time)
test('the rule quota is the applied value, else the AWS default, and never a guess', () => {
  assert.equal(ruleQuota(120, 60), 120);
  assert.equal(ruleQuota(undefined, 60), 60);
  assert.equal(ruleQuota(undefined, undefined), undefined);
  assert.equal(ruleQuota(0, undefined), undefined);
  assert.equal(ruleQuota(60.5, 60), 60);
});

// regression: L1 smoke on test1, 2026-11-18 (a guest 2 s after the moderator waited 33 s; viewers get 5 of 9 cameras).
test('guests wait for their moderator, and a viewer needs only one page of cameras', () => {
  const p = computePlan({ steps: [10], meetingSize: 10, botsPerTask: 10, rampS: 2, holdS: 300, leadS: 0, firstLaunchAt: 0 });
  const [mod, ...guests] = p.tasks[0].bots;
  assert.ok(guests.every((g) => g.joinAt >= mod.joinAt + 15_000));
  // regression: S1-01c on test1, 2026-11-25 (the guests held back for their moderator joined all at once)
  assert.deepEqual(guests.map((g, k) => g.joinAt - (k ? guests[k - 1].joinAt : mod.joinAt + 15_000)), [0, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000]);
  const joins: JoinRecord[] = p.tasks[0].bots.map((b) => ({ name: b.name, room: b.room, role: b.role, task: 0, joinAt: b.joinAt, joinedAt: b.joinAt + 3000, joinMs: 3000, audioMs: 2000, videoMs: 400 }));
  const t = p.steps[0].rampEnd + 120_000;
  const facts = (v: number) => ({ inAudioRising: 9, inAudioWithSound: 9, inVideoRising: v, outAudio: true, outVideo: true, maxLossPct: 0, maxAudioJitterMs: 1, maxRttMs: 2 });
  const samples = (modVideo: number, viewerVideo: number): SampleRecord[] => joins.map((j) => ({ ...facts(j.role === 'moderator' ? modVideo : viewerVideo), t, name: j.name, room: j.room, task: 0 }));
  const reception = (s: SampleRecord[]) => evaluateSteps(p, joins, s, [{ t, task: 0, cpuPct: 30 }], [{ t, hosts: 1, hostCpuMax: 10, participants: { 'loadtest-01': 10 } }], 60)[0].checks.find((c) => c.check.startsWith('sound and picture'))?.pass;
  assert.equal(reception(samples(9, 5)), true);
  assert.equal(reception(samples(5, 5)), false); // the moderator sees every camera
  assert.equal(reception(samples(9, 4)), false);
});

// regression: V-L1c 2026-11-19 (a second Ctrl-C ended the cleanup; small rooms; a group admitted twice).
test('a second signal waits for the cleanup instead of cutting it short', async () => {
  const events: string[] = [];
  let finish: () => void = () => undefined;
  const cleanup = (why: string) => (events.push(`cleanup ${why}`), new Promise<void>((r) => (finish = r)));
  const onSignal = signalHandler(cleanup, (code) => events.push(`exit ${code}`), () => events.push('wait'));
  onSignal('SIGINT');
  onSignal('SIGINT');
  onSignal('SIGTERM');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events, ['cleanup SIGINT', 'wait', 'wait']); // no exit while the cleanup runs
  finish();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events, ['cleanup SIGINT', 'wait', 'wait', 'exit 1']);
});

test('the hold of a step with small rooms starts after its last join, and a group may be admitted once', () => {
  // 10 bots in rooms of 3: the last bot is room 4's moderator (18 s); room 3's guests wait for theirs until 27 s and
  // 29 s (2 s apart, S1-01c).
  const p = computePlan({ steps: [10], meetingSize: 3, botsPerTask: 6, rampS: 2, holdS: 60, leadS: 0, firstLaunchAt: 0 });
  const bots = p.tasks.flatMap((t) => t.bots);
  assert.equal(bots[bots.length - 1].joinAt, 18_000);
  assert.deepEqual(bots.filter((b) => b.room === 'loadtest-03').map((b) => b.joinAt), [12_000, 27_000, 29_000]);
  assert.equal(p.steps[0].rampEnd, 29_000);
  assert.equal(p.steps[0].end, 89_000);
  assert.deepEqual(duplicateGroups([{ securityGroupId: 'sg-a' }, { securityGroupId: 'sg-b' }]), []);
  assert.deepEqual(duplicateGroups([{ securityGroupId: 'sg-a' }, { securityGroupId: 'sg-b' }, { securityGroupId: 'sg-a' }]), ['sg-a']);
});

// owner-order: 2026-11-18 (L2a: acceptance suite, target version 2, tiers, report with redaction, first checks).
test('target version 2 is checked, version 1 is converted, and the further rules hold', () => {
  const v2 = JSON.parse(readFileSync(join(CONFIG_DIR, 'example.json'), 'utf8'));
  const { target, converted } = parseTarget('example', v2);
  assert.equal(converted, false);
  assert.equal(target.load?.maxTasks, 40);
  const v1 = {
    account: '123456789012', region: 'eu-central-1', origin: v2.greenlight.url, bbbApi: v2.bbbApi.url,
    secrets: { bbbApiSecretArn: v2.bbbApi.secret.secretArn, greenlightAdminSecretArn: v2.greenlight.admin.secretArn, kmsKeyArn: v2.aws.kmsKeyArn },
    admit: v2.network.admit, hostFilter: v2.hosts.ec2Filter, maxTasks: 40,
  };
  const c = parseTarget('old', v1);
  assert.equal(c.converted, true);
  assert.deepEqual(convertV1(v1), { schemaVersion: 2, greenlight: v2.greenlight, bbbApi: v2.bbbApi, aws: v2.aws, network: v2.network, hosts: { ec2Filter: v2.hosts.ec2Filter }, load: v2.load });
  const noAws = structuredClone(v2);
  delete noAws.aws;
  assert.throws(() => parseTarget('x', noAws), /greenlight.admin names a secret ARN, so aws/);
  const envOnly = { schemaVersion: 2, greenlight: { url: 'https://gl.example', admin: { emailEnv: 'GL_EMAIL', passwordEnv: 'GL_PASSWORD' } }, bbbApi: { url: 'https://api.example', secret: { env: 'BBB_SECRET' } } };
  assert.equal(parseTarget('laptop', envOnly).target.aws, undefined);
});

// regression: V-L2a (2026-11-19) found no test that tells the two target loaders apart; the generator's jest test reads the same file.
test('the suite names the problems of the shared target cases (target-cases.json), and checks a name before it reads', () => {
  const { cases } = JSON.parse(readFileSync(join(import.meta.dirname, 'target-cases.json'), 'utf8')) as { cases: { case: string; name: string; target: unknown; suite: string[] }[] };
  for (const c of cases) {
    let message = '';
    try {
      parseTarget(c.name, c.target);
    } catch (e) {
      message = (e as Error).message;
    }
    const problems = message ? message.split('\n  - ').slice(1) : [];
    assert.equal(problems.length, c.suite.length, `${c.case}: ${message}`);
    c.suite.forEach((p, i) => assert.ok(problems[i].includes(p), `${c.case}: want "${p}", got "${problems[i]}"`));
  }
  assert.throws(() => loadTarget('../../package'), /--target "..\/..\/package": target name must be/);
});

test('secrets come from the environment once or by ARN, and the redactor learns them', async () => {
  const env: NodeJS.ProcessEnv = { GL_EMAIL: 'admin@example.com', GL_PASSWORD: 'pw-123456', BBB_SECRET: 'api-secret-value' };
  const r = new Redactor();
  assert.deepEqual(await resolveAdmin({ emailEnv: 'GL_EMAIL', passwordEnv: 'GL_PASSWORD' }, r, undefined, env), { email: 'admin@example.com', password: 'pw-123456' });
  assert.equal(await resolveSecret({ env: 'BBB_SECRET' }, r, undefined, env), 'api-secret-value');
  assert.deepEqual(env, {}); // read once, then removed
  await assert.rejects(resolveSecret({ env: 'BBB_SECRET' }, r, undefined, env), /BBB_SECRET is not set/);
  const read = async (arn: string) => (arn.endsWith('admin-AbCdEf') ? JSON.stringify({ email: 'a@b.example', password: 'from-arn-pw' }) : 'arn-secret-x');
  assert.equal((await resolveAdmin({ secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:admin-AbCdEf' }, r, read)).password, 'from-arn-pw');
  assert.equal(r.text('pw-123456 api-secret-value from-arn-pw admin@example.com'), '<secret> <secret> <secret> <secret>');
  // V-L2a: a secret that is not JSON gets a fixed message; JSON.parse's own quotes the start of the value.
  const plain = 'Plain-Admin-Password-0123';
  await assert.rejects(
    resolveAdmin({ secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:admin-AbCdEf' }, r, async () => plain),
    (e: Error) => e.message === 'the Greenlight administrator secret is not JSON with email and password' && !e.message.includes('Plain'),
  );
  assert.equal(r.text(plain), '<secret>');
});

test('the redactor cuts secrets, URL queries and IPv4 addresses, also inside JSON', () => {
  const r = new Redactor();
  r.add('s3cr3t-value');
  r.add('abc'); // too short to be one of ours
  assert.equal(r.text('join https://h.example/api/join?checksum=1&x=2 from 203.0.113.7 with s3cr3t-value, version 4.0.2'), 'join https://h.example/api/join?(cut) from <ipv4> with <secret>, version 4.0.2');
  assert.deepEqual(r.json({ a: ['10.20.1.10', 'abc'], b: { c: 's3cr3t-value!' } }), { a: ['<ipv4>', 'abc'], b: { c: '<secret>!' } });
  // V-L2a: keys too, since measurements are keyed by host names (an IPv4 host, a secret in a key).
  assert.deepEqual(r.json({ m: { '203.0.113.9 days valid': 30, 'key s3cr3t-value': 1 } }), { m: { '<ipv4> days valid': 30, 'key <secret>': 1 } });
  assert.equal(r.text('wss://h.example/ws?sessionToken=t0k3n&x=1'), 'wss://h.example/ws?(cut)');
  assert.equal(cut('ws://h.example/ws?sessionToken=t0k3n'), 'ws://h.example/ws?(cut)');
  // Lead after V-L2a-2: dashed IPv4 of EC2 names, IPv6, and the encoded forms of a known secret.
  assert.equal(r.text('ec2-3-120-11-22.eu-central-1.compute.amazonaws.com ip-10-0-1-5.ec2.internal at 10-0-1-5'), 'ec2-<ipv4>.eu-central-1.compute.amazonaws.com ip-<ipv4>.ec2.internal at <ipv4>');
  assert.equal(r.text('2001:db8:85a3:0:0:8a2e:370:7334 [fe80::1]:443 ::ffff:10.0.0.5 2001:DB8::42'), '<ipv6> [<ipv6>]:443 <ipv6> <ipv6>');
  assert.equal(r.text('2026-11-19T04:29:35.554Z took 00:21, sha a3bb721, g1-3.bbb.example.com'), '2026-11-19T04:29:35.554Z took 00:21, sha a3bb721, g1-3.bbb.example.com');
  const tricky = 'p@ss w/rd+"x"';
  r.add(tricky);
  const b64 = Buffer.from(tricky).toString('base64');
  assert.equal(r.text(`${encodeURIComponent(tricky)} ${b64} ${b64.replace(/=+$/, '')} ${Buffer.from(tricky).toString('base64url')} ${JSON.stringify(tricky)}`), '<secret> <secret> <secret> <secret> "<secret>"');
});

test('the report has three redacted files with pass or fail per function', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acc-report-'));
  const r = new Redactor();
  r.add('top-secret-pw');
  const checks: CheckResult[] = [
    result('GL-1', 'sign-in', 'smoke', 'pass', undefined, { signIn: 200 }),
    result('HDR-1', 'headers <script>', 'full', 'fail', 'no HSTS; password top-secret-pw seen'),
    result('X-1', 'later', 'full', 'skip', 'not in this version'),
  ];
  const report = writeReport(dir, { runId: 'acc-1', target: 't', tier: 'full', platform: 'ecs', startedAt: 's', endedAt: 'e', hosts: ['gl.example'], notes: ['from 198.51.100.4'] }, checks, r);
  assert.equal(report.pass, false);
  assert.deepEqual(report.counts, { pass: 1, fail: 1, skip: 1, error: 0 });
  const all = ['report.json', 'report.md', 'report.html'].map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
  assert.ok(!all.includes('top-secret-pw') && !all.includes('198.51.100.4'));
  assert.match(readFileSync(join(dir, 'report.md'), 'utf8'), /\| HDR-1 \| headers <script> \| FAIL \| no HSTS; password <secret> seen \|/);
  const html = readFileSync(join(dir, 'report.html'), 'utf8');
  assert.ok(html.includes('headers &lt;script&gt;') && !html.includes('<script>'));
  assert.equal(buildReport({ runId: 'r', target: 't', tier: 'smoke', platform: 'ecs', startedAt: '', endedAt: '', hosts: [], notes: [] }, [checks[0], checks[2]]).pass, true); // a skip does not fail
  // V-L2a M11: a check that erred did not run, so the run fails (a pass would be a false acceptance).
  const erred = buildReport({ runId: 'r', target: 't', tier: 'smoke', platform: 'ecs', startedAt: '', endedAt: '', hosts: [], notes: [] }, [checks[0], result('TLS-1', 'tls', 'smoke', 'error', 'boom')]);
  assert.deepEqual([erred.pass, erred.counts.error], [false, 1]);
  assert.ok(inTier('smoke', 'full') && inTier('full', 'load') && !inTier('full', 'smoke') && !inTier('load', 'full'));
});

const response = (status: number, body = '', headers: Record<string, string> = {}) => new Response(body, { status, headers });

test('TLS: chain, name, lifetime, protocol and the redirect from port 80', async () => {
  const now = Date.parse('2026-11-19T00:00:00Z');
  const good = async () => ({ authorized: true, nameOk: true, validTo: 'Jan 30 00:00:00 2027 GMT', protocol: 'TLSv1.3' });
  const redirect = async (url: string) => response(301, '', { location: url.replace('http:', 'https:') });
  const ok = await tlsCheck(['a.example', 'a.example', 'b.example'], good, redirect, now);
  assert.equal(ok.status, 'pass', ok.reason);
  assert.equal(ok.measurements?.['a.example days valid'], 72);
  const bad = await tlsCheck(['a.example'], async () => ({ authorized: false, authorizationError: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', nameOk: false, validTo: 'Nov 25 00:00:00 2026 GMT', protocol: 'TLSv1.1' }), async () => response(200), now);
  assert.equal(bad.status, 'fail');
  assert.match(bad.reason ?? '', /does not verify[\s\S]*does not name[\s\S]*valid 6 more days[\s\S]*TLSv1.1[\s\S]*without a redirect/);
  const closed = await tlsCheck(['a.example'], good, async () => { throw new Error('connect ECONNREFUSED'); }, now);
  assert.equal(closed.status, 'pass'); // a closed port 80 is no downgrade
});

test('security headers and reach are judged on what the servers answer', async () => {
  const strict = { 'strict-transport-security': 'max-age=63072000', 'x-content-type-options': 'nosniff', 'x-frame-options': 'SAMEORIGIN', server: 'nginx' };
  assert.equal((await headersCheck('https://gl.example', async () => response(200, '', strict))).status, 'pass');
  const weak = await headersCheck('https://gl.example', async () => response(200, '', { server: 'nginx/1.27.0' }));
  assert.equal(weak.status, 'fail');
  assert.equal(weak.measurements?.serverVersionShown, true);
  const off = await headersCheck('https://gl.example', async () => response(200, '', { ...strict, 'strict-transport-security': 'max-age=0' }));
  assert.match(off.reason ?? '', /Strict-Transport-Security without a max-age above 0/); // V-L2a: max-age=0 switches HSTS off
  const t = parseTarget('example', JSON.parse(readFileSync(join(CONFIG_DIR, 'example.json'), 'utf8'))).target;
  const fake = async (url: string) => (url.includes('g1-1') ? response(502) : url.includes('/bigbluebutton/api') ? response(200, '<response><returncode>SUCCESS</returncode></response>') : response(200));
  const r = await reach(t, ['g1-1.bbb.example.com'], fake);
  assert.equal(r.status, 'fail');
  assert.match(r.reason ?? '', /g1-1.bbb.example.com answered HTTP 502/);
  assert.equal((await reach(t, ['g1-2.bbb.example.com'], fake)).status, 'pass');
  assert.match((await reach(t, [], fake)).reason ?? '', /no BigBlueButton host known/);
  // V-L2a M16: HTTP 200 is not enough; the API's returncode must be SUCCESS.
  const failed = async (url: string) => (url.includes('/bigbluebutton/api') ? response(200, url.includes('scalelite') ? '<response><returncode>FAILED</returncode></response>' : '<response><returncode>SUCCESS</returncode></response>') : response(200));
  assert.match((await reach(t, ['g1-2.bbb.example.com'], failed)).reason ?? '', /API answered FAILED/);
  const html = async (url: string) => (url.includes('g1-2') ? response(200, '<html>maintenance</html>') : fake(url));
  assert.match((await reach(t, ['g1-2.bbb.example.com'], html)).reason ?? '', /g1-2.bbb.example.com answered HTTP 200/);
});

test('audio and camera need every other bot, in time', () => {
  const facts = windowFacts(...readings(1));
  const ok = [{ name: 'm', audioMs: 2000, videoMs: 400, facts }, { name: 'g', audioMs: 1800, videoMs: 380, facts }];
  assert.equal(audioCheck(ok).status, 'pass');
  assert.equal(videoCheck(ok).status, 'pass');
  const silent = [ok[0], { ...ok[1], facts: windowFacts(...readings(1, { noAudio: true })) }];
  assert.match(audioCheck(silent).reason ?? '', /g hears 0 of 1/);
  assert.match(videoCheck([ok[0], { ...ok[1], videoMs: undefined }]).reason ?? '', /g: camera not on/);
  // V-L2a M4 and M6: audio that arrives without sound, and video that arrives but is not decoded, must fail.
  const mute = windowFacts(...readings(1, { silent: true }));
  assert.equal(mute.inAudioRising, 1);
  assert.match(audioCheck([ok[0], { ...ok[1], facts: mute }]).reason ?? '', /g hears 0 of 1/);
  const undecoded = windowFacts(...readings(1, { undecoded: true }));
  assert.match(videoCheck([ok[0], { ...ok[1], facts: undecoded }]).reason ?? '', /g sees 0 of 1 cameras/);
});

// regression: V-L2a (2026-11-19): an error after MEET-1 was reported as a second MEET-1, and the fake media folder stayed in the temp directory.
test('a meeting step that throws is an error of its own check, and the fake media folder goes when the process ends', async () => {
  const facts = windowFacts(...readings(1));
  const session = { bots: [{ name: 'm', audioMs: 1, videoMs: 1, facts }, { name: 'g', audioMs: 1, videoMs: 1, facts }], clientHosts: ['g1-1.bbb.example.com'], meet: result('MEET-1', 'meet', 'smoke', 'pass') } as unknown as Session;
  const boom = async () => Promise.reject(new Error('boom'));
  const ran = await runMeeting({ open: async () => session, chat: boom, close: async () => result('END-1', 'end', 'smoke', 'pass') });
  assert.deepEqual(ran.checks.map((c) => `${c.id} ${c.status}`), ['MEET-1 pass', 'AUD-1 pass', 'VID-1 pass', 'CHAT-1 error', 'END-1 pass']);
  const closeFails = await runMeeting({ open: async () => session, chat: async () => result('CHAT-1', 'chat', 'smoke', 'pass'), close: boom });
  assert.deepEqual(closeFails.checks.map((c) => `${c.id} ${c.status}`), ['MEET-1 pass', 'AUD-1 pass', 'VID-1 pass', 'CHAT-1 pass', 'END-1 error']);
  let abandoned = 0;
  const notOpen = await runMeeting({ open: boom, chat: boom, close: boom, abandon: async () => abandoned++ });
  assert.deepEqual(notOpen.checks.map((c) => `${c.id} ${c.status}`), ['MEET-1 error', 'AUD-1 skip', 'VID-1 skip', 'CHAT-1 skip', 'END-1 skip']);
  assert.equal(abandoned, 1);
  // A child process makes the folder and ends by process.exit, then one is ended by SIGTERM; neither folder remains.
  const media = join(import.meta.dirname, '..', 'src', 'core', 'media.ts');
  const child = (end: string) => execFileSync(process.execPath, ['--input-type=module', '-e', `const { tempFakeMedia } = await import(${JSON.stringify(media)}); const m = tempFakeMedia('acc-test-'); console.log(m.dir); ${end}`], { encoding: 'utf8' }).trim();
  const exited = child('process.exit(0)');
  assert.ok(exited.includes('acc-test-') && !existsSync(exited), exited);
  const killed = await new Promise<string>((resolve) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', `const { tempFakeMedia } = await import(${JSON.stringify(media)}); console.log(tempFakeMedia('acc-test-').dir); setInterval(() => {}, 1000);`]);
    let out = '';
    p.stdout.on('data', (d) => {
      out += d;
      if (out.includes('\n')) p.kill('SIGTERM');
    });
    p.on('close', () => resolve(out.trim()));
  });
  assert.ok(killed.includes('acc-test-') && !existsSync(killed), killed);
});

// regression: S1-01c on test1, 2026-11-25 (the client ignored the first mute click of 18 of 24 listeners)
test('a listener clicks mute again when the client ignored the click, and gives up after three', async () => {
  /** A page whose microphone mutes only from the `takesAt`-th click on (0: never). */
  const page = (takesAt: number) => {
    let clicks = 0;
    return {
      clicks: () => clicks,
      locator: (sel: string) => ({
        click: async () => { if (sel === '[data-test=muteMicButton]') clicks++; },
        waitFor: async () => { if (!takesAt || clicks < takesAt) throw new Error('timeout'); },
      }),
    };
  };
  const p1 = page(1);
  assert.equal(await muteMicrophone(p1 as never, 3, 0), 1);
  const p2 = page(2);
  assert.equal(await muteMicrophone(p2 as never, 3, 0), 2);
  assert.equal(p2.clicks(), 2);
  const never = page(0);
  await assert.rejects(muteMicrophone(never as never, 3, 0), /still open after 3 clicks/);
  assert.equal(never.clicks(), 3);
});
