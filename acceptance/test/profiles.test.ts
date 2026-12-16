// The network profiles TURN-2 and NEG-1: their judges, and the probe program against servers on 127.0.0.1 only.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { classifyError, judgeNeg1, judgeTurn2, neg1Entries, type ProbeResult, tcpEgressPorts } from '../src/checks/profiles.ts';
import { foreignArns } from '../src/core/target.ts';
import { Redactor } from '../src/core/redact.ts';
import { computePlan, DEFAULT_STEP_LIMITS, evaluateSteps, type JoinRecord, LOAD_PROFILES, type LoadProfileName, type Plan, POSTGRES_WINDOW_MS, postgresCpuPct, PROFILE_LIMITS, profileOptions, sampleRow, type SampleRecord, saturation, type StageReading, type StepLimits, type StepVerdict } from '../src/load/plan.ts';

// owner-order: 2026-11-19 (L2c part 2: the network profiles TURN-2 and NEG-1, offline)
test('NEG-1: silence counts only after the control answered; an answer or an unknown outcome fails', () => {
  const closed: ProbeResult[] = [{ name: 'Greenlight', outcome: 'closed', detail: 'timed out' }, { name: 'API', outcome: 'closed', detail: 'ECONNREFUSED' }];
  assert.equal(judgeNeg1({ status: 200, detail: 'HTTP 200' }, closed).status, 'pass');
  // A task without internet sees silence everywhere: that proves nothing.
  assert.match(judgeNeg1({ detail: 'timed out' }, closed).reason ?? '', /reached no public endpoint .*nothing is proven/);
  assert.match(judgeNeg1({ status: 200, detail: 'HTTP 200' }, [...closed, { name: 'g1-1:8443', outcome: 'answered', detail: 'TCP connected' }]).reason ?? '', /g1-1:8443 answered an outsider/);
  assert.match(judgeNeg1({ status: 200, detail: 'HTTP 200' }, [{ name: 'Greenlight', outcome: 'answered', detail: 'HTTP 403' }]).reason ?? '', /Greenlight answered an outsider \(HTTP 403\)/);
  assert.match(judgeNeg1({ status: 200, detail: 'HTTP 200' }, [{ name: 'API', outcome: 'unknown', detail: 'ENOTFOUND' }]).reason ?? '', /API: no proof of closed/);
  assert.equal(judgeNeg1({ status: 200, detail: 'HTTP 200' }, []).status, 'fail');
  // A control that answered but not with 200 proves no working internet path either.
  assert.equal(judgeNeg1({ status: 503, detail: 'HTTP 503' }, closed).status, 'fail');
  // V-L2c-part2 finding 2: only a refusal is closed; a reset or a broken socket came after the connection opened.
  assert.equal(classifyError(Object.assign(new Error('x'), { name: 'TimeoutError' })), 'unknown');
  assert.equal(classifyError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })), 'answered');
  assert.equal(classifyError(Object.assign(new Error('other side closed'), { cause: { code: 'UND_ERR_SOCKET' } })), 'answered');
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'EHOSTUNREACH' })), 'unknown');
  assert.equal(classifyError(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })), 'closed');
  assert.equal(classifyError(Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } })), 'unknown');
  assert.equal(classifyError(new Error('certificate has expired')), 'unknown');
  // V-L2c-part2 finding 1: the ports the outsider group lets out, from its egress rules (IPv4 only).
  const rules = [
    { IsEgress: true, IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIpv4: '0.0.0.0/0' },
    { IsEgress: true, IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432, CidrIpv4: '0.0.0.0/0' },
    { IsEgress: true, IpProtocol: 'udp', FromPort: 16384, ToPort: 32768, CidrIpv4: '0.0.0.0/0' },
    { IsEgress: false, IpProtocol: 'tcp', FromPort: 8443, ToPort: 8443, CidrIpv4: '0.0.0.0/0' },
    { IsEgress: true, IpProtocol: 'tcp', FromPort: 8443, ToPort: 8443 },
  ];
  assert.deepEqual(tcpEgressPorts(rules, [443, 5432, 8443, 20000, 443]), [443, 5432]);
  assert.deepEqual(tcpEgressPorts([{ IsEgress: true, IpProtocol: '-1', CidrIpv4: '0.0.0.0/0' }], [8443]), [8443]);
  assert.deepEqual(neg1Entries('https://gl.example', 'https://api.example', [{ host: 'db.example', port: 5432 }]).map((x) => `${x.name} ${x.host}:${x.port}`), ['Greenlight gl.example:443', 'BigBlueButton API api.example:443', 'db.example:5432 db.example:5432']);
  // V-L2c-part2 finding 4: a stack in another account stops the orchestrator before it writes anything.
  assert.equal(foreignArns(['arn:aws:cloudformation:eu-central-1:210987654321:stack/BbbLoadtest-t/x'], '123456789012'), 1);
  assert.equal(foreignArns(['arn:aws:cloudformation:eu-central-1:123456789012:stack/BbbLoadtest-t/x'], '123456789012'), 0);
});

