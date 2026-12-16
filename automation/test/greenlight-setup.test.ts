import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DescribeTasksCommand, RunTaskCommand, StopTaskCommand } from '@aws-sdk/client-ecs';
import { DEFAULT_TIMEOUT_SECONDS, greenlightSetup, POLL_MS, RUNTASK_WAIT_MS, STARTED_BY } from '../src/greenlight-setup.ts';
import type { SetupDeps } from '../src/greenlight-setup.ts';
import type { Request } from '../src/lifecycle.ts';

const TASK = 'arn:aws:ecs:eu-central-1:123456789012:task/bbb-example/0123456789abcdef';
const properties = {
  Cluster: 'arn:aws:ecs:eu-central-1:123456789012:cluster/bbb-example',
  TaskDefinition: 'arn:aws:ecs:eu-central-1:123456789012:task-definition/bbb-example-greenlight-setup:3',
  ContainerName: 'greenlight-setup',
  Subnets: ['subnet-a', 'subnet-b'],
  SecurityGroups: ['sg-tasks'],
  AssignPublicIp: 'ENABLED',
  AdminEmail: 'admin@example.com',
};
const request = (overrides: Partial<Request> = {}): Request => ({ action: 'create', properties, deadline: Number.MAX_SAFE_INTEGER, ...overrides });

/** A fake ECS client: RunTask answers `run`, each DescribeTasks the next of `states` (the last one repeats). */
function fakeEcs(states: Record<string, unknown>[], run: Record<string, unknown> | Error = { tasks: [{ taskArn: TASK }], failures: [] }) {
  const calls: { name: string; input: any }[] = [];
  let clock = 0;
  let described = 0;
  const lines: string[] = [];
  const deps: SetupDeps = {
    ecs: {
      send: (async (command: any) => {
        calls.push({ name: command.constructor.name, input: command.input });
        if (command instanceof RunTaskCommand) { if (run instanceof Error) throw run; return run; }
        if (command instanceof DescribeTasksCommand) return { tasks: [{ taskArn: TASK, ...states[Math.min(described++, states.length - 1)] }], failures: [] };
        if (command instanceof StopTaskCommand) return {};
        throw new Error(`unexpected ${command.constructor.name}`);
      }) as any,
    },
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    log: (line) => lines.push(line),
  };
  return { deps, calls, lines, elapsed: () => clock };
}

const stopped = (exitCode?: number, extra: Record<string, unknown> = {}) =>
  ({ lastStatus: 'STOPPED', stopCode: 'EssentialContainerExited', containers: [{ name: 'greenlight-setup', ...(exitCode === undefined ? {} : { exitCode }) }], ...extra });

test('runs the task once on Fargate with no overrides, waits for STOPPED and succeeds on exit code 0', async () => {
  const ecs = fakeEcs([{ lastStatus: 'PROVISIONING' }, { lastStatus: 'RUNNING' }, { lastStatus: 'RUNNING' }, stopped(0)]);
  assert.deepEqual(await greenlightSetup(request(), ecs.deps), { physicalId: STARTED_BY });
  const [run, ...rest] = ecs.calls;
  assert.equal(run.name, 'RunTaskCommand');
  assert.deepEqual(run.input, {
    cluster: properties.Cluster,
    taskDefinition: properties.TaskDefinition,
    count: 1,
    capacityProviderStrategy: [{ capacityProvider: 'FARGATE', weight: 1 }],
    platformVersion: '1.4.0',
    networkConfiguration: { awsvpcConfiguration: { subnets: ['subnet-a', 'subnet-b'], securityGroups: ['sg-tasks'], assignPublicIp: 'ENABLED' } },
    startedBy: STARTED_BY,
    propagateTags: 'TASK_DEFINITION',
    enableECSManagedTags: true,
  });
  // No command or environment override: what runs is the task definition, and no value travels through RunTask.
  assert.equal('overrides' in run.input, false);
  assert.deepEqual(rest.map((c) => c.name), Array(4).fill('DescribeTasksCommand'));
  assert.equal(ecs.elapsed(), 3 * POLL_MS);
  assert.deepEqual(ecs.lines, [`started ${TASK}`, `${TASK}: PROVISIONING`, `${TASK}: RUNNING`, `${TASK}: STOPPED`, `${TASK}: greenlight-setup exit code 0`]);
});

test('update keeps the physical id; delete does nothing at all', async () => {
  const ecs = fakeEcs([stopped(0)]);
  assert.deepEqual(await greenlightSetup(request({ action: 'update', physicalId: 'kept' }), ecs.deps), { physicalId: 'kept' });
  const none = fakeEcs([]);
  assert.deepEqual(await greenlightSetup(request({ action: 'delete', physicalId: 'kept' }), none.deps), { physicalId: 'kept' });
  assert.deepEqual(none.calls, []);
});

test('a non-zero exit code fails loudly with the code and the stop reason', async () => {
  const ecs = fakeEcs([stopped(1, { stoppedReason: 'Essential container in task exited' })]);
  await assert.rejects(greenlightSetup(request(), ecs.deps), /greenlight-setup exit code 1 \(EssentialContainerExited, Essential container in task exited\)/);
});

