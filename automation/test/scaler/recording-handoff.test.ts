import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import type { InvokeCommand } from '@aws-sdk/client-lambda';
import type { ListTasksCommand, RunTaskCommand } from '@aws-sdk/client-ecs';
import type { SendMessageCommand } from '@aws-sdk/client-sqs';
import {
  DONE_MAX_AGE_MS, handoffFilesSettings, handoffSettings, MAX_ATTEMPTS, MAX_KEYS, MAX_PER_SCAN, parseJob, RECORDING_HANDOFF_ENV, runHandoff, runHandoffFiles,
  MAX_RECEIVES, QUEUED_MAX_AGE_MS, QUEUED_WARN_AGE_MS, TMP_MAX_AGE_MS, WORKER_CONTAINER,
} from '../../src/recording-handoff.ts';
import { recordKey } from '../../src/bbb.ts';
import type { HandoffDeps } from '../../src/recording-handoff.ts';

/**
 * The recording hand-off off the hosts (landing S1-06c) against fakes: an in-memory ECS (tasks by startedBy), a FIFO
 * queue with its 5-minute deduplication and a dead-letter queue, and the handoffFiles function on a temporary
 * directory that stands in for the access point /handoff. No AWS call.
 */

const id = (n: number) => `${n.toString(16).padStart(40, '0')}-1764000000000`;
const A = id(1);
const B = id(2);
const CLUSTER = 'arn:aws:ecs:eu-central-1:123456789012:cluster/bbb-example';
const ENV = {
  CLUSTER_ARN: CLUSTER,
  TASK_DEFINITION_ARN: 'arn:aws:ecs:eu-central-1:123456789012:task-definition/bbb-example-recording-worker:1',
  SUBNETS: 'subnet-a,subnet-b',
  SECURITY_GROUP: 'sg-worker',
  QUEUE_URL: 'https://sqs/queue.fifo',
  DEAD_LETTER_URL: 'https://sqs/dead.fifo',
  FILES_FUNCTION: 'bbb-example-handoff-files',
  STAGE: 'example',
  METRIC_NAMESPACE: 'BBB/Cluster',
};
const settings = handoffSettings(ENV);

let root: string;
let now: number;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  now = Date.UTC(2026, 10, 25, 6);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const ready = (rid: string) => {
  fs.mkdirSync(path.join(root, 'ready', rid), { recursive: true });
  fs.writeFileSync(path.join(root, 'ready', rid, 'events.xml'), '<recording/>');
};
const filesDeps = () => ({ fs: fsp, now: () => now, log: () => undefined });