test('TURN-2: the stage reached on 443, audio and video flowed, and only relay pairs', () => {
  const ok = { pass: true, detail: 'every check of the step passed' };
  const relay = [{ name: 'b0', pairs: ['relay'] }, { name: 'b1', pairs: ['relay', 'relay'] }];
  assert.equal(judgeTurn2(true, ok, relay).status, 'pass');
  assert.match(judgeTurn2(false, ok, relay).reason ?? '', /did not reach the stage on 443/);
  assert.match(judgeTurn2(true, { pass: false, detail: 'sound and picture from every other bot' }, relay).reason ?? '', /audio and video without UDP: sound and picture/);
  assert.match(judgeTurn2(true, ok, [{ name: 'b0', pairs: ['relay', 'srflx'] }]).reason ?? '', /b0 uses a pair that is not relay/);
  assert.match(judgeTurn2(true, ok, [{ name: 'b0', pairs: [] }]).reason ?? '', /b0 has no selected candidate pair/);
  assert.equal(judgeTurn2(true, ok, []).status, 'fail');
  // The LTSAMPLE row carries the pairs TURN-2 reads.
  assert.deepEqual(sampleRow('b0', 'r0', [], [{ t: 'pair', id: '0:p', local: 'relay' }]).pairs, ['relay']);
});

test('the probe program reports answered, closed and its control, on 127.0.0.1 only', async () => {
  const http = createServer((_q, r) => r.writeHead(503).end('down'));
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const tcp = createTcpServer((c) => c.end());
  await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
  const port = (s: { address(): unknown }) => (s.address() as { port: number }).port;
  // A port that was open and is closed again: nothing listens there.
  const gone = createTcpServer();
  await new Promise<void>((r) => gone.listen(0, '127.0.0.1', r));
  const closedPort = port(gone);
  await new Promise((r) => gone.close(r));
  const input = {
    run: 'lt-test',
    control: `http://127.0.0.1:${port(http)}/`,
    tcp: [{ name: 'tcp-open', host: '127.0.0.1', port: port(tcp) }, { name: 'tcp-refused', host: '127.0.0.1', port: closedPort }, { name: 'not-let-out', host: '127.0.0.1', port: port(http) }],
    // The http server's port is open, but the group lets it not out: the probe must not try it and call it closed.
    reachablePorts: [port(tcp), closedPort],
  };
  try {
    const run = async (file: string) => {
      const env = { ...process.env, LT_PROBE: JSON.stringify(input), GL_EMAIL: 'admin@example.com', GL_PASSWORD: 'x' };
      const { stdout } = await promisify(execFile)(process.execPath, [join(import.meta.dirname, '..', 'src', 'load', file)], { env });
      return JSON.parse(stdout.slice(stdout.indexOf('{')));
    };
    // probe.ts names what it finds; task.ts, the image's entry point, drops the administrator before the probe runs.
    assert.deepEqual((await run('probe.ts')).secretsInEnv, ['GL_EMAIL', 'GL_PASSWORD']);
    const line = await run('task.ts');
    assert.deepEqual(line.secretsInEnv, []);
    assert.equal(line.run, 'lt-test');
    assert.deepEqual(line.control, { status: 503, detail: 'HTTP 503' });
    assert.deepEqual(line.probes.map((p: ProbeResult) => `${p.name} ${p.outcome}`), ['tcp-open answered', 'tcp-refused closed', 'not-let-out unknown']);
    // The control answered 503, so NEG-1 would still fail: only a 200 counts.
    assert.equal(judgeNeg1(line.control, line.probes).status, 'fail');
  } finally {
    http.close();
    tcp.close();
  }
});

