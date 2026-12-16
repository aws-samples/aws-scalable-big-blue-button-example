import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeleteLifecycleHookCommand, DescribeAutoScalingGroupsCommand } from '@aws-sdk/client-auto-scaling';
import type { AutoScalingGroup } from '@aws-sdk/client-auto-scaling';
import { DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { GENERATION_GUARD_PROPERTIES, generationGuard, PHYSICAL_ID, SLOT_TAG, TEARDOWN_UNTIL } from '../src/generation-guard.ts';
import type { GenerationGuardDeps } from '../src/generation-guard.ts';
import { lambdaHandler, NOT_CREATED } from '../src/lifecycle.ts';
import type { Action, Request } from '../src/lifecycle.ts';

// generation-guard: a deploy must not delete
// a slot whose host may hold a meeting. Fake Auto Scaling and CloudFormation clients; no AWS call.

const STACK = 'arn:aws:cloudformation:eu-central-1:123456789012:stack/Bbb-example-Media/00000000-0000-0000-0000-000000000000';
const props = (slots: string[] = ['g1-1', 'g1-2', 'g1-3'], stage = 'example') => ({ Project: 'scalable-bigbluebutton', Stage: stage, Slots: slots });
const request = (action: Action, p: Record<string, unknown> = props(), old?: Record<string, unknown>, extra: Partial<Request> = {}): Request =>
  ({ action, properties: p, oldProperties: old, physicalId: action === 'create' ? undefined : PHYSICAL_ID, stackId: STACK, deadline: Date.now() + 60_000, ...extra });

const group = (slot: string, desired: number, states: string[] = [], tags: Record<string, string> = {}): AutoScalingGroup => ({
  AutoScalingGroupName: `Bbb-example-Media-${slot}-ABC`,
  DesiredCapacity: desired,
  MinSize: 0,
  MaxSize: 1,
  Instances: states.map((LifecycleState, i) => ({ InstanceId: `i-${slot}-${i}`, LifecycleState }) as never),
  Tags: Object.entries({ project: 'scalable-bigbluebutton', stage: 'example', [SLOT_TAG]: slot, 'bbb:generation': slot.split('-')[0], ...tags })
    .map(([Key, Value]) => ({ Key, Value })),
} as unknown as AutoScalingGroup);

/** IAM's refusal of `action`, as the SDK names it. */
const iamDenied = (action: string) => Object.assign(new Error(`User: arn:aws:sts::123456789012:assumed-role/r/bbb-example-generation-guard is not authorized to perform: ${action} because no identity-based policy allows the ${action} action`), { name: 'AccessDeniedException' });

/**
 * Fake clients: the groups in pages, the stack status, groups whose hook delete fails, and how many times IAM refuses
 * each call before it answers (`refuse`, by call name); every answered command is recorded. A fake clock.
 */
function fakes(pages: AutoScalingGroup[][] = [[]], status = 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS', hookFails: string[] = [], refuse: Record<string, number> = {}) {
  const calls: { name: string; input: any }[] = [];
  const logs: string[] = [];
  const clock = { now: 0, slept: [] as number[] };
  const gate = (name: string, action: string) => { if ((refuse[name] ?? 0) > 0) { refuse[name]--; throw iamDenied(action); } };
  const deps: GenerationGuardDeps = {
    autoscaling: {
      async send(command: DescribeAutoScalingGroupsCommand | DeleteLifecycleHookCommand): Promise<any> {
        gate(command instanceof DeleteLifecycleHookCommand ? 'DeleteLifecycleHook' : 'DescribeAutoScalingGroups', command instanceof DeleteLifecycleHookCommand ? 'autoscaling:DeleteLifecycleHook' : 'autoscaling:DescribeAutoScalingGroups');
        if (command instanceof DeleteLifecycleHookCommand) {
          calls.push({ name: 'DeleteLifecycleHook', input: command.input });
          if (hookFails.includes(command.input.AutoScalingGroupName!)) throw Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
          return {};
        }
        assert.ok(command instanceof DescribeAutoScalingGroupsCommand);
        calls.push({ name: 'DescribeAutoScalingGroups', input: command.input });
        const index = command.input.NextToken ? Number(command.input.NextToken.slice(5)) : 0;
        return { AutoScalingGroups: pages[index], NextToken: index + 1 < pages.length ? `page-${index + 1}` : undefined };
      },
    },
    cloudformation: {
      async send(command) {
        gate('DescribeStacks', 'cloudformation:DescribeStacks');
        assert.ok(command instanceof DescribeStacksCommand);
        calls.push({ name: 'DescribeStacks', input: command.input });
        return { Stacks: [{ StackStatus: status }] };
      },
    },
    log: (line) => logs.push(line),
    sleep: async (ms) => { clock.slept.push(ms); clock.now += ms; },
    now: () => clock.now,
  };
  return { deps, calls, logs, clock };
}

const FILTERS = [
  { Name: 'tag-key', Values: [SLOT_TAG] },
  { Name: 'tag:project', Values: ['scalable-bigbluebutton'] },
  { Name: 'tag:stage', Values: ['example'] },
];

test('the contract names the four properties', () => {
  assert.deepEqual(Object.keys(GENERATION_GUARD_PROPERTIES), ['Project', 'Stage', 'Slots', 'HookName']);
});

test('create checks the properties and calls nothing', async () => {
  const { deps, calls } = fakes([[group('g1-1', 1, ['InService'])]]);
  assert.deepEqual(await generationGuard(request('create'), deps), { physicalId: PHYSICAL_ID });
  await assert.rejects(generationGuard(request('create', props(['g1-1', 'g1-1'])), deps), /names a slot twice/);
  await assert.rejects(generationGuard(request('create', props(['g1'])), deps), /"g1" is not a slot name gN-k/);
  await assert.rejects(generationGuard(request('create', props(['g0-1'])), deps), /"g0-1" is not a slot name/);
  await assert.rejects(generationGuard(request('create', props([])), deps), /Slots must be a non-empty list/);
  await assert.rejects(generationGuard(request('create', { ...props(), Stage: '' }), deps), /Stage must be a non-empty string/);
  await assert.rejects(generationGuard(request('create', { ...props(), Project: undefined }), deps), /Project must be a non-empty string/);
  assert.deepEqual(calls, []);
});

test('an update that keeps every slot calls nothing, even while they run', async () => {
  const { deps, calls } = fakes([[group('g1-1', 1, ['InService'])]]);
  assert.deepEqual(await generationGuard(request('update', props(), props()), deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(await generationGuard(request('update', props(['g1-1', 'g1-2', 'g1-3', 'g1-4']), props()), deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(await generationGuard(request('update', props()), deps), { physicalId: PHYSICAL_ID });
  await assert.rejects(generationGuard(request('update', props(['bad']), props()), deps), /not a slot name/);
  assert.deepEqual(calls, []);
});

test('an update that removes a running generation fails, so CloudFormation rolls back before its cleanup', async () => {
  const { deps, calls } = fakes([[group('g1-1', 1, ['InService']), group('g1-2', 0, ['Terminating:Wait']), group('g1-3', 0), group('g2-1', 1, ['Pending'])]]);
  await assert.rejects(generationGuard(request('update', props(['g2-1', 'g2-2']), props()), deps), (e: Error) => {
    assert.equal(e.message, 'generation-guard refuses to remove slots that still run: generation g1: 2 slots running '
      + '(g1-1 desired 1, 1 instance; g1-2 desired 0, 1 instance). Its hosts may hold meetings. '
      + 'A generation of bbb.retiring: wait for the alarm bbb-example-scaler-generation-empty, then remove the generation from bbb.retiring. '
      + 'Other slots: set them to 0, let their meetings end, then change the configuration (cdk/README.md, Generation guard).');
    return true;
  });
  // One read with the old tags; no stack status needed: an update is never a teardown.
  assert.deepEqual(calls, [{ name: 'DescribeAutoScalingGroups', input: { Filters: FILTERS, NextToken: undefined } }]);
});

test('an update that removes one running slot of a generation fails as well', async () => {
  const { deps } = fakes([[group('g1-1', 0), group('g1-2', 0), group('g1-3', 1, ['InService'])]]);
  await assert.rejects(generationGuard(request('update', props(['g1-1', 'g1-2']), props()), deps), /generation g1: 1 slot running \(g1-3 desired 1, 1 instance\)/);
});

test('an update that removes slots at 0 goes through; Terminated instances do not count', async () => {
  const { deps, calls, logs } = fakes([[group('g1-1', 0), group('g1-2', 0, ['Terminated']), group('g2-1', 1, ['InService'])]]);
  assert.deepEqual(await generationGuard(request('update', props(['g2-1']), props()), deps), { physicalId: PHYSICAL_ID });
  assert.equal(calls.length, 1);
  assert.deepEqual(logs, ['update: 3 slot(s) leave the stack, none runs: g1-1, g1-2, g1-3']);
});

test('the slots that leave are looked up with the old tags', async () => {
  const { deps, calls } = fakes([[group('g1-1', 1, ['InService'])]]);
  await assert.rejects(generationGuard(request('update', props(['g2-1'], 'renamed'), props()), deps), /g1-1 desired 1/);
  assert.deepEqual(calls[0].input.Filters, FILTERS);
});

test('only groups whose tags match decide: another stage, project or slot is ignored', async () => {
  const { deps, calls, logs } = fakes([[
    group('g1-1', 1, ['InService'], { stage: 'prod' }),
    group('g1-2', 1, ['InService'], { project: 'other' }),
    group('g9-1', 1, ['InService']),
    { ...group('g1-3', 1, ['InService']), Tags: [{ Key: 'project', Value: 'scalable-bigbluebutton' }, { Key: 'stage', Value: 'example' }] },
    group('g1-3', 0, ['Terminated']),
    {} as AutoScalingGroup,
    // What the API leaves out (no desired capacity, no instances) is 0.
    { Tags: group('g1-2', 0).Tags } as AutoScalingGroup,
  ], undefined as never]);
  assert.deepEqual(await generationGuard(request('delete'), deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(calls.map((c) => c.input), [{ Filters: FILTERS, NextToken: undefined }, { Filters: FILTERS, NextToken: 'page-1' }]);
  assert.deepEqual(logs, ['delete: none of 3 slot(s) runs']);
});

test('large fleets: every page is read, and a running slot on the last page counts', async () => {
  const pages = [
    Array.from({ length: 100 }, (_, i) => group(`g1-${i + 1}`, 0)),
    Array.from({ length: 100 }, (_, i) => group(`g1-${i + 101}`, 0)),
    [group('g1-201', 1, ['Pending:Wait'])],
  ];
  const all = Array.from({ length: 201 }, (_, i) => `g1-${i + 1}`);
  const { deps, calls } = fakes(pages);
  await assert.rejects(generationGuard(request('delete', props(all)), deps), /generation g1: 1 slot running \(g1-201 desired 1, 1 instance\)/);
  assert.deepEqual(calls.filter((c) => c.name === 'DescribeAutoScalingGroups').map((c) => c.input.NextToken), [undefined, 'page-1', 'page-2']);
});

test('delete with every slot at 0 goes through without reading the stack', async () => {
  const { deps, calls } = fakes([[group('g1-1', 0), group('g1-2', 0, ['Terminated', 'Terminated'])]]);
  assert.deepEqual(await generationGuard(request('delete'), deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(calls.map((c) => c.name), ['DescribeAutoScalingGroups']);
});

test('delete with a running instance fails outside a stack teardown: cleanup, rollback, unknown status', async () => {
  for (const status of ['UPDATE_COMPLETE_CLEANUP_IN_PROGRESS', 'UPDATE_ROLLBACK_IN_PROGRESS', 'ROLLBACK_IN_PROGRESS']) {
    const { deps, calls } = fakes([[group('g1-1', 0, ['InService']), group('g1-2', 0)]], status);
    await assert.rejects(generationGuard(request('delete'), deps), (e: Error) => {
      assert.equal(e.message, 'generation-guard refuses to delete slots that still run: generation g1: 1 slot running (g1-1 desired 0, 1 instance). '
        + 'Its hosts may hold meetings. A generation of bbb.retiring: wait for the alarm bbb-example-scaler-generation-empty, then remove the generation from bbb.retiring. '
        + 'Other slots: set them to 0, let their meetings end, then change the configuration (cdk/README.md, Generation guard). '
        + `Stack status ${status}.`);
      return true;
    });
    assert.deepEqual(calls[1], { name: 'DescribeStacks', input: { StackName: STACK } });
  }
  const empty = fakes([[group('g1-1', 1)]]);
  empty.deps.cloudformation.send = async () => ({ Stacks: [] });
  await assert.rejects(generationGuard(request('delete'), empty.deps), /g1-1 desired 1, 0 instances\)\..*Stack status unknown\./);
});

test('delete of the whole stack (DELETE_IN_PROGRESS) is the owner\'s teardown and goes through although slots run', async () => {
  const { deps, calls, logs } = fakes([[group('g1-1', 1, ['InService']), group('g1-2', 1, ['InService'])]], 'DELETE_IN_PROGRESS');
  assert.deepEqual(await generationGuard(request('delete'), deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(calls.map((c) => c.name), ['DescribeAutoScalingGroups', 'DescribeStacks']);
  assert.deepEqual(calls[1].input, { StackName: STACK });
  assert.deepEqual(logs, ['delete: the stack is being deleted (DELETE_IN_PROGRESS); let through although 2 slot(s) run: g1-1, g1-2']);
});

test('a direct call (Terraform) without a stack is never a teardown', async () => {
  const { deps, calls } = fakes([[group('g1-1', 1, ['InService'])]], 'DELETE_IN_PROGRESS');
  await assert.rejects(generationGuard(request('delete', props(), undefined, { stackId: undefined }), deps), /g1-1 desired 1, 1 instance\)\..* No stack to read: a direct call is a teardown only with TeardownUntil; terraform\/README\.md, Teardown\.$/);
  assert.deepEqual(calls.map((c) => c.name), ['DescribeAutoScalingGroups']);
});

test('the delete of a create that failed calls nothing, whatever its properties', async () => {
  const { deps, calls } = fakes([[group('g1-1', 1, ['InService'])]]);
  assert.deepEqual(await generationGuard(request('delete', { Slots: ['bad'] }, undefined, { physicalId: NOT_CREATED }), deps), { physicalId: NOT_CREATED });
  assert.deepEqual(calls, []);
});

test('through the Lambda handler: CloudFormation gets FAILED with the reason, and the request carries the event\'s StackId', async () => {
  const { deps, calls } = fakes([[group('g1-2', 1, ['InService'])]], 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS');
  const puts: any[] = [];
  const handler = lambdaHandler('generation-guard', (r) => generationGuard(r, deps), async (_url, body) => { puts.push(JSON.parse(body)); }, () => undefined);
  await handler({
    RequestType: 'Delete', ResponseURL: 'https://example.com/answer', StackId: STACK, RequestId: 'r', LogicalResourceId: 'Guard', PhysicalResourceId: PHYSICAL_ID,
    ResourceProperties: { ServiceToken: 'arn:aws:lambda:eu-central-1:123456789012:function:guard', ...props() },
  }, { getRemainingTimeInMillis: () => 900_000 });
  assert.deepEqual(calls[1].input, { StackName: STACK });
  assert.equal(puts[0].Status, 'FAILED');
  assert.match(puts[0].Reason, /^Error: generation-guard refuses to delete slots that still run: generation g1: 1 slot running \(g1-2 desired 1, 1 instance\)/);
  assert.equal(puts[0].PhysicalResourceId, PHYSICAL_ID);
});

// The Scaler stack, which completes the termination hook, is deleted before the Media
// stack, so every host and warm pool instance waited the hook's 3,600 s. In a teardown of the whole stack the guard
// deletes the hook from every listed group first; Auto Scaling completes a waiting action with CONTINUE.
const HOOK = { HookName: 'bbb-drain' };
const hookCalls = (calls: { name: string; input: any }[]) => calls.filter((c) => c.name === 'DeleteLifecycleHook').map((c) => c.input);
const dropped = (...slots: string[]) => slots.map((slot) => ({ AutoScalingGroupName: `Bbb-example-Media-${slot}-ABC`, LifecycleHookName: 'bbb-drain' }));

test('teardown: the termination hook goes from every listed group, running or at 0, and the delete goes through', async () => {
  const { deps, calls, logs } = fakes([[group('g1-1', 1, ['InService']), group('g1-2', 0), group('g1-3', 0, ['Terminating:Wait']), group('g9-1', 1, ['InService'])]], 'DELETE_IN_PROGRESS');
  assert.deepEqual(await generationGuard(request('delete', { ...props(), ...HOOK }), deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(calls.map((c) => c.name), ['DescribeAutoScalingGroups', 'DescribeStacks', 'DeleteLifecycleHook', 'DeleteLifecycleHook', 'DeleteLifecycleHook']);
  // g9-1 is no slot of this stack: never touched.
  assert.deepEqual(hookCalls(calls), dropped('g1-1', 'g1-2', 'g1-3'));
  assert.deepEqual(logs, [
    'delete: the stack is being deleted (DELETE_IN_PROGRESS); let through although 2 slot(s) run: g1-1, g1-3',
    'delete: hook bbb-drain deleted from 3 of 3 slot group(s)',
  ]);
});

test('teardown with every slot at 0 still reads the stack and drops the hook: a warm pool instance leaves through it', async () => {
  const { deps, calls, logs } = fakes([[group('g1-1', 0), group('g1-2', 0, ['Terminated'])]], 'DELETE_IN_PROGRESS');
  assert.deepEqual(await generationGuard(request('delete', { ...props(), ...HOOK }), deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(hookCalls(calls), dropped('g1-1', 'g1-2'));
  assert.deepEqual(logs, ['delete: the stack is being deleted (DELETE_IN_PROGRESS); none of 3 slot(s) runs', 'delete: hook bbb-drain deleted from 2 of 2 slot group(s)']);
});

test('outside a teardown the hook stays: a delete at 0 goes through, a running slot is still refused', async () => {
  for (const status of ['UPDATE_COMPLETE_CLEANUP_IN_PROGRESS', 'UPDATE_ROLLBACK_IN_PROGRESS', 'ROLLBACK_IN_PROGRESS', 'DELETE_FAILED']) {
    const idle = fakes([[group('g1-1', 0), group('g1-2', 0)]], status);
    assert.deepEqual(await generationGuard(request('delete', { ...props(), ...HOOK }), idle.deps), { physicalId: PHYSICAL_ID });
    assert.deepEqual(idle.calls.map((c) => c.name), ['DescribeAutoScalingGroups', 'DescribeStacks']);
    assert.deepEqual(idle.logs, ['delete: none of 3 slot(s) runs']);
    const busy = fakes([[group('g1-1', 1, ['InService']), group('g1-2', 0)]], status);
    await assert.rejects(generationGuard(request('delete', { ...props(), ...HOOK }), busy.deps), /refuses to delete slots that still run: generation g1: 1 slot running \(g1-1 desired 1, 1 instance\)/);
    assert.deepEqual(hookCalls(busy.calls), []);
  }
});

test('a hook that cannot be deleted is logged and never fails the teardown; the other groups still lose theirs', async () => {
  const { deps, calls, logs } = fakes([[group('g1-1', 1, ['InService']), group('g1-2', 0), group('g1-3', 0)]], 'DELETE_IN_PROGRESS', ['Bbb-example-Media-g1-2-ABC']);
  assert.deepEqual(await generationGuard(request('delete', { ...props(), ...HOOK }), deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(hookCalls(calls), dropped('g1-1', 'g1-2', 'g1-3'));
  assert.equal(logs[1], 'delete: hook bbb-drain deleted from 2 of 3 slot group(s); not deleted, so these wait for its timeout: g1-2 (Throttling: Rate exceeded)');
});

test('without HookName (a stack deployed before the guard got the hook name), without a stack, or without a group, no hook is deleted', async () => {
  const old = fakes([[group('g1-1', 0)]], 'DELETE_IN_PROGRESS');
  assert.deepEqual(await generationGuard(request('delete'), old.deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(old.calls.map((c) => c.name), ['DescribeAutoScalingGroups']);
  const direct = fakes([[group('g1-1', 0)]], 'DELETE_IN_PROGRESS');
  assert.deepEqual(await generationGuard(request('delete', { ...props(), ...HOOK }, undefined, { stackId: undefined }), direct.deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(direct.calls.map((c) => c.name), ['DescribeAutoScalingGroups']);
  const none = fakes([[]], 'DELETE_IN_PROGRESS');
  assert.deepEqual(await generationGuard(request('delete', { ...props(), ...HOOK }), none.deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(none.calls.map((c) => c.name), ['DescribeAutoScalingGroups']);
  // An update never deletes a hook, whatever the stack status.
  const update = fakes([[group('g1-1', 0)]], 'DELETE_IN_PROGRESS');
  assert.deepEqual(await generationGuard(request('update', { ...props(['g2-1']), ...HOOK }, { ...props(), ...HOOK }), update.deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(hookCalls(update.calls), []);
});

// A Terraform teardown. The operator writes TeardownUntil (UTC, at most 24 hours ahead) into the state with
// an apply; the destroy that follows lets the delete through and drops the termination hooks, as a stack teardown does.
// Without it, after it has passed, or when it is malformed, a running slot is refused as before.
const at = (ms: number) => new Date(Date.now() + ms).toISOString().replace(/\.[0-9]{3}Z$/, 'Z');
const HOUR = 3600_000;
const direct = { stackId: undefined };
const until = (value: unknown) => ({ ...props(), ...HOOK, [TEARDOWN_UNTIL]: value });

test('teardown_until: a direct delete with a time ahead lets running slots go and drops every listed group\'s hook, without reading a stack', async () => {
  const { deps, calls, logs } = fakes([[group('g1-1', 1, ['InService']), group('g1-2', 0, ['Warmed:Stopped']), group('g1-3', 0, ['Terminating:Wait'])]]);
  const time = at(HOUR);
  assert.deepEqual(await generationGuard(request('delete', until(time), undefined, direct), deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(calls.map((c) => c.name), ['DescribeAutoScalingGroups', 'DeleteLifecycleHook', 'DeleteLifecycleHook', 'DeleteLifecycleHook']);
  assert.deepEqual(hookCalls(calls), dropped('g1-1', 'g1-2', 'g1-3'));
  assert.deepEqual(logs, [`delete: teardown confirmed by TeardownUntil ${time}; let through although 3 slot(s) run: g1-1, g1-2, g1-3`, 'delete: hook bbb-drain deleted from 3 of 3 slot group(s)']);
  // At 0 the hooks go as well (a warm pool instance leaves through them); without HookName none is touched.
  const idle = fakes([[group('g1-1', 0)]]);
  await generationGuard(request('delete', until(time), undefined, direct), idle.deps);
  assert.deepEqual(hookCalls(idle.calls), dropped('g1-1'));
  assert.equal(idle.logs[0], `delete: teardown confirmed by TeardownUntil ${time}; let through, none of 3 slot(s) runs`);
  const old = fakes([[group('g1-1', 1, ['InService'])]]);
  await generationGuard(request('delete', { ...props(), [TEARDOWN_UNTIL]: time }, undefined, direct), old.deps);
  assert.deepEqual(hookCalls(old.calls), []);
});

test('teardown_until: passed, more than 24 hours ahead or malformed, a running slot is still refused and no hook goes', async () => {
  const cases: [unknown, string][] = [
    [at(-60_000), 'has passed'], [at(25 * HOUR), 'is more than 24 hours ahead'], ['2026-11-15 12:00', 'is no time in UTC'],
    ['2026-13-45T00:00:00Z', 'is no time in UTC'], ['2026-11-15T12:00:00+01:00', 'is no time in UTC'], [true, 'is no time in UTC'],
  ];
  for (const [value, why] of cases) {
    const { deps, calls } = fakes([[group('g1-1', 1, ['InService'])]]);
    await assert.rejects(generationGuard(request('delete', until(value), undefined, direct), deps),
      (e: Error) => e.message.includes(`No stack to read: a direct call is a teardown only with TeardownUntil (TeardownUntil ${JSON.stringify(value)} ${why}`));
    assert.deepEqual(hookCalls(calls), []);
    // Nothing runs: let through as before, the hooks stay.
    const idle = fakes([[group('g1-1', 0)]]);
    assert.deepEqual(await generationGuard(request('delete', until(value), undefined, direct), idle.deps), { physicalId: PHYSICAL_ID });
    assert.deepEqual(idle.logs, ['delete: none of 3 slot(s) runs']);
    assert.deepEqual(hookCalls(idle.calls), []);
  }
});

test('teardown_until: a create or update that writes a wrong time fails at the apply; a valid one passes and calls nothing', async () => {
  for (const action of ['create', 'update'] as const) {
    for (const value of [at(-60_000), at(25 * HOUR), 'tomorrow']) {
      const { deps, calls } = fakes();
      await assert.rejects(generationGuard(request(action, until(value), props(), direct), deps), /^Error: generation-guard: TeardownUntil .*; give a time in UTC within the next 24 hours$/);
      assert.deepEqual(calls, []);
    }
    const { deps, calls } = fakes();
    assert.deepEqual(await generationGuard(request(action, until(at(23 * HOUR)), { ...props(), ...HOOK }, direct), deps), { physicalId: PHYSICAL_ID });
    assert.deepEqual(calls, []);
  }
  // A valid time never lets an update remove a running slot.
  const { deps } = fakes([[group('g1-3', 1, ['InService'])]]);
  await assert.rejects(generationGuard(request('update', { ...until(at(HOUR)), Slots: ['g1-1', 'g1-2'] }, { ...props(), ...HOOK }, direct), deps), /refuses to remove slots that still run/);
});

test('teardown_until is never read with a stack: CloudFormation decides by the stack status alone', async () => {
  const { deps, calls } = fakes([[group('g1-1', 1, ['InService'])]], 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS');
  await assert.rejects(generationGuard(request('delete', until(at(HOUR))), deps), /Stack status UPDATE_COMPLETE_CLEANUP_IN_PROGRESS\.$/);
  assert.deepEqual(hookCalls(calls), []);
  const wrong = fakes();
  assert.deepEqual(await generationGuard(request('create', until('tomorrow')), wrong.deps), { physicalId: PHYSICAL_ID });
});

test('IAM refuses each call until it has applied the role\'s policy: the guard waits and decides as before', async () => {
  // An update whose leaving slot does not run: DescribeAutoScalingGroups refused twice.
  const up = fakes([[group('g1-3', 0)]], undefined, [], { DescribeAutoScalingGroups: 2 });
  assert.deepEqual(await generationGuard(request('update', props(['g1-1', 'g1-2']), props()), up.deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(up.clock.slept, [1000, 2000]);
  assert.match(up.logs[0], /^DescribeAutoScalingGroups refused \(attempt 1, 1970-01-01T00:00:00\.000Z\): AccessDeniedException: User: .* is not authorized to perform: autoscaling:DescribeAutoScalingGroups/);
  assert.ok(up.logs.includes('DescribeAutoScalingGroups allowed after 3 attempts, 3.000 s after the first refusal (1970-01-01T00:00:00.000Z to 1970-01-01T00:00:03.000Z)'));
  // The stack's teardown: DescribeStacks and the hook delete refused once each, then the hook goes.
  const down = fakes([[group('g1-1', 1, ['InService'])]], 'DELETE_IN_PROGRESS', [], { DescribeStacks: 1, DeleteLifecycleHook: 1 });
  await generationGuard(request('delete', { ...props(['g1-1']), HookName: 'bbb-drain' }), down.deps);
  assert.deepEqual(down.calls.map((c) => c.name), ['DescribeAutoScalingGroups', 'DescribeStacks', 'DeleteLifecycleHook']);
  assert.deepEqual(down.logs.filter((l) => l.includes(' refused (attempt ')).map((l) => l.split(' ')[0]), ['DescribeStacks', 'DeleteLifecycleHook']);
  assert.ok(down.logs.includes('delete: hook bbb-drain deleted from 1 of 1 slot group(s)'));
});

test('IAM refuses for good: the update fails after UNTIL_DEADLINE_MS with the refusal; a refused hook delete is logged and the teardown goes on', async () => {
  const up = fakes([[group('g1-3', 0)]], undefined, [], { DescribeAutoScalingGroups: Infinity });
  await assert.rejects(generationGuard({ ...request('update', props(['g1-1', 'g1-2']), props()), deadline: Number.MAX_SAFE_INTEGER }, up.deps),
    /^Error: DescribeAutoScalingGroups still refused after 32 attempt\(s\) over 811 s .*autoscaling:DescribeAutoScalingGroups/);
  const down = fakes([[group('g1-1', 0)]], 'DELETE_IN_PROGRESS', [], { DeleteLifecycleHook: Infinity });
  assert.deepEqual(await generationGuard({ ...request('delete', { ...props(['g1-1']), HookName: 'bbb-drain' }), deadline: 0 }, down.deps), { physicalId: PHYSICAL_ID });
  assert.match(down.logs.at(-1)!, /^delete: hook bbb-drain deleted from 0 of 1 slot group\(s\); not deleted, so these wait for its timeout: g1-1 \(Error: DeleteLifecycleHook still refused after 1 attempt\(s\)/);
});