/** A world of fakes; `exits` gives the worker's exit code per started task in order (undefined: no exit code). */
function world(options: { exits?: (number | undefined)[]; runFails?: number; filesFails?: boolean } = {}) {
  const tasks: { arn: string; startedBy: string; attempt: number; running: boolean }[] = [];
  const queue: { body: string; dedup: string; group: string; at: number }[] = [];
  const dead: { body: string; dedup: string }[] = [];
  const lines: string[] = [];
  const metrics: unknown[] = [];
  let runFails = options.runFails ?? 0;
  const seen = new Map<string, number>();
  const deps: HandoffDeps = {
    ecs: {
      async send(c: ListTasksCommand | RunTaskCommand) {
        const i = c.input as Record<string, any>;
        if ('desiredStatus' in i) return { taskArns: tasks.filter((t) => t.running && t.startedBy === i.startedBy && i.cluster === CLUSTER).map((t) => t.arn) };
        assert.equal(i.taskDefinition, ENV.TASK_DEFINITION_ARN);
        assert.deepEqual(i.networkConfiguration.awsvpcConfiguration, { subnets: ['subnet-a', 'subnet-b'], securityGroups: ['sg-worker'], assignPublicIp: 'ENABLED' });
        if (runFails-- > 0) return { tasks: [], failures: [{ reason: 'RESOURCE:ENI' }] };
        const env = i.overrides.containerOverrides[0].environment as { name: string; value: string }[];
        assert.equal(i.overrides.containerOverrides[0].name, WORKER_CONTAINER);
        assert.equal(env.find((v) => v.name === 'RECORDING_ID')!.value, i.startedBy);
        const t = { arn: `arn:task/${tasks.length}`, startedBy: i.startedBy, attempt: Number(env.find((v) => v.name === 'ATTEMPT')!.value), running: true };
        tasks.push(t);
        return { tasks: [t], failures: [] };
      },
    } as HandoffDeps['ecs'],
    sqs: {
      async send(c: SendMessageCommand) {
        const i = c.input;
        const target = i.QueueUrl === ENV.QUEUE_URL ? queue : i.QueueUrl === ENV.DEAD_LETTER_URL ? dead : assert.fail(`unknown queue ${i.QueueUrl}`);
        // FIFO deduplication: the same id within 5 minutes is accepted and dropped.
        if (now - (seen.get(`${i.QueueUrl}/${i.MessageDeduplicationId}`) ?? -Infinity) < 300_000) return {};
        seen.set(`${i.QueueUrl}/${i.MessageDeduplicationId}`, now);
        target.push({ body: i.MessageBody!, dedup: i.MessageDeduplicationId!, group: i.MessageGroupId!, at: now } as never);
        return {};
      },
    },
    lambda: {
      async send(c: InvokeCommand) {
        assert.equal(c.input.FunctionName, ENV.FILES_FUNCTION);
        const event = JSON.parse(new TextDecoder().decode(c.input.Payload as Uint8Array));
        if (options.filesFails && event.mode === 'queue') return { FunctionError: 'Unhandled' };
        return { Payload: new TextEncoder().encode(JSON.stringify(await runHandoffFiles(event, { root }, filesDeps()))) };
      },
    },
    cloudwatch: { async send(c: PutMetricDataCommand) { metrics.push(c.input); return {}; } },
    log: (l) => lines.push(l),
  };
  let exits = [...(options.exits ?? [])];
  /** The next running task ends; its state change event goes to the function. */
  const stop = async (cluster = CLUSTER) => {
    const t = tasks.find((x) => x.running)!;
    t.running = false;
    const exitCode = exits.shift();
    return runHandoff({
      source: 'aws.ecs', 'detail-type': 'ECS Task State Change',
      detail: {
        clusterArn: cluster, startedBy: t.startedBy, lastStatus: 'STOPPED', stoppedReason: exitCode === undefined ? 'CannotPullContainerError' : 'Essential container in task exited',
        containers: [{ name: 'redis', exitCode: 137 }, ...(exitCode === undefined ? [] : [{ name: WORKER_CONTAINER, exitCode }])],
        overrides: { containerOverrides: [{ name: WORKER_CONTAINER, environment: [{ name: 'RECORDING_ID', value: t.startedBy }, { name: 'ATTEMPT', value: String(t.attempt) }] }] },
      },
    }, settings, deps);
  };
  /** The queue's next message goes to the function (event source mapping, batch of one); it leaves the queue unless it failed. */
  const deliver = async (keep = false) => {
    const m = queue[0];
    const out = await runHandoff({ Records: [{ messageId: m.dedup, body: m.body, eventSource: 'aws:sqs' }] }, settings, deps) as { batchItemFailures: unknown[] };
    if (!keep && out.batchItemFailures.length === 0) queue.shift();
    return out;
  };
  const scan = () => runHandoff({ source: 'schedule' }, settings, deps);
  return { deps, tasks, queue, dead, lines, metrics, stop, deliver, scan, setExits: (e: (number | undefined)[]) => { exits = e; } };
}

describe('recording hand-off: settings', () => {
  test('every variable is required; HANDOFF_ROOT is /mnt/<name>', () => {
    assert.deepEqual(Object.keys(RECORDING_HANDOFF_ENV).sort(), Object.keys(ENV).sort());
    assert.throws(() => handoffSettings({ ...ENV, QUEUE_URL: '' }), /QUEUE_URL missing/);
    assert.deepEqual(handoffFilesSettings({ HANDOFF_ROOT: '/mnt/handoff' }), { root: '/mnt/handoff' });
    assert.throws(() => handoffFilesSettings({}), /HANDOFF_ROOT missing/);
    assert.throws(() => handoffFilesSettings({ HANDOFF_ROOT: '/tmp/x' }), /must be \/mnt\/<name>/);
  });

  test('a job is a record id and an attempt from 1 to MAX_ATTEMPTS', () => {
    assert.deepEqual(parseJob(JSON.stringify({ id: A, attempt: 2 })), { id: A, attempt: 2 });
    for (const bad of ['{', JSON.stringify({ id: `../${A}`, attempt: 1 }), JSON.stringify({ id: A, attempt: 0 }), JSON.stringify({ id: A, attempt: MAX_ATTEMPTS + 1 }), JSON.stringify({ id: A })]) {
      assert.equal(parseJob(bad), undefined, bad);
    }
  });
});

