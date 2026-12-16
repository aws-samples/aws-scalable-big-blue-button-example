// L2c checks without a browser or AWS: OBS-1, PLAT-ECS, NEG-2 (against a fake fetch) and TURN-1's judge.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { negativeCheck, sameOriginScripts } from '../src/checks/negative.ts';
import { absenceRange, createdUnchanged, judgeObservability } from '../src/checks/observability.ts';
import { judgePlatform, rulesOf, serviceSuffix } from '../src/checks/platform.ts';
import { judgeTurn, pairTypes } from '../src/checks/turn.ts';
import { result } from '../src/core/check.ts';
import { reduceStats } from '../src/core/client.ts';
import { CONFIG_DIR, foreignArns, parseTarget } from '../src/core/target.ts';

// owner-order: 2026-11-19 (L2c: TURN-1, NEG-2, OBS-1, PLAT-ECS without deploy)
test('OBS-1: the alarms in the expected count, each with an action and OK, of aws.account; the dashboard exists', () => {
  const arn = (n: string, acct = '123456789012') => `arn:aws:cloudwatch:eu-central-1:${acct}:alarm:${n}`;
  const ok = [{ name: 'a', state: 'OK', actions: 1, arn: arn('a') }, { name: 'b', state: 'OK', actions: 1, arn: arn('b') }];
  assert.equal(judgeObservability(ok, 2, { name: 'd', exists: true }, '123456789012').status, 'pass');
  assert.equal(judgeObservability(ok, undefined, undefined).status, 'pass');
  assert.match(judgeObservability(ok, 3, undefined).reason ?? '', /2 alarms with the prefix, want 3/);
  assert.match(judgeObservability([...ok, { name: 'c', state: 'ALARM', actions: 1 }], 3, undefined).reason ?? '', /not OK: c \(ALARM\)/);
  // V-L2c finding 5: INSUFFICIENT_DATA is not OK (an alarm on a metric that never arrives stays in it).
  assert.match(judgeObservability([ok[0], { ...ok[1], state: 'INSUFFICIENT_DATA' }], 2, undefined).reason ?? '', /not OK: b \(INSUFFICIENT_DATA\)/);
  assert.match(judgeObservability([{ name: 'a', state: 'OK', actions: 0 }], 1, undefined).reason ?? '', /without an action: a/);
  assert.match(judgeObservability(ok, 2, { name: 'd', exists: false }).reason ?? '', /dashboard d does not exist/);
  assert.equal(judgeObservability([], undefined, undefined).status, 'fail');
  // V-L2c finding 4: alarms of another account do not judge the target.
  assert.match(judgeObservability([ok[0], { ...ok[1], arn: arn('b', '210987654321') }], 2, undefined, '123456789012').reason ?? '', /1 alarms do not name aws.account in their ARN/);
  // V-L2c-2 (c): an ARN without an account field, or none, proves nothing and counts as foreign.
  assert.equal(judgeObservability([ok[0], { ...ok[1], arn: 'arn:aws:cloudwatch:eu-central-1::alarm:b' }], 2, undefined, '123456789012').status, 'fail');
  assert.equal(judgeObservability([ok[0], { ...ok[1], arn: undefined }], 2, undefined, '123456789012').status, 'fail');
  assert.equal(foreignArns([arn('a'), arn('b', '210987654321'), 'not-an-arn', 'arn:aws:ecs:eu-central-1::service/x', undefined], '123456789012'), 4);
});