// owner-order: 2026-11-24 (S1-01b: the load profiles of S1 section 10 and their stop at the first failing step)
const profilePlan = (name: LoadProfileName): Plan => {
  const p = LOAD_PROFILES[name];
  return computePlan({ steps: p.steps, meetingSize: p.meetingSize, botsPerTask: 6, rampS: p.rampS, holdS: p.holdMin * 60, leadS: 300, firstLaunchAt: 0, ...profileOptions(p, 60) });
};

test('the load profiles plan a lecture, groups and a spike as S1 names them', () => {
  const lecture = profilePlan('lecture');
  const lb = lecture.tasks.flatMap((t) => t.bots);
  assert.deepEqual(lecture.rooms, ['loadtest-01']);
  assert.deepEqual(lecture.steps.map((s) => s.bots), [25, 50, 100, 150, 200]);
  assert.deepEqual(lb.filter((b) => b.camera !== false).map((b) => `${b.name} ${b.role} mic ${b.mic} screen ${b.screen}`), ['loadtest-01-00 moderator mic true screen true']);
  assert.ok(lb.slice(1).every((b) => b.camera === false && b.mic === false && !b.screen));

  const groups = profilePlan('groups');
  const gb = groups.tasks.flatMap((t) => t.bots);
  assert.equal(groups.rooms.length, 10);
  assert.deepEqual(groups.rooms.map((r) => gb.filter((b) => b.room === r).length), Array(10).fill(15));
  assert.deepEqual(groups.rooms.map((r) => gb.filter((b) => b.room === r && b.camera !== false && b.mic !== false).length), Array(10).fill(5));
  assert.deepEqual(groups.steps.map((_, k) => new Set(groups.tasks.filter((t) => t.step === k).flatMap((t) => t.bots.map((b) => b.room))).size), [2, 2, 2, 2, 2]);

  const spike = profilePlan('spike');
  const sb = spike.tasks.flatMap((t) => t.bots);
  const mods = sb.filter((b) => b.role === 'moderator');
  const guests = sb.filter((b) => b.role === 'viewer');
  assert.equal(mods.length, 5);
  assert.equal(guests.length, 100);
  // The meetings run before the spike, so that every guest's join is part of it and none waits for a moderator.
  assert.ok(Math.max(...mods.map((b) => b.joinAt)) < Math.min(...guests.map((b) => b.joinAt)));
  assert.ok(guests.every((g) => g.joinAt >= (mods.find((m) => m.room === g.room)?.joinAt ?? Infinity) + 15_000));
  assert.ok(Math.max(...guests.map((b) => b.joinAt)) - Math.min(...guests.map((b) => b.joinAt)) < 60_000, '100 joins within 60 s');

  // Saturation: a step launches only after the previous hold and its verdict, so that the run can stop before it.
  for (const p of [lecture, groups]) assert.ok(p.steps.every((s, k) => k === 0 || s.launchAt === p.steps[k - 1].end + 90_000));
  // Each step holds 10 minutes after its last join, as the ramp does; the single spike step 5.
  assert.deepEqual([lecture, groups, spike].map((p) => [...new Set(p.steps.map((s) => (s.end - s.rampEnd) / 60_000))]), [[10], [10], [5]]);
});

