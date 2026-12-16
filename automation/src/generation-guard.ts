import { DeleteLifecycleHookCommand, DescribeAutoScalingGroupsCommand } from '@aws-sdk/client-auto-scaling';
import type { AutoScalingGroup } from '@aws-sdk/client-auto-scaling';
import { DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { isDenied, isKubeDenied, UNTIL_DEADLINE_MS, untilAllowed } from './iam-wait.ts';
import type { Waiting } from './iam-wait.ts';
import { list, NOT_CREATED, text } from './lifecycle.ts';
import type { Request, Result } from './lifecycle.ts';

/**
 * Deploy helper generation-guard: a deploy must not delete a BigBlueButton slot that
 * still runs, because its host would vanish in the middle of a meeting.
 *
 * One custom resource per Media stack lists every slot (gN-k) of every generation in the template. The guard acts
 * where CloudFormation can still stop the deploy:
 * - Update: the slots in OldResourceProperties but no longer in ResourceProperties are about to be removed. If one of
 *   them runs, the update fails and CloudFormation rolls the whole stack back, before its cleanup deletes anything.
 *   (A failed delete in the cleanup phase rolls nothing back: CloudFormation retries it and then skips the resource.)
 * - Delete: every listed slot. If one runs, the delete fails, unless the stack itself is in DELETE_IN_PROGRESS: deleting
 *   the whole stack is the owner's explicit decision to tear down (a test teardown included), and it is let through.
 *   The request does not say which kind of delete it is; only DescribeStacks on the request's own StackId does.
 *   In that teardown the guard also deletes the termination hook (HookName) of every listed group before CloudFormation
 *   deletes the groups: the Scaler stack, which completes the hook, is already gone, so
 *   each host and warm pool instance would wait the hook's full timeout (3,600 s). Auto Scaling completes an action
 *   that already waits in a deleted hook with CONTINUE. A failed hook delete is logged and never fails the teardown.
 * - Create: checks the properties only, no AWS call.
 * A direct call (Terraform's aws_lambda_invocation) has no stack to read. On its delete the guard refuses
 * while a slot runs, unless the input names TeardownUntil, a time in UTC at most 24 hours ahead that has not passed: the
 * operator's explicit, time-bound decision to tear the stage down, written into the state by an apply before the
 * destroy (terraform/README.md). Then the delete is let through and the termination hooks go as in a stack teardown.
 * Terraform deletes with the input of the last apply, so the time bound keeps a forgotten decision from letting a later
 * unattended destroy through. A create or update with TeardownUntil fails unless that time is valid, so that the
 * operator learns at the apply, not at the destroy. With a stack (CloudFormation), TeardownUntil is never read.
 * A slot runs when its Auto Scaling group (tags bbb:slot, project, stage) has a desired capacity above 0 or an instance
 * in any lifecycle state but Terminated (Terminating:Wait included: the termination hook holds a host with meetings).
 * A slot without a group (never created, or deleted by hand) does not run.
 *
 * Properties (strings, as CloudFormation passes them; GENERATION_GUARD_PROPERTIES is the contract):
 *   Project, Stage, Slots: a list of slot names. A direct call may add TeardownUntil (TEARDOWN_UNTIL), never part of
 *   the contract, since CloudFormation never passes it.
 * Calls: autoscaling:DescribeAutoScalingGroups, only when a slot is about to go; cloudformation:DescribeStacks, only on
 * a delete while a slot group exists; autoscaling:DeleteLifecycleHook, only in DELETE_IN_PROGRESS or a direct delete
 * with a valid TeardownUntil. No other write. The
 * failure reason names generation, slots and counts; nothing secret.
 * Every call IAM refuses is repeated until IAM has applied the helper role's policy (src/iam-wait.ts), up to
 * UNTIL_DEADLINE_MS after its first refusal.
 */

export const GENERATION_GUARD_PROPERTIES = {
  Project: 'value of the project tag on the slot Auto Scaling groups',
  Stage: 'value of the stage tag on the slot Auto Scaling groups',
  Slots: 'list of the slot names gN-k (tag bbb:slot) of every generation in the stack; a slot that leaves the list, or every slot on delete, must not run',
  HookName: 'the termination hook of the slot groups (bbb-drain); deleted from every listed group when the whole stack is deleted. Absent in stacks deployed before landing B09d: then no hook is deleted',
} as const;

/** The tag that names a group's slot, as the slot generation (cdk/lib/bbb-slot-generation.ts) and the scaler set it. */
export const SLOT_TAG = 'bbb:slot';
/** The direct call's teardown property, and how far ahead it may be. */
export const TEARDOWN_UNTIL = 'TeardownUntil';
export const TEARDOWN_WINDOW_MS = 24 * 3600_000;
const UTC_TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;

/** Why the direct call's TeardownUntil does not allow a teardown now; undefined when it does, null when it is absent. */
export function teardownProblem(properties: Record<string, unknown>, now: number): string | null | undefined {
  if (!(TEARDOWN_UNTIL in properties)) return null;
  const value = properties[TEARDOWN_UNTIL];
  const until = typeof value === 'string' && UTC_TIME.test(value) ? Date.parse(value) : NaN;
  if (Number.isNaN(until)) return `${TEARDOWN_UNTIL} ${JSON.stringify(value)} is no time in UTC (YYYY-MM-DDThh:mm:ssZ)`;
  if (until < now) return `${TEARDOWN_UNTIL} ${JSON.stringify(value)} has passed`;
  if (until - now > TEARDOWN_WINDOW_MS) return `${TEARDOWN_UNTIL} ${JSON.stringify(value)} is more than 24 hours ahead`;
  return undefined;
}
export const PHYSICAL_ID = 'generation-guard';
const SLOT_NAME = /^(g[1-9][0-9]*)-[1-9][0-9]*$/;

export interface GenerationGuardDeps extends Waiting {
  readonly autoscaling: {
    send(command: DescribeAutoScalingGroupsCommand): Promise<{ AutoScalingGroups?: AutoScalingGroup[]; NextToken?: string }>;
    send(command: DeleteLifecycleHookCommand): Promise<unknown>;
  };
  readonly cloudformation: { send(command: DescribeStacksCommand): Promise<{ Stacks?: { StackStatus?: string }[] }> };
}

/** The clients of `deps`, each call repeated while IAM refuses it (src/iam-wait.ts). */
function patient(deps: GenerationGuardDeps, deadline: number): GenerationGuardDeps {
  const bound = { deadline, waitMs: UNTIL_DEADLINE_MS };
  const autoscaling = (command: DescribeAutoScalingGroupsCommand | DeleteLifecycleHookCommand) => untilAllowed(
    command instanceof DeleteLifecycleHookCommand ? 'DeleteLifecycleHook' : 'DescribeAutoScalingGroups', () => deps.autoscaling.send(command as never), bound, deps);
  return {
    ...deps,
    autoscaling: { send: autoscaling as GenerationGuardDeps['autoscaling']['send'] },
    cloudformation: { send: (command) => untilAllowed('DescribeStacks', () => deps.cloudformation.send(command), bound, deps) },
  };
}

interface Guarded { project: string; stage: string; slots: string[] }

function guarded(properties: Record<string, unknown>): Guarded {
  const slots = list(properties, 'Slots');
  for (const slot of slots) if (!SLOT_NAME.test(slot)) throw new Error(`property Slots: ${JSON.stringify(slot)} is not a slot name gN-k`);
  if (new Set(slots).size !== slots.length) throw new Error('property Slots names a slot twice');
  return { project: text(properties, 'Project'), stage: text(properties, 'Stage'), slots };
}

interface Running { slot: string; desired: number; instances: number }
interface SlotGroup extends Running { name: string }

/** The groups of the slots among `slots`, read page by page. */
async function slotGroups(deps: GenerationGuardDeps, g: Guarded, slots: readonly string[]): Promise<SlotGroup[]> {
  const wanted = new Set(slots);
  const out: SlotGroup[] = [];
  let token: string | undefined;
  do {
    const page = await deps.autoscaling.send(new DescribeAutoScalingGroupsCommand({
      Filters: [
        { Name: 'tag-key', Values: [SLOT_TAG] },
        { Name: 'tag:project', Values: [g.project] },
        { Name: 'tag:stage', Values: [g.stage] },
      ],
      NextToken: token,
    }));
    for (const group of page.AutoScalingGroups ?? []) {
      const tag = (key: string) => group.Tags?.find((t) => t.Key === key)?.Value;
      const slot = tag(SLOT_TAG);
      // The filter already says so; checked again, so that a group of another stage or project never decides.
      if (!slot || !wanted.has(slot) || tag('project') !== g.project || tag('stage') !== g.stage) continue;
      const desired = group.DesiredCapacity ?? 0;
      const instances = (group.Instances ?? []).filter((i) => i.LifecycleState !== 'Terminated').length;
      out.push({ name: group.AutoScalingGroupName ?? '', slot, desired, instances });
    }
    token = page.NextToken;
  } while (token);
  return out.sort((a, b) => a.slot.localeCompare(b.slot, 'en', { numeric: true }));
}

const runs = (s: Running) => s.desired > 0 || s.instances > 0;

/** The slots among `slots` whose group runs. */
async function running(deps: GenerationGuardDeps, g: Guarded, slots: readonly string[]): Promise<Running[]> {
  return (await slotGroups(deps, g, slots)).filter(runs);
}

/** Deletes the termination hook of each group; a failure is logged, the teardown goes on (the hook then times out). */
async function dropHooks(deps: GenerationGuardDeps, groups: readonly SlotGroup[], hook: string): Promise<void> {
  const failed: string[] = [];
  for (const group of groups) {
    try {
      await deps.autoscaling.send(new DeleteLifecycleHookCommand({ AutoScalingGroupName: group.name, LifecycleHookName: hook }));
    } catch (e) {
      failed.push(`${group.slot} (${(e as Error).name ?? 'Error'}: ${(e as Error).message})`);
    }
  }
  deps.log(`delete: hook ${hook} deleted from ${groups.length - failed.length} of ${groups.length} slot group(s)${failed.length ? `; not deleted, so these wait for its timeout: ${failed.join('; ')}` : ''}`);
}

/**
 * The failure reason: per generation the number of running slots, then each slot with its desired capacity and
 * instances, then what to do (a generation of bbb.retiring leaves after the scaler's alarm says it is empty).
 */
export function refusal(what: string, slots: readonly Running[], stage: string): string {
  const generations = new Map<string, Running[]>();
  for (const s of slots) {
    const generation = SLOT_NAME.exec(s.slot)![1];
    generations.set(generation, [...(generations.get(generation) ?? []), s]);
  }
  const parts = [...generations].map(([generation, list]) =>
    `generation ${generation}: ${list.length} slot${list.length === 1 ? '' : 's'} running (${list.map((s) => `${s.slot} desired ${s.desired}, ${s.instances} instance${s.instances === 1 ? '' : 's'}`).join('; ')})`);
  return `generation-guard refuses to ${what}: ${parts.join('; ')}. Its hosts may hold meetings. ` +
    `A generation of bbb.retiring: wait for the alarm bbb-${stage}-scaler-generation-empty, then remove the generation from bbb.retiring. ` +
    'Other slots: set them to 0, let their meetings end, then change the configuration (cdk/README.md, Generation guard).';
}

export async function generationGuard(request: Request, given: GenerationGuardDeps): Promise<Result> {
  const deps = patient(given, request.deadline);
  // A create that failed (its properties included) left nothing to guard; its rollback must not fail on them again.
  if (request.action === 'delete' && request.physicalId === NOT_CREATED) return { physicalId: NOT_CREATED };
  const now = guarded(request.properties);
  // A direct call's teardown decision is checked when it is written, so that a wrong time fails the apply.
  const teardown = request.stackId ? null : teardownProblem(request.properties, Date.now());
  if (request.action !== 'delete' && teardown) throw new Error(`generation-guard: ${teardown}; give a time in UTC within the next 24 hours`);
  if (request.action === 'create') return { physicalId: PHYSICAL_ID };

  if (request.action === 'update') {
    if (!request.oldProperties) return { physicalId: PHYSICAL_ID };
    const before = guarded(request.oldProperties);
    const leaving = before.slots.filter((s) => !now.slots.includes(s));
    if (leaving.length === 0) return { physicalId: PHYSICAL_ID };
    // The slots that leave were created with the old tags.
    const busy = await running(deps, before, leaving);
    if (busy.length > 0) throw new Error(refusal('remove slots that still run', busy, before.stage));
    deps.log(`update: ${leaving.length} slot(s) leave the stack, none runs: ${leaving.join(', ')}`);
    return { physicalId: PHYSICAL_ID };
  }

  const groups = await slotGroups(deps, now, now.slots);
  const busy = groups.filter(runs);
  const hook = typeof request.properties.HookName === 'string' ? request.properties.HookName : '';
  // A group at 0 can still hold a warm pool instance, which leaves through the hook as well: the stack status is read
  // whenever a slot runs, or a group exists whose hook a teardown would delete.
  const dropHook = hook !== '' && groups.length > 0;
  if (busy.length === 0 && !dropHook) {
    deps.log(`delete: none of ${now.slots.length} slot(s) runs`);
    return { physicalId: PHYSICAL_ID };
  }
  if (!request.stackId) {
    if (teardown === undefined) {
      deps.log(`delete: teardown confirmed by ${TEARDOWN_UNTIL} ${String(request.properties[TEARDOWN_UNTIL])}; let through${busy.length > 0 ? ` although ${busy.length} slot(s) run: ${busy.map((s) => s.slot).join(', ')}` : `, none of ${now.slots.length} slot(s) runs`}`);
      if (dropHook) await dropHooks(deps, groups, hook);
      return { physicalId: PHYSICAL_ID };
    }
    if (busy.length === 0) {
      deps.log(`delete: none of ${now.slots.length} slot(s) runs`);
      return { physicalId: PHYSICAL_ID };
    }
    throw new Error(`${refusal('delete slots that still run', busy, now.stage)} No stack to read: a direct call is a teardown only with ${TEARDOWN_UNTIL}${teardown ? ` (${teardown})` : ''}; terraform/README.md, Teardown.`);
  }
  // Only CloudFormation's own stack status tells a teardown of the whole stack from a removal of this resource.
  const { Stacks } = await deps.cloudformation.send(new DescribeStacksCommand({ StackName: request.stackId }));
  const status = Stacks?.[0]?.StackStatus;
  if (status === 'DELETE_IN_PROGRESS') {
    deps.log(busy.length > 0
      ? `delete: the stack is being deleted (${status}); let through although ${busy.length} slot(s) run: ${busy.map((s) => s.slot).join(', ')}`
      : `delete: the stack is being deleted (${status}); none of ${now.slots.length} slot(s) runs`);
    // shortcut: only DELETE_IN_PROGRESS; the rollback of a failed first create (ROLLBACK_IN_PROGRESS) keeps the hook and
    // can wait for a warm pool instance's timeout. Upgrade if a create rollback ever has to be fast.
    if (dropHook) await dropHooks(deps, groups, hook);
    return { physicalId: PHYSICAL_ID };
  }
  if (busy.length === 0) {
    deps.log(`delete: none of ${now.slots.length} slot(s) runs`);
    return { physicalId: PHYSICAL_ID };
  }
  throw new Error(`${refusal('delete slots that still run', busy, now.stage)} Stack status ${status ?? 'unknown'}.`);
}

/**
 * Platform eks (landing E07): the same guard over the slot Deployments of the Kubernetes API, read through the kube
 * function with KUBE_CALLS=guard (src/kube.ts: read only, its own role and Kubernetes group bbb-generation-guard). A slot
 * runs when its Deployment slot-gN-k has replicas above 0 or any pod, one being deleted included (its preStop holds a
 * host with meetings). A slot without a Deployment does not run. Update, delete, the stack's DELETE_IN_PROGRESS and the
 * direct call's TeardownUntil as above; there is no termination hook to delete. Calls: lambda:InvokeFunction of
 * KubeFunction, only when a slot is about to go; cloudformation:DescribeStacks, only on a delete while a slot runs.
 */
export const GENERATION_GUARD_EKS_PROPERTIES = {
  Project: 'the project of the stage (scalable-bigbluebutton), as for the guard of platform ecs',
  Stage: 'the stage, for the refusal text',
  Slots: GENERATION_GUARD_PROPERTIES.Slots,
  KubeFunction: 'name or ARN of the kube function with KUBE_CALLS=guard (src/kube.ts) that reads the slot Deployments and pods',
} as const;

export interface GenerationGuardEksDeps extends Waiting {
  /** The kube function's read for a function name (index.ts: kubeInvoker of src/handlers/scaler-eks.ts). */
  readonly kube: (functionName: string) => () => Promise<{ deployments: readonly { slot: string; replicas: number }[]; pods: readonly { slot: string }[] }>;
  readonly cloudformation: GenerationGuardDeps['cloudformation'];
}

async function runningEks(deps: GenerationGuardEksDeps, functionName: string, slots: readonly string[], deadline: number): Promise<Running[]> {
  // Kubernetes may refuse the kube function (401, 403) until EKS applied its access entry: repeated like IAM's refusal.
  const world = await untilAllowed('InvokeFunction', deps.kube(functionName), { deadline, waitMs: UNTIL_DEADLINE_MS }, deps, (e) => isDenied(e) || isKubeDenied(e));
  const wanted = new Set(slots);
  return world.deployments.filter((d) => wanted.has(d.slot))
    .map((d) => ({ slot: d.slot, desired: d.replicas, instances: world.pods.filter((p) => p.slot === d.slot).length }))
    .filter(runs)
    .sort((a, b) => a.slot.localeCompare(b.slot, 'en', { numeric: true }));
}

export async function generationGuardEks(request: Request, deps: GenerationGuardEksDeps): Promise<Result> {
  if (request.action === 'delete' && request.physicalId === NOT_CREATED) return { physicalId: NOT_CREATED };
  const now = guarded(request.properties);
  const kube = text(request.properties, 'KubeFunction');
  const teardown = request.stackId ? null : teardownProblem(request.properties, Date.now());
  if (request.action !== 'delete' && teardown) throw new Error(`generation-guard: ${teardown}; give a time in UTC within the next 24 hours`);
  if (request.action === 'create') return { physicalId: PHYSICAL_ID };
  if (request.action === 'update') {
    if (!request.oldProperties) return { physicalId: PHYSICAL_ID };
    const before = guarded(request.oldProperties);
    const leaving = before.slots.filter((s) => !now.slots.includes(s));
    if (leaving.length === 0) return { physicalId: PHYSICAL_ID };
    const busy = await runningEks(deps, kube, leaving, request.deadline);
    if (busy.length > 0) throw new Error(refusal('remove slots that still run', busy, before.stage));
    deps.log(`update: ${leaving.length} slot(s) leave the stack, none runs: ${leaving.join(', ')}`);
    return { physicalId: PHYSICAL_ID };
  }
  const busy = await runningEks(deps, kube, now.slots, request.deadline);
  if (busy.length === 0) {
    deps.log(`delete: none of ${now.slots.length} slot(s) runs`);
    return { physicalId: PHYSICAL_ID };
  }
  if (!request.stackId) {
    if (teardown === undefined) {
      deps.log(`delete: teardown confirmed by ${TEARDOWN_UNTIL} ${String(request.properties[TEARDOWN_UNTIL])}; let through although ${busy.length} slot(s) run: ${busy.map((s) => s.slot).join(', ')}`);
      return { physicalId: PHYSICAL_ID };
    }
    throw new Error(`${refusal('delete slots that still run', busy, now.stage)} No stack to read: a direct call is a teardown only with ${TEARDOWN_UNTIL}${teardown ? ` (${teardown})` : ''}; terraform/README.md, Teardown.`);
  }
  const { Stacks } = await untilAllowed('DescribeStacks', () => deps.cloudformation.send(new DescribeStacksCommand({ StackName: request.stackId })), { deadline: request.deadline, waitMs: UNTIL_DEADLINE_MS }, deps);
  const status = Stacks?.[0]?.StackStatus;
  if (status === 'DELETE_IN_PROGRESS') {
    deps.log(`delete: the stack is being deleted (${status}); let through although ${busy.length} slot(s) run: ${busy.map((s) => s.slot).join(', ')}`);
    return { physicalId: PHYSICAL_ID };
  }
  throw new Error(`${refusal('delete slots that still run', busy, now.stage)} Stack status ${status ?? 'unknown'}.`);
}