// S1-06k (REC-2, point 1): scaler-retention-missing stays INSUFFICIENT_DATA on a new stage until the nightly retention
// run writes its first data point. An absence alarm in INSUFFICIENT_DATA since its creation, less than its own
// evaluation range ago, passes and is named; anything else in INSUFFICIENT_DATA still fails.
test('OBS-1: an absence alarm waiting for its first data point since its creation passes only within its evaluation range', () => {
  const now = Date.parse('2026-11-29T11:30:00Z');
  const ok = { name: 'a', state: 'OK', actions: 1 };
  const fresh = { name: 'r', state: 'INSUFFICIENT_DATA', actions: 1, absenceRange: 172800, createdUnchanged: '2026-11-29T11:15:44.362Z' };
  const pass = judgeObservability([ok, fresh], 2, undefined, undefined, now);
  assert.equal(pass.status, 'pass');
  assert.match(pass.reason ?? '', /waiting for the first data point: r \(INSUFFICIENT_DATA since its creation 2026-11-29T11:15:44.362Z\)/);
  assert.equal(pass.measurements?.['waiting for first data'], 1);
  // Older than its range (2 days): the retention never ran, a fault.
  assert.match(judgeObservability([ok, fresh], 2, undefined, undefined, Date.parse('2026-12-01T11:15:44.362Z')).reason ?? '', /not OK: r \(INSUFFICIENT_DATA\)/);
  assert.equal(judgeObservability([ok, fresh], 2, undefined, undefined, Date.parse('2026-12-01T11:15:44.361Z')).status, 'pass');
  // Not an absence alarm, or a state change since the creation (back to INSUFFICIENT_DATA: the run stopped): a fault.
  assert.equal(judgeObservability([ok, { ...fresh, absenceRange: undefined }], 2, undefined, undefined, now).status, 'fail');
  assert.equal(judgeObservability([ok, { ...fresh, createdUnchanged: undefined }], 2, undefined, undefined, now).status, 'fail');
  // Only INSUFFICIENT_DATA waits; ALARM fails whatever its history; another problem still fails beside a wait.
  assert.match(judgeObservability([ok, { ...fresh, state: 'ALARM' }], 2, undefined, undefined, now).reason ?? '', /not OK: r \(ALARM\)/);
  const two = judgeObservability([ok, fresh], 3, undefined, undefined, now);
  assert.equal(two.status, 'fail');
  assert.match(two.reason ?? '', /2 alarms with the prefix, want 3; waiting for the first data point: r/);
});

test('OBS-1: createdUnchanged reads the newest creation of the name and any state change after it', () => {
  const t = (iso: string) => new Date(iso);
  const created = (iso: string) => ({ type: 'ConfigurationUpdate', summary: 'Alarm "bbb-test1-scaler-retention-missing" created', timestamp: t(iso) });
  const state = (iso: string) => ({ type: 'StateUpdate', summary: 'Alarm updated from INSUFFICIENT_DATA to OK', timestamp: t(iso) });
  const deleted = (iso: string) => ({ type: 'ConfigurationUpdate', summary: 'Alarm "bbb-test1-scaler-retention-missing" deleted', timestamp: t(iso) });
  // REC-2: the earlier stage's alarm of the same name went OK, was deleted; the new one has no state change yet.
  assert.equal(createdUnchanged([created('2026-11-29T11:15:44.362Z'), deleted('2026-11-28T16:00:00Z'), state('2026-11-28T10:00:00Z'), created('2026-11-28T09:00:00Z')]), '2026-11-29T11:15:44.362Z');
  assert.equal(createdUnchanged([state('2026-11-29T14:49:17Z'), created('2026-11-29T11:15:44.362Z')]), undefined);
  assert.equal(createdUnchanged([state('2026-11-29T11:15:44.362Z'), created('2026-11-29T11:15:44.362Z')]), undefined);
  assert.equal(createdUnchanged([deleted('2026-11-29T11:15:44Z'), { type: 'ConfigurationUpdate', summary: 'Alarm "x" updated', timestamp: t('2026-11-29T11:15:44Z') }]), undefined);
  assert.equal(createdUnchanged([]), undefined);
  assert.equal(createdUnchanged([{ type: 'ConfigurationUpdate', summary: 'Alarm "x" created' }]), undefined);
  // An Action item (the mail) is no state change by itself.
  assert.equal(createdUnchanged([{ type: 'Action', summary: 'Successfully executed action', timestamp: t('2026-11-29T12:00:00Z') }, created('2026-11-29T11:15:44.362Z')]), '2026-11-29T11:15:44.362Z');
});