/** A lecture of 4: the moderator presents (camera, sound, screen), 3 listeners with muted microphones. */
function lectureOf4(o: { media?: boolean } = {}) {
  const plan = computePlan({ steps: [4], meetingSize: 4, botsPerTask: 4, rampS: 1, holdS: 300, leadS: 0, firstLaunchAt: 0, ...(o.media === false ? {} : { media: LOAD_PROFILES.lecture.media }) });
  const joins: JoinRecord[] = plan.tasks[0].bots.map((b) => ({ name: b.name, room: b.room, role: b.role, task: 0, joinAt: b.joinAt, joinedAt: b.joinAt + 3000, joinMs: 3000, audioMs: 2000 }));
  const t = plan.steps[0].rampEnd + 120_000;
  const facts = { inAudioRising: 1, outAudio: true, outVideo: false, maxLossPct: 0, maxAudioJitterMs: 3, maxRttMs: 30 };
  const samples: SampleRecord[] = joins.map((j) => ({ ...facts, t, name: j.name, room: j.room, task: 0, ...(j.role === 'moderator' ? { inAudioWithSound: 0, inVideoRising: 0 } : { inAudioWithSound: 1, inVideoRising: 2 }) }));
  const from = plan.steps[0].rampEnd + 60_000; // the hold's first judged instant (evaluateSteps)
  const pg = (pct: number, at = from) => [{ t: at, pct }];
  const readings: StageReading[] = [{ t, hosts: 1, hostCpuMax: 20, postgresCpu: pg(30), participants: { 'loadtest-01': 4 } }];
  const fails = (x: { j?: JoinRecord[]; s?: SampleRecord[]; r?: StageReading[]; l?: StepLimits } = {}) =>
    evaluateSteps(plan, x.j ?? joins, x.s ?? samples, [{ t, task: 0, cpuPct: 40 }], x.r ?? readings, 60, x.l ?? { ...DEFAULT_STEP_LIMITS, ...PROFILE_LIMITS })[0].checks.filter((c) => !c.pass).map((c) => `${c.check}: ${c.value}`);
  return { plan, from, pg, joins, samples, readings, fails };
}

test('a profile step expects what each bot sends and holds the limits of S1', () => {
  const { pg, joins, samples, readings, fails } = lectureOf4();
  assert.deepEqual(fails(), []);
  // A listener receives the presenter's sound, camera and screen; without the screen the sample is short.
  assert.deepEqual(fails({ s: [samples[0], { ...samples[1], inVideoRising: 1 }, ...samples.slice(2)] }), ['sound and picture from every other bot: 75 % of 4 samples']);
  // The same samples in a plan where every bot sends camera and sound (the ramp): the listeners lack the others.
  assert.deepEqual(lectureOf4({ media: false }).fails(), ['sound and picture from every other bot: 0 % of 4 samples']);
  assert.deepEqual(fails({ j: joins.map((j) => ({ ...j, joinMs: 6000 })) }), ['time to join, p95: 6000 ms']);
  // Just above the limits of S1: join p95 5 s, packet loss p95 2 %.
  assert.deepEqual(fails({ j: joins.map((j) => ({ ...j, joinMs: 5001 })) }), ['time to join, p95: 5001 ms']);
  assert.deepEqual(fails({ s: samples.map((x) => ({ ...x, maxLossPct: 2.1 })) }), ['packet loss, p95: 2.1 %']);
  assert.deepEqual(fails({ j: joins.map((j) => ({ ...j, joinMs: 6000 })), l: DEFAULT_STEP_LIMITS }), []);
  assert.deepEqual(fails({ r: [{ ...readings[0], hostCpuMax: 75 }] }), ['host CPU, one-minute maximum: 75 %']);
  assert.deepEqual(fails({ r: [{ ...readings[0], postgresCpu: pg(60) }] }), ['PostgreSQL CPU of a host, maximum: 60 % of one vCPU']);
  assert.deepEqual(fails({ s: samples.map((x) => ({ ...x, maxAudioJitterMs: 31 })) }), ['audio jitter, p95: 31 ms']);
});