describe('recording hand-off: one recording end to end', () => {
  test('ready/ -> queue -> one task; exit 0 is done, nothing more queued', async () => {
    ready(A);
    const w = world({ exits: [0] });
    assert.deepEqual(await w.scan(), { sent: 1, moved: 1, gone: 0, kept: 0 });
    assert.ok(fs.existsSync(path.join(root, 'queued', A)) && !fs.existsSync(path.join(root, 'ready', A)));
    assert.deepEqual(w.queue.map((m) => [m.group, m.dedup, JSON.parse(m.body)]), [[A, `${A}-1`, { id: A, attempt: 1 }]]);
    assert.deepEqual(await w.deliver(), { batchItemFailures: [] });
    assert.equal(w.tasks.length, 1);
    assert.deepEqual(await w.stop(), { result: 'done' });
    assert.deepEqual([w.queue.length, w.dead.length], [0, 0]);
    assert.ok(w.lines.every((l) => !l.includes('<recording')), 'no file content in the log');
  });

  test('duplicate message: a second delivery while the task runs starts no second task', async () => {
    ready(A);
    const w = world({ exits: [0] });
    await w.scan();
    await w.deliver(true);
    await w.deliver();
    assert.equal(w.tasks.length, 1);
    assert.ok(w.lines.some((l) => l.endsWith(`${A} attempt 1: running`)));
  });

  test('a scan repeated before the move (files function failed) sends no second message within 5 minutes', async () => {
    ready(A);
    const failing = world({ filesFails: true });
    await assert.rejects(failing.scan(), /hand-off files: Unhandled/);
    assert.equal(failing.queue.length, 1);
    assert.ok(fs.existsSync(path.join(root, 'ready', A)), 'not moved');
    now += 60_000;
    await failing.scan().catch(() => undefined);
    assert.equal(failing.queue.length, 1, 'deduplicated');
  });

  test('task exit 1: attempts 2 and 3 are queued, then the dead-letter queue; queued/<id> stays', async () => {
    ready(A);
    const w = world({ exits: [1, 1, 1] });
    await w.scan();
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await w.deliver();
      assert.equal(w.tasks.at(-1)!.attempt, attempt);
      assert.deepEqual(await w.stop(), { result: attempt < MAX_ATTEMPTS ? 'retry' : 'dead-letter' });
    }
    assert.equal(w.tasks.length, MAX_ATTEMPTS);
    assert.equal(w.queue.length, 0);
    assert.deepEqual(w.dead.map((m) => [m.dedup, JSON.parse(m.body)]), [[`${A}-3`, { id: A, attempt: 3, reason: 'exit 1' }]]);
    assert.ok(fs.existsSync(path.join(root, 'queued', A)));
  });

  test('a task that never ran its worker (no exit code) counts as a failed attempt', async () => {
    ready(A);
    const w = world({ exits: [undefined, 0] });
    await w.scan();
    await w.deliver();
    assert.deepEqual(await w.stop(), { result: 'retry' });
    assert.ok(w.lines.some((l) => l.includes('no exit code (CannotPullContainerError)')));
    await w.deliver();
    assert.deepEqual(await w.stop(), { result: 'done' });
  });

  test('ListTasks race: a redelivery after the task stopped and its retry is queued starts one task per attempt', async () => {
    ready(A);
    const w = world({ exits: [1, 0] });
    await w.scan();
    await w.deliver(true); // the function's answer is lost: the message comes back after its visibility timeout
    await w.stop(); // attempt 1 ends with 1 before that: attempt 2 is queued
    assert.deepEqual(w.queue.map((m) => JSON.parse(m.body).attempt), [1, 2]);
    await w.deliver(); // the repeat of attempt 1: no task runs, so it starts one (the worker's done/<id> covers a finished one)
    await w.deliver(); // attempt 2: a task of the recording runs, nothing started
    assert.deepEqual(w.tasks.map((t) => t.attempt), [1, 1]);
    assert.deepEqual(await w.stop(), { result: 'done' });
  });

  test('RunTask without a task and a malformed message go back to the queue (then its redrive to the dead-letter queue)', async () => {
    ready(A);
    const w = world({ runFails: 1 });
    await w.scan();
    assert.deepEqual(await w.deliver(), { batchItemFailures: [{ itemIdentifier: `${A}-1` }] });
    assert.ok(w.lines.some((l) => l.includes('RunTask started no task: RESOURCE:ENI')));
    assert.deepEqual(await w.deliver(), { batchItemFailures: [] });
    const bad = await runHandoff({ Records: [{ messageId: 'm1', body: '{"id":"x","attempt":1}', eventSource: 'aws:sqs' }] }, settings, w.deps);
    assert.deepEqual(bad, { batchItemFailures: [{ itemIdentifier: 'm1' }] });
  });

  test('a stopped task of another cluster or without a record id is ignored; an unknown event is refused', async () => {
    ready(A);
    const w = world({ exits: [0] });
    await w.scan();
    await w.deliver();
    assert.deepEqual(await w.stop('arn:aws:ecs:eu-central-1:123456789012:cluster/other'), { result: 'ignored' });
    assert.deepEqual(await runHandoff({ source: 'aws.ecs', 'detail-type': 'ECS Task State Change', detail: { clusterArn: CLUSTER, lastStatus: 'STOPPED', startedBy: 'ecs-svc/1' } }, settings, w.deps), { result: 'ignored' });
    await assert.rejects(runHandoff({ source: 'aws.s3' }, settings, w.deps), /nothing done/);
    await assert.rejects(runHandoff(null, settings, w.deps), /nothing done/);
  });

  test('an attempt the override does not name counts as the last one', async () => {
    const w = world();
    const out = await runHandoff({ source: 'aws.ecs', 'detail-type': 'ECS Task State Change', detail: { clusterArn: CLUSTER, lastStatus: 'STOPPED', startedBy: A, containers: [{ name: WORKER_CONTAINER, exitCode: 2 }] } }, settings, w.deps);
    assert.deepEqual(out, { result: 'dead-letter' });
    assert.equal(JSON.parse(w.dead[0].body).reason, 'exit 2');
  });
});