test('OBS-1: absenceRange names only an absence alarm in INSUFFICIENT_DATA, with its range', () => {
  // scaler-retention-missing as synthesized: RecordingsExpired SampleCount, 2 x 86400 s, missing, INSUFFICIENT_DATA to the topic.
  const retention = { StateValue: 'INSUFFICIENT_DATA' as const, TreatMissingData: 'missing', InsufficientDataActions: ['arn:aws:sns:eu-central-1:123456789012:t'], Period: 86400, EvaluationPeriods: 2 };
  assert.equal(absenceRange(retention), 172800);
  assert.equal(absenceRange({ ...retention, StateValue: 'OK' }), undefined);
  assert.equal(absenceRange({ ...retention, StateValue: 'ALARM' }), undefined);
  // A target-group alarm (missing data breaches) or one without an INSUFFICIENT_DATA action is no absence alarm.
  assert.equal(absenceRange({ ...retention, TreatMissingData: 'breaching' }), undefined);
  assert.equal(absenceRange({ ...retention, TreatMissingData: 'notBreaching' }), undefined);
  assert.equal(absenceRange({ ...retention, InsufficientDataActions: [] }), undefined);
  assert.equal(absenceRange({ ...retention, InsufficientDataActions: undefined }), undefined);
  // A metric-math alarm has no Period of its own: no range, no wait.
  assert.equal(absenceRange({ ...retention, Period: undefined }), undefined);
});