test('a metric that was not measured fails a profile step', () => {
  const { readings, fails } = lectureOf4();
  const { postgresCpu: _pg, ...noPg } = readings[0];
  assert.deepEqual(fails({ r: [noPg] }), ['PostgreSQL CPU of a host, maximum: no reading']);
  // Without a host count: the ramp reports "not measured" and passes; a profile fails.
  const noHosts = { ...readings[0], hosts: -1, hostCpuMax: undefined };
  assert.deepEqual(fails({ r: [noHosts] }), ['host CPU, one-minute maximum: not measured (no hostFilter in the target)']);
  assert.deepEqual(fails({ r: [noHosts], l: DEFAULT_STEP_LIMITS }), []);
  // Container Insights: only the PostgreSQL container's events count; 512 CPU units are half a vCPU.
  const ev = (o: object) => JSON.stringify({ Type: 'Container', ...o });
  const at = (timestamp: number, o: object) => ({ timestamp, message: ev(o) });
  assert.deepEqual(postgresCpuPct([at(60_000, { ContainerName: 'postgres', CpuUtilized: 512 }), at(60_000, { ContainerName: 'livekit', CpuUtilized: 2048 }), { timestamp: 60_000, message: JSON.stringify({ Type: 'Task', CpuUtilized: 4000 }) }, { timestamp: 60_000, message: 'not json' }]), [{ t: 60_000, pct: 50 }]);
  // Per minute the highest host counts; the minutes keep their own time, oldest first.
  assert.deepEqual(postgresCpuPct([at(120_000, { ContainerName: 'postgres', CpuUtilized: 256 }), at(60_000, { ContainerName: 'postgres', CpuUtilized: 768 }), at(120_000, { ContainerName: 'postgres', CpuUtilized: 512 })]), [{ t: 60_000, pct: 75 }, { t: 120_000, pct: 50 }]);
  assert.deepEqual(postgresCpuPct([at(60_000, { ContainerName: 'livekit', CpuUtilized: 2048 })]), []);
  assert.deepEqual(postgresCpuPct([{ message: ev({ ContainerName: 'postgres', CpuUtilized: 512 }) }]), []); // no timestamp
  assert.deepEqual(postgresCpuPct([]), []);
});

// regression: V-S1-01c-pgcpu, finding 1 (run 4 step 3 reported 80 % from a ramp minute; the hold itself was 71 %)
test('the PostgreSQL CPU counts only the minutes that start in the hold, not the join spike of the ramp', () => {
  const { plan, from, pg, readings, fails } = lectureOf4();
  const end = plan.steps[0].end;
  // One reading looks 5 minutes back: 90 % in the minute before the hold, 30 % from its start on.
  const spike = [{ ...readings[0], postgresCpu: [...pg(90, from - 60_000), ...pg(90, from - 1), ...pg(30), ...pg(30, from + 60_000)] }];
  assert.deepEqual(fails({ r: spike }), []);
  // The same 90 % in the hold's first minute fails, and a minute that starts at the hold's end does not count.
  assert.deepEqual(fails({ r: [{ ...readings[0], postgresCpu: [...pg(30), ...pg(90, from + 60_000)] }] }), ['PostgreSQL CPU of a host, maximum: 90 % of one vCPU']);
  assert.deepEqual(fails({ r: [{ ...readings[0], postgresCpu: [...pg(30), ...pg(90, end)] }] }), []);
  // Only ramp minutes: no reading of the hold.
  assert.deepEqual(fails({ r: [{ ...readings[0], postgresCpu: pg(30, from - 60_000) }] }), ['PostgreSQL CPU of a host, maximum: no reading']);
});