describe('hand-off files', () => {
  test('list: only real directories named by a record id, at most MAX_PER_SCAN', async () => {
    ready(A);
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'ready', id(99)));
    fs.writeFileSync(path.join(root, 'ready', id(98)), 'a file');
    fs.mkdirSync(path.join(root, 'ready', 'not-an-id'));
    assert.deepEqual(await runHandoffFiles({ mode: 'list' }, { root }, filesDeps()), { ids: [A], more: false, skipped: 3, stale: 0, swept: { tmp: 0, done: 0, norecord: 0, queued: 0 } });
    for (let n = 2; n <= MAX_PER_SCAN + 2; n++) ready(id(n));
    const out = await runHandoffFiles({ mode: 'list' }, { root }, filesDeps()) as unknown as { ids: string[]; more: boolean };
    assert.deepEqual([out.ids.length, out.more, out.ids[0]], [MAX_PER_SCAN, true, A]);
  });

  test('list without any directory yet', async () => {
    assert.deepEqual(await runHandoffFiles({ mode: 'list' }, { root: path.join(root, 'none') }, filesDeps()), { ids: [], more: false, skipped: 0, stale: 0, swept: { tmp: 0, done: 0, norecord: 0, queued: 0 } });
  });

  test('list sweeps old half copies in tmp/ and old done/ and norecord/ markers, never what a link points to', async () => {
    fs.mkdirSync(path.join(root, 'tmp', `${A}.1.1`), { recursive: true });
    fs.mkdirSync(path.join(root, 'tmp', `${B}.1.1`), { recursive: true });
    fs.mkdirSync(path.join(root, 'done'), { recursive: true });
    fs.writeFileSync(path.join(root, 'done', A), 'x');
    fs.writeFileSync(path.join(root, 'done', B), 'x');
    fs.mkdirSync(path.join(root, 'keep'));
    fs.writeFileSync(path.join(root, 'keep', 'file'), 'x');
    fs.symlinkSync(path.join(root, 'keep'), path.join(root, 'tmp', 'link'));
    const old = (p: string, ms: number) => fs.lutimesSync(path.join(root, p), (now - ms) / 1000, (now - ms) / 1000);
    old(`tmp/${A}.1.1`, TMP_MAX_AGE_MS + 1000);
    old('tmp/link', TMP_MAX_AGE_MS + 1000);
    old(`tmp/${B}.1.1`, TMP_MAX_AGE_MS - 60_000);
    old(`done/${A}`, DONE_MAX_AGE_MS + 1000);
    old(`done/${B}`, 1000);
    fs.mkdirSync(path.join(root, 'norecord'));
    fs.writeFileSync(path.join(root, 'norecord', A), '');
    fs.writeFileSync(path.join(root, 'norecord', B), '');
    old(`norecord/${A}`, DONE_MAX_AGE_MS + 1000);
    old(`norecord/${B}`, DONE_MAX_AGE_MS - 60_000);
    const out = await runHandoffFiles({ mode: 'list' }, { root }, filesDeps()) as { swept: unknown };
    assert.deepEqual(out.swept, { tmp: 2, done: 1, norecord: 1, queued: 0 });
    assert.deepEqual(fs.readdirSync(path.join(root, 'tmp')), [`${B}.1.1`]);
    assert.deepEqual(fs.readdirSync(path.join(root, 'done')), [B]);
    assert.deepEqual(fs.readdirSync(path.join(root, 'norecord')), [B]);
    assert.ok(fs.existsSync(path.join(root, 'keep', 'file')), 'the link was removed, not its target');
  });

  test('list refuses a link in place of ready/, queued/, done/ or tmp/ and follows none (landing S1-06f)', async () => {
    fs.mkdirSync(path.join(root, 'elsewhere', A), { recursive: true });
    for (const dir of ['ready', 'queued', 'done', 'tmp']) {
      const link = path.join(root, dir);
      fs.symlinkSync(path.join(root, 'elsewhere'), link);
      // Old enough that a sweep that followed the link would remove elsewhere/<id>.
      const old = (now - QUEUED_MAX_AGE_MS - DONE_MAX_AGE_MS) / 1000;
      fs.utimesSync(path.join(root, 'elsewhere', A), old, old);
      await assert.rejects(runHandoffFiles({ mode: 'list' }, { root }, filesDeps()), new RegExp(`${dir} is no directory`));
      fs.unlinkSync(link);
    }
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'ready'));
    await assert.rejects(runHandoffFiles({ mode: 'handed', keys: [recordKey(A)] }, { root }, filesDeps()), /ready is no directory/);
    assert.ok(fs.existsSync(path.join(root, 'elsewhere', A)), 'nothing behind a link was touched');
  });

  test('list skips an entry of ready/ its lstat calls a link, also when it calls it a directory (mutant V20)', async () => {
    ready(A);
    // With node:fs a link is never a directory; a file system layer that answers both must still not be followed.
    const both = { ...fsp, lstat: async (p: string) => {
      const s = await fsp.lstat(p);
      return p.endsWith(A) ? { isDirectory: () => true, isSymbolicLink: () => true, mtimeMs: s.mtimeMs } : s;
    } } as never;
    const out = await runHandoffFiles({ mode: 'list' }, { root }, { fs: both, now: () => now, log: () => undefined }) as unknown as { ids: string[]; skipped: number };
    assert.deepEqual([out.ids, out.skipped], [[], 1]);
  });

  test('queued/ (landing S1-06f): stale after QUEUED_WARN_AGE_MS, removed after QUEUED_MAX_AGE_MS; only real directories named by a record id', async () => {
    const [C, D, E, F] = [id(3), id(4), id(5), id(6)];
    for (const rid of [A, B, C, D]) {
      fs.mkdirSync(path.join(root, 'queued', rid, 'audio'), { recursive: true });
      fs.writeFileSync(path.join(root, 'queued', rid, 'audio', 'a.opus'), 'x');
    }
    fs.mkdirSync(path.join(root, 'keep'));
    fs.writeFileSync(path.join(root, 'keep', 'file'), 'x');
    fs.symlinkSync(path.join(root, 'keep'), path.join(root, 'queued', E));
    fs.mkdirSync(path.join(root, 'queued', 'not-an-id'));
    fs.writeFileSync(path.join(root, 'queued', F), 'a file');
    const old = (p: string, ms: number) => fs.lutimesSync(path.join(root, 'queued', p), (now - ms) / 1000, (now - ms) / 1000);
    old(A, QUEUED_MAX_AGE_MS + 1000); // removed
    old(B, QUEUED_MAX_AGE_MS); // the last moment it stays: stale
    old(C, QUEUED_WARN_AGE_MS + 1000); // stale
    old(D, QUEUED_WARN_AGE_MS); // not yet stale
    for (const p of [E, 'not-an-id', F]) old(p, QUEUED_MAX_AGE_MS + 1000);
    const out = await runHandoffFiles({ mode: 'list' }, { root }, filesDeps()) as unknown as { stale: number; swept: unknown };
    assert.deepEqual([out.stale, out.swept], [2, { tmp: 0, done: 0, norecord: 0, queued: 1 }]);
    assert.deepEqual(fs.readdirSync(path.join(root, 'queued')).sort(), [B, C, D, E, F, 'not-an-id'].sort());
    assert.ok(fs.existsSync(path.join(root, 'keep', 'file')), 'a link in queued/ is not followed');
  });

  test('the scan writes StaleRecordings every minute, also 0, with the stage; the queue redrives after MAX_RECEIVES', async () => {
    assert.equal(MAX_RECEIVES, 5);
    // 2 and 14 days, as the alarm recording-queued-stale says and as long as the queues keep a message (QUEUE_RETENTION).
    assert.deepEqual([QUEUED_WARN_AGE_MS, QUEUED_MAX_AGE_MS], [2 * 86_400_000, 14 * 86_400_000]);
    fs.mkdirSync(path.join(root, 'queued', B), { recursive: true });
    fs.utimesSync(path.join(root, 'queued', B), (now - QUEUED_WARN_AGE_MS - 1000) / 1000, (now - QUEUED_WARN_AGE_MS - 1000) / 1000);
    const w = world();
    await w.scan();
    fs.rmSync(path.join(root, 'queued', B), { recursive: true });
    await w.scan();
    const metric = (n: number) => ({ Namespace: 'BBB/Cluster', MetricData: [{ MetricName: 'StaleRecordings', Value: n, Unit: 'Count', Dimensions: [{ Name: 'Stage', Value: 'example' }] }] });
    assert.deepEqual(w.metrics, [metric(1), metric(0)]);
    assert.ok(w.lines.some((l) => l.includes('1 stale, 0 removed from queued/')));
  });

  // Landing S1-06h (S1-06g-verify, bad news 1, mutant V14): the alarm recording-scan-missing sees a failed scan only
  // because such a scan writes no StaleRecordings. A scan that took a failed step as empty would write 0 and hide it.
  test('a scan that fails in list, send or queue writes no StaleRecordings; the next good scan writes it again (landing S1-06h)', async () => {
    const fail = { list: world(), send: world(), queue: world({ filesFails: true }) };
    (fail.send.deps as { sqs: HandoffDeps['sqs'] }).sqs = { send: async () => { throw new Error('ThrottlingException'); } };
    // list: a link in place of queued/ (the files function refuses it, S1-06f-verify bad news 2).
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'queued'));
    for (let i = 0; i < 3; i++) await assert.rejects(fail.list.scan(), /queued is no directory/);
    fs.unlinkSync(path.join(root, 'queued'));
    ready(A);
    await assert.rejects(fail.send.scan(), /ThrottlingException/);
    await assert.rejects(fail.queue.scan(), /hand-off files: Unhandled/);
    assert.deepEqual([fail.list.metrics, fail.send.metrics, fail.queue.metrics], [[], [], []]);
    const good = world();
    await good.scan();
    assert.equal(good.metrics.length, 1);
  });

  test('queue: moves, counts what is gone, keeps a queued copy; refuses anything but record ids', async () => {
    ready(A);
    ready(B);
    fs.mkdirSync(path.join(root, 'queued', B), { recursive: true });
    assert.deepEqual(await runHandoffFiles({ mode: 'queue', ids: [A, B, id(3)] }, { root }, filesDeps()), { moved: 1, gone: 1, kept: 1 });
    assert.ok(fs.existsSync(path.join(root, 'ready', B)), 'the second copy stays for a person');
    for (const ids of [[`../${A}`], 'x', Array.from({ length: MAX_PER_SCAN + 1 }, (_, n) => id(n))]) {
      await assert.rejects(runHandoffFiles({ mode: 'queue', ids }, { root }, filesDeps()), /nothing done/);
    }
    await assert.rejects(runHandoffFiles({ mode: 'delete' }, { root }, filesDeps()), /mode must be list, queue or handed/);
  });

  test('handed (the scaler, landing S1-06d): a record key counts in ready/ as a real directory, in queued/ and in done/; nothing else', async () => {
    const [C, D, E, F] = [id(3), id(4), id(5), id(6)];
    ready(A);
    fs.mkdirSync(path.join(root, 'queued', B), { recursive: true });
    fs.mkdirSync(path.join(root, 'done'), { recursive: true });
    fs.writeFileSync(path.join(root, 'done', C), 'x');
    fs.mkdirSync(path.join(root, 'tmp', D), { recursive: true });
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'ready', E));
    fs.writeFileSync(path.join(root, 'ready', F), 'a file');
    const keys = [A, B, C, D, E, F].map(recordKey);
    assert.deepEqual(await runHandoffFiles({ mode: 'handed', keys }, { root }, filesDeps()), { handed: [A, B, C].map(recordKey).sort() });
    assert.deepEqual(await runHandoffFiles({ mode: 'handed', keys: [] }, { root }, filesDeps()), { handed: [] });
    assert.deepEqual(await runHandoffFiles({ mode: 'handed', keys: [recordKey(A)] }, { root: path.join(root, 'none') }, filesDeps()), { handed: [] });
    for (const bad of [[A], ['AAAAAAAA'], 'x', Array.from({ length: MAX_KEYS + 1 }, () => recordKey(A))]) {
      await assert.rejects(runHandoffFiles({ mode: 'handed', keys: bad }, { root }, filesDeps()), /nothing done/);
    }
    // Exactly MAX_KEYS (1000) is one question still (mutant V16 of S1-06d-verify).
    assert.equal(MAX_KEYS, 1000);
    const many = Array.from({ length: MAX_KEYS }, (_, n) => n.toString(16).padStart(8, '0'));
    assert.deepEqual(await runHandoffFiles({ mode: 'handed', keys: [...many.slice(1), recordKey(A)] }, { root }, filesDeps()), { handed: [recordKey(A)] });
  });

  test('handed (landing S1-06e): a meeting archived without recording marks counts by its marker norecord/<id>, a regular file; a link, a directory or another name does not', async () => {
    const [C, D, E] = [id(3), id(4), id(5)];
    fs.mkdirSync(path.join(root, 'norecord'));
    fs.writeFileSync(path.join(root, 'norecord', A), '');
    fs.writeFileSync(path.join(root, 'elsewhere'), '');
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'norecord', B));
    fs.mkdirSync(path.join(root, 'norecord', C));
    fs.writeFileSync(path.join(root, 'norecord', `${D}.norecord`), '');
    const keys = [A, B, C, D, E].map(recordKey);
    assert.deepEqual(await runHandoffFiles({ mode: 'handed', keys }, { root }, filesDeps()), { handed: [recordKey(A)] });
  });

  test('an error other than a missing entry stops the call', async () => {
    const broken = { ...fsp, rename: async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } } as never;
    ready(A);
    await assert.rejects(runHandoffFiles({ mode: 'queue', ids: [A] }, { root }, { fs: broken, now: () => now, log: () => undefined }), /EIO/);
    const brokenLstat = { ...fsp, lstat: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } } as never;
    await assert.rejects(runHandoffFiles({ mode: 'queue', ids: [A] }, { root }, { fs: brokenLstat, now: () => now, log: () => undefined }), /EACCES/);
    const brokenDir = { ...fsp, readdir: async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } } as never;
    await assert.rejects(runHandoffFiles({ mode: 'list' }, { root }, { fs: brokenDir, now: () => now, log: () => undefined }), /EIO/);
  });
});