test('PLAT-ECS: services at their desired count and deployed, instances active, every running host registered', () => {
  const svc = { name: 'Bbb-t-Frontend-greenlightService8F96E1FC-3j45Dx1oxOVN', desired: 1, running: 1, deployments: 1, rollout: 'COMPLETED', arn: 'arn:aws:ecs:eu-central-1:123456789012:service/bbb-t/x' };
  const inst = { ec2Id: 'i-1', status: 'ACTIVE', agentConnected: true };
  assert.equal(judgePlatform([svc], [inst], ['i-1'], { account: '123456789012' }).status, 'pass');
  // V-L2c-part6: a warm-pool instance that warms up runs but does not register with ECS (ECS_WARM_POOLS_CHECK). It is
  // no host: not "not registered", and not counted toward scaling.minHosts.
  const warm = judgePlatform([svc], [inst], ['i-1', 'i-w'], { account: '123456789012' }, { 'i-1': 'InService', 'i-w': 'Warmed:Pending' });
  assert.equal(warm.status, 'pass');
  assert.equal(warm.measurements?.['running hosts'], 1);
  assert.equal(warm.measurements?.['warm-pool instances left out'], 1);
  assert.match(judgePlatform([svc], [inst], ['i-1', 'i-w'], {}, { 'i-1': 'InService', 'i-w': 'InService' }).reason ?? '', /hosts not registered in a cluster: i-w/);
  assert.match(judgePlatform([svc, { ...svc, name: 'Bbb-t-Media-Generationg1g12meetService-x', desired: 1, running: 1 }], [inst], ['i-1', 'i-w'], { mayScaleToZero: ['Generation'], minHosts: 2 }, { 'i-1': 'InService', 'i-w': 'Warmed:Pending:Wait' }).reason ?? '', /1 hosts of hosts.ec2Filter run, want at least scaling.minHosts 2/);
  assert.equal(judgePlatform([svc], [inst], ['i-1'], {}, { 'i-1': 'InService' }).measurements?.['warm-pool instances left out'], undefined);
  assert.match(judgePlatform([{ ...svc, running: 0 }], [inst], ['i-1']).reason ?? '', /Bbb-t-Frontend-greenlightService8F96E1FC runs 0 of 1/);
  // V-L2c finding 5: desired 0 is down; rollout state and deployment count are judged on their own.
  assert.match(judgePlatform([{ ...svc, desired: 0, running: 0 }], [inst], []).reason ?? '', /has a desired count of 0/);
  // Services a scaler starts on demand (the BBB slots, measured on test1) may be at 0 when the target names them.
  const slot = { ...svc, name: 'Bbb-t-Media-Generationg1g11meetService6F5F11F7-o4q4w68w5DAp', desired: 0, running: 0 };
  assert.equal(judgePlatform([svc, slot], [inst], [], { mayScaleToZero: ['Generation'] }).status, 'pass');
  assert.equal(judgePlatform([svc, slot], [inst], [], { mayScaleToZero: ['Frontend'] }).status, 'fail');
  assert.match(judgePlatform([{ ...slot, desired: 1 }], [inst], [], { mayScaleToZero: ['Generation'] }).reason ?? '', /runs 0 of 1/);
  // V-L2c-2 (a): the Terraform form names its slot services bbb-<stage>-base-g1-1 and bbb-<stage>-meet-g1-1, so its
  // parts are base-g and meet-g (matched after the cluster's prefix bbb-<stage>-); 'Generation' (the CDK names) does not fit.
  const tf = [{ ...svc, name: 'bbb-t-base-g1-1', cluster: 'bbb-t', desired: 0, running: 0 }, { ...svc, name: 'bbb-t-meet-g1-1', cluster: 'bbb-t', desired: 0, running: 0 }, { ...svc, name: 'bbb-t-base-g1-2', cluster: 'bbb-t' }, { ...svc, name: 'bbb-t-meet-g1-2', cluster: 'bbb-t' }];
  assert.equal(judgePlatform([svc, ...tf], [inst], ['i-1'], { mayScaleToZero: ['base-g', 'meet-g'], minHosts: 1 }).status, 'pass');
  assert.match(judgePlatform([svc, ...tf], [inst], ['i-1'], { mayScaleToZero: ['Generation'] }).reason ?? '', /bbb-t-base-g1-1 has a desired count of 0/);
  // V-L2c-2 (b): all slots at 0, or fewer than scaling.minHosts hosts, is a stage that serves no meeting.
  const idle = tf.map((x) => ({ ...x, desired: 0, running: 0 }));
  assert.match(judgePlatform([svc, ...idle], [inst], [], { mayScaleToZero: ['base-g', 'meet-g'], minHosts: 1 }).reason ?? '', /0 of the services named by hosts.mayScaleToZero run, want at least scaling.minHosts 1[\s\S]*0 hosts of hosts.ec2Filter run/);
  assert.equal(judgePlatform([svc, ...idle], [inst], [], { mayScaleToZero: ['base-g', 'meet-g'], minHosts: 0 }).status, 'pass');
  assert.match(judgePlatform([svc, ...tf], [inst], ['i-1'], { mayScaleToZero: ['base-g', 'meet-g'], minHosts: 3 }).reason ?? '', /2 of the services named[\s\S]*1 hosts of hosts.ec2Filter run, want at least scaling.minHosts 3/);
  assert.match(judgePlatform([{ ...svc, rollout: 'IN_PROGRESS' }], [inst], []).reason ?? '', /still deploying \(1 deployments, IN_PROGRESS\)/);
  assert.match(judgePlatform([{ ...svc, deployments: 2 }], [inst], []).reason ?? '', /still deploying \(2 deployments, COMPLETED\)/);
  assert.match(judgePlatform([svc], [{ ...inst, status: 'DRAINING' }], []).reason ?? '', /i-1 is DRAINING/);
  assert.match(judgePlatform([svc], [{ ...inst, agentConnected: false }], []).reason ?? '', /i-1 is ACTIVE, agent not connected/);
  assert.match(judgePlatform([svc], [inst], ['i-1', 'i-2']).reason ?? '', /hosts not registered in a cluster: i-2/);
  assert.match(judgePlatform([svc], [inst], [], { account: '210987654321' }).reason ?? '', /1 services do not name aws.account in their ARN/);
  // V-L2c-3 (1): a part matches only after the cluster's prefix, so a stage whose name holds "meet-g" is no slot.
  const stage = 'bbb-team-meet-green';
  const greenlight = { ...svc, name: `${stage}-gl`, cluster: stage, desired: 0, running: 0 };
  assert.match(judgePlatform([greenlight], [inst], [], { mayScaleToZero: ['meet-g'] }).reason ?? '', /bbb-team-meet-green-gl has a desired count of 0/);
  assert.equal(judgePlatform([greenlight, { ...svc, name: `${stage}-meet-g1-1`, cluster: stage, desired: 0, running: 0 }], [inst], [], { mayScaleToZero: ['meet-g'] }).reason?.includes('meet-g1-1'), false);
  assert.deepEqual([serviceSuffix('Bbb-test1-Media-Generationg1g11meetService6F5F11F7-x', 'bbb-test1'), serviceSuffix('bbb-t-meet-g1-1', 'bbb-t'), serviceSuffix('other-x', 'bbb-t')], ['Media-Generationg1g11meetService6F5F11F7-x', 'meet-g1-1', 'other-x']);
  // V-L2c-3 (3): without hosts.ec2Filter the host part is not checked and says so; minHosts then judges the services.
  const noHosts = judgePlatform([svc, ...tf], [inst], undefined, { mayScaleToZero: ['base-g', 'meet-g'], minHosts: 2 });
  assert.deepEqual([noHosts.status, noHosts.measurements?.['running hosts']], ['pass', 'not checked (no hosts.ec2Filter)']);
  // V-L2c-3 (4): the AWS wiring takes account, mayScaleToZero and the floor scaling.minHosts from the target.
  const t = parseTarget('example', JSON.parse(readFileSync(join(CONFIG_DIR, 'example.json'), 'utf8'))).target;
  assert.deepEqual(rulesOf(t), { account: '123456789012', mayScaleToZero: ['Generation'], minHosts: 1 });
  assert.deepEqual(rulesOf({ ...t, scaling: undefined, hosts: undefined }), { account: '123456789012', mayScaleToZero: undefined, minHosts: undefined });
  assert.equal(judgePlatform([], [], []).status, 'fail');
});