test('a container that never ran (image pull failed) fails too', async () => {
  const ecs = fakeEcs([stopped(undefined, { stopCode: 'TaskFailedToStart', stoppedReason: 'CannotPullContainerError' })]);
  await assert.rejects(greenlightSetup(request(), ecs.deps), /no exit code \(it never ran\).*CannotPullContainerError/);
  const other = fakeEcs([{ lastStatus: 'STOPPED', containers: [{ name: 'sidecar', exitCode: 0 }] }]);
  await assert.rejects(greenlightSetup(request(), other.deps), /greenlight-setup no exit code/);
});

test('RunTask throwing or reporting failures fails before any wait', async () => {
  const thrown = fakeEcs([], new Error('AccessDeniedException: not allowed'));
  await assert.rejects(greenlightSetup(request(), thrown.deps), /AccessDeniedException/);
  const failed = fakeEcs([], { tasks: [], failures: [{ arn: properties.TaskDefinition, reason: 'RESOURCE:ENI' }] });
  await assert.rejects(greenlightSetup(request(), failed.deps), /RunTask started no setup task: .*RESOURCE:ENI/);
  assert.deepEqual(failed.calls.map((c) => c.name), ['RunTaskCommand']);
  const empty = fakeEcs([], {});
  await assert.rejects(greenlightSetup(request(), empty.deps), /no task in the answer/);
  const partly = fakeEcs([stopped(0)], { tasks: [{ taskArn: TASK }], failures: [{ arn: 'arn:other', reason: 'MISSING' }] });
  await assert.rejects(greenlightSetup(request(), partly.deps), /RunTask started no setup task: arn:other MISSING/);
});

test('timeout: the task is stopped and the run fails; the Lambda deadline counts as well', async () => {
  const ecs = fakeEcs([{ lastStatus: 'RUNNING' }]);
  await assert.rejects(greenlightSetup(request({ properties: { ...properties, TimeoutSeconds: '60' } }), ecs.deps), /did not stop in time \(limit 60 s/);
  const stop = ecs.calls.find((c) => c.name === 'StopTaskCommand');
  assert.deepEqual(stop?.input, { cluster: properties.Cluster, task: TASK, reason: `${STARTED_BY}: no result within 60 s` });
  assert.ok(ecs.elapsed() <= 60_000);
  const early = fakeEcs([{ lastStatus: 'RUNNING' }]);
  await assert.rejects(greenlightSetup(request({ deadline: 25_000 }), early.deps), /did not stop in time/);
  assert.ok(early.elapsed() <= 25_000);
  const long = fakeEcs([{ lastStatus: 'RUNNING' }]);
  await assert.rejects(greenlightSetup(request(), long.deps), /limit 780 s/);
  assert.equal(DEFAULT_TIMEOUT_SECONDS, 780);
});

test('missing or wrong properties fail before RunTask', async () => {
  for (const [change, message] of [
    [{ Cluster: '' }, /Cluster must be a non-empty string/],
    [{ Subnets: [] }, /Subnets must be a non-empty list/],
    [{ AssignPublicIp: 'YES' }, /AssignPublicIp must be ENABLED or DISABLED/],
    [{ TimeoutSeconds: 'soon' }, /TimeoutSeconds must be a positive whole number/],
  ] as const) {
    const ecs = fakeEcs([]);
    await assert.rejects(greenlightSetup(request({ properties: { ...properties, ...change } }), ecs.deps), message);
    assert.deepEqual(ecs.calls, []);
  }
});

test('IAM refuses RunTask (or its iam:PassRole) until it has applied the role\'s policy: the helper waits, then runs the task', async () => {
  const ecs = fakeEcs([{ lastStatus: 'STOPPED', containers: [{ name: 'greenlight-setup', exitCode: 0 }] }]);
  const send = ecs.deps.ecs.send;
  let refused = 0;
  (ecs.deps.ecs as any).send = async (c: any) => {
    if (c instanceof RunTaskCommand && refused++ < 2) throw Object.assign(new Error('User: r is not authorized to perform: iam:PassRole on resource: x'), { name: 'AccessDeniedException' });
    return (send as any)(c);
  };
  assert.deepEqual(await greenlightSetup(request(), ecs.deps), { physicalId: STARTED_BY });
  assert.equal(ecs.calls.filter((c) => c.name === 'RunTaskCommand').length, 1);
  assert.equal(ecs.elapsed(), 3000);
  assert.equal(ecs.lines.filter((l) => l.startsWith('RunTask refused')).length, 2);
});

test('RunTask refused for good: it fails after RUNTASK_WAIT_MS (600 s, so the task keeps its time), at once when the deadline has passed; no task started', async () => {
  const denied = Object.assign(new Error('User: r is not authorized to perform: iam:PassRole on resource: x'), { name: 'AccessDeniedException' });
  const ecs = fakeEcs([], denied);
  await assert.rejects(greenlightSetup(request(), ecs.deps), /^Error: RunTask still refused after 24 attempt\(s\) over 571 s/);
  assert.deepEqual(new Set(ecs.calls.map((c) => c.name)), new Set(['RunTaskCommand']));
  assert.equal(RUNTASK_WAIT_MS, 600_000);
  const late = fakeEcs([], denied);
  await assert.rejects(greenlightSetup(request({ deadline: 0 }), late.deps), /^Error: RunTask still refused after 1 attempt\(s\) over 0 s/);
  assert.deepEqual([late.calls.length, late.elapsed()], [1, 0]);
});