// V-S1-01c-pgcpu (mutants P2 to P4): the hold filter decides which minutes count, so the window only has to reach
// past the delivery delay (80 to 130 s seen on test1) plus a reading interval, and it is read on one page only.
test('a PostgreSQL reading looks back 5 minutes: past the delay, within one page of FilterLogEvents', () => {
  assert.equal(POSTGRES_WINDOW_MS, 300_000);
});

test('a profile run stops at its first failing step and reports the last one that passed, redacted', () => {
  const plan = computePlan({ steps: [10, 20, 30], meetingSize: 10, botsPerTask: 6, rampS: 1, holdS: 300, leadS: 60, firstLaunchAt: 0, judgeGapS: 90 });
  const v = (step: number, pass: boolean, value = '75 %'): StepVerdict => ({ step, bots: plan.steps[step - 1].bots, pass, checks: [{ check: 'join success rate', pass: true, value: '100 %', limit: '>= 99 %' }, { check: 'host CPU, one-minute maximum', pass, value, limit: '<= 70 %' }] });
  const bots = plan.tasks.flatMap((t) => t.bots);
  const join = (name: string, host?: string, error?: string): JoinRecord => ({ name, room: 'r', role: 'viewer', task: 0, joinAt: 0, ...(host ? { host, joinedAt: 1 } : {}), ...(error ? { error } : {}) });
  // Step 1's 10 bots on one host; a bot of the failing step 2 reached a second host, which step 1 never used.
  const joins = [...bots.slice(0, 10).map((b) => join(b.name, 'g1-0.bbb.example')), join(bots[10].name, 'g1-1.bbb.example')];
  assert.deepEqual(saturation(plan, [v(1, true), v(2, false), v(3, true)], joins), { stepsRun: 2, firstFailingStep: 2, firstViolation: ['host CPU, one-minute maximum = 75 % (limit <= 70 %)'], passedBots: 10, hosts: 1, seatsPerHost: 10 });
  // All steps passed: 30 bots, their joins on 2 hosts; a join that failed after it reached a third host does not count.
  const spread = bots.map((b, i) => (i === 29 ? join(b.name, 'g1-2.bbb.example', 'no audio within 120 s') : join(b.name, i % 2 ? 'g1-1.bbb.example' : 'g1-0.bbb.example')));
  assert.deepEqual(saturation(plan, [v(1, true), v(2, true), v(3, true)], spread), { stepsRun: 3, firstViolation: [], passedBots: 30, hosts: 2, seatsPerHost: 15 });
  // Rounded down: 25 bots on 2 hosts carry 12 each, not 13.
  const plan25 = computePlan({ steps: [25], meetingSize: 25, botsPerTask: 6, rampS: 1, holdS: 300, leadS: 60, firstLaunchAt: 0, judgeGapS: 90 });
  const j25 = plan25.tasks.flatMap((t) => t.bots).map((b, i) => join(b.name, i < 20 ? 'g1-0.bbb.example' : 'g1-1.bbb.example'));
  assert.equal(saturation(plan25, [{ step: 1, bots: 25, pass: true, checks: [] }], j25).seatsPerHost, 12);
  // Without a host in the joins (none reached a client): no hosts, no seats per host.
  assert.deepEqual(saturation(plan, [v(1, true), v(2, true), v(3, true)], []), { stepsRun: 3, firstViolation: [], passedBots: 30 });
  assert.deepEqual(saturation(plan, [v(1, false)], joins), { stepsRun: 1, firstFailingStep: 1, firstViolation: ['host CPU, one-minute maximum = 75 % (limit <= 70 %)'], passedBots: 0 });
  // The summary passes the run's redactor: no address and no secret value reaches summary.json.
  const redactor = new Redactor();
  redactor.add('s3cret-api-value');
  const out = JSON.stringify(redactor.json(saturation(plan, [v(1, false, 'ip-10-0-1-5 at 10.0.1.5 said s3cret-api-value')], joins)));
  assert.doesNotMatch(out, /10\.0\.1\.5|10-0-1-5|s3cret-api-value/);
  assert.match(out, /<ipv4> at <ipv4> said <secret>/);
});