test('NEG-2: the API refuses without and with a wrong checksum, admin endpoints refuse, the secret is in no page', async () => {
  const secret = 'not-a-real-api-secret-0123';
  const scripts = '<script src="/assets/app.js"></script><script src="https://cdn.other.example/x.js"></script>';
  const fake = (o: { api?: string; admin?: number; leak?: boolean; status?: number; apiBody?: string; onlyWrong?: boolean; onlyMissing?: boolean } = {}) => async (url: string | URL | Request) => {
    const u = String(url);
    if (o.status) return new Response('<html>Bad Gateway</html>', { status: o.status });
    const refusal = `<response><returncode>${o.api ?? 'FAILED'}</returncode><messageKey>checksumError</messageKey></response>`;
    // onlyWrong / onlyMissing: apiBody answers only the call with a wrong checksum / only the one without.
    const signed = u.includes('checksum=');
    if (u.includes('/bigbluebutton/api/')) return new Response(o.apiBody && !(o.onlyWrong && !signed) && !(o.onlyMissing && signed) ? o.apiBody : refusal);
    if (u.includes('/api/v1/admin/')) return new Response('{}', { status: o.admin ?? 401 });
    if (u.endsWith('/assets/app.js')) return new Response(o.leak ? `var k="${secret}"` : 'var k=1');
    return new Response(`<html>${scripts}</html>`);
  };
  const neg = (f: ReturnType<typeof fake>, pages: { name: string; html: string }[] = []) => negativeCheck('https://gl.example', 'https://api.example', secret, pages, f);
  const ok = await neg(fake(), [{ name: 'client', html: '<html></html>' }]);
  assert.equal(ok.status, 'pass', ok.reason);
  assert.equal(ok.measurements?.['pages and scripts read'], 3); // Greenlight page, its own script, the client page
  assert.equal(ok.measurements?.['API without checksum'], 'FAILED/checksumError');
  assert.match((await neg(fake({ api: 'SUCCESS' }))).reason ?? '', /SUCCESS\/checksumError without a checksum[\s\S]*with a wrong checksum/);
  assert.match((await neg(fake({ admin: 200 }))).reason ?? '', /admin\/users\/verified.json answered HTTP 200 without a session, want 401/);
  // V-L2c finding 1: a stage that never answers is no refusal (502, 404, an HTML page, admin 404).
  const down = await neg(fake({ status: 502 }));
  assert.match(down.reason ?? '', /answered HTTP 502 without a checksum[\s\S]*HTTP 502 with a wrong checksum[\s\S]*want 401[\s\S]*not read for the secret: Greenlight \/ \(HTTP 502\)[\s\S]*no page answered 200/);
  assert.equal((await neg(fake({ status: 404 }))).status, 'fail');
  assert.match((await neg(fake({ apiBody: '<html>login</html>' }))).reason ?? '', /answered HTTP 200 without a checksum/);
  const notFound = '<response><returncode>FAILED</returncode><messageKey>notFound</messageKey></response>';
  assert.match((await neg(fake({ apiBody: notFound }))).reason ?? '', /FAILED\/notFound without a checksum/);
  assert.match((await neg(fake({ apiBody: notFound, onlyWrong: true }))).reason ?? '', /^the API answered FAILED\/notFound with a wrong checksum/);
  assert.match((await neg(fake({ apiBody: notFound, onlyMissing: true }))).reason ?? '', /^the API answered FAILED\/notFound without a checksum, want FAILED\/checksumError$/);
  assert.equal((await neg(fake({ admin: 404 }))).status, 'fail');
  // V-L2c finding 3: without the API secret the search is not checked, and says so.
  const noSecret = await negativeCheck('https://gl.example', 'https://api.example', undefined, [], fake());
  assert.deepEqual([noSecret.status, noSecret.measurements?.['secret found'], noSecret.measurements?.['API with a wrong checksum']], ['pass', 'not checked (no API secret)', 'not checked (no API secret)']);
  const leak = await neg(fake({ leak: true }), [{ name: 'client', html: `x ${secret}` }]);
  assert.match(leak.reason ?? '', /the API secret is in: Greenlight \/assets\/app.js, client/);
  assert.ok(!JSON.stringify(leak).includes(secret)); // the report names where, never the value
  assert.deepEqual(sameOriginScripts(scripts, 'https://gl.example'), ['https://gl.example/assets/app.js']);
});

test('TURN-1: every selected pair is a relay pair, and audio and video flow', () => {
  // V-L2c: the lookup of the local candidate type is pure (reduceStats), per peer connection.
  const raw = [
    { pc: 0, id: 'L1', type: 'local-candidate', candidateType: 'relay' },
    { pc: 0, id: 'P1', type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'L1', currentRoundTripTime: 0.02 },
    { pc: 1, id: 'L1', type: 'local-candidate', candidateType: 'host' },
    { pc: 1, id: 'P1', type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'L1' },
    { pc: 1, id: 'P2', type: 'candidate-pair', nominated: false, state: 'succeeded', localCandidateId: 'L1' },
    { pc: 1, id: 'I1', type: 'inbound-rtp', kind: 'audio', bytesReceived: 10, totalAudioEnergy: 0.5 },
  ];
  assert.deepEqual(pairTypes(reduceStats(raw)), ['relay', 'host']);
  assert.deepEqual(reduceStats(raw).find((x) => x.t === 'in'), { t: 'in', id: '1:I1', kind: 'audio', bytes: 10, packets: undefined, lost: undefined, jitter: undefined, energy: 0.5, frames: undefined });
  assert.deepEqual(pairTypes([{ t: 'pair', id: '0:p', local: 'relay' }, { t: 'in', id: '0:a', kind: 'audio' }, { t: 'pair', id: '1:p' }]), ['relay', 'unknown']);
  const pass = result('AUD-1', 'a', 'smoke', 'pass');
  const relay = [{ name: 'moderator', pairs: ['relay'] }, { name: 'guest', pairs: ['relay', 'relay'] }];
  assert.equal(judgeTurn(relay, pass, pass).status, 'pass');
  assert.match(judgeTurn([{ name: 'guest', pairs: ['relay', 'host'] }], pass, pass).reason ?? '', /guest uses a pair that is not relay/);
  assert.match(judgeTurn([{ name: 'guest', pairs: [] }], pass, pass).reason ?? '', /guest has no selected candidate pair/);
  assert.match(judgeTurn(relay, result('AUD-1', 'a', 'smoke', 'fail', 'g hears 0 of 1'), pass).reason ?? '', /audio over the relay: g hears 0 of 1/);
  assert.equal(judgeTurn(relay, pass, result('VID-1', 'v', 'smoke', 'error')).status, 'fail');
});
