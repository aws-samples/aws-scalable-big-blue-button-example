import {
  CompleteLifecycleActionCommand, CreateOrUpdateTagsCommand, DeleteTagsCommand, RecordLifecycleActionHeartbeatCommand, SetDesiredCapacityCommand,
} from '@aws-sdk/client-auto-scaling';
import { PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import type { StandardUnit } from '@aws-sdk/client-cloudwatch';
import { DescribeManagedPrefixListsCommand, GetManagedPrefixListEntriesCommand, ModifyManagedPrefixListCommand } from '@aws-sdk/client-ec2';
import { PublishCommand } from '@aws-sdk/client-sns';
import { chatCall, parseChatSent } from './bbb.ts';
import { meetingHash, scaleliteBase, TAG_PREFIX } from './observe.ts';
import type { World } from './observe.ts';
import { ownHostsDrift, planOwnHosts } from './prefix-list.ts';
import type { OwnHostEntry } from './prefix-list.ts';
import type { ProbeRequest, ProbeResponse } from './probe.ts';
import { addServerRequest, parseServer, updateServerRequest } from './scalelite.ts';
import { NOTIFIED_MAX } from './scaler-types.ts';
import type { Action, Metrics } from './scaler-types.ts';

/**
 * Carries out decide()'s steps, in decide()'s order. Each slot's steps run in sequence;
 * when one fails, the slot's later steps (and its tags) are skipped, so a failed Disable is never followed by
 * Desired 0, and the next run reads what really happened and continues from there (decide() is idempotent). A hook
 * heartbeat is the exception: it always goes out. Other
 * slots go on. When the Lambda's remaining time falls below MARGIN_MS, nothing more starts: a run ends between two
 * steps, never inside one, and leaves only states decide() knows.
 */

export const MARGIN_MS = 5_000;

export interface ActDeps {
  readonly autoscaling: { send(command: SetDesiredCapacityCommand | CompleteLifecycleActionCommand | RecordLifecycleActionHeartbeatCommand | CreateOrUpdateTagsCommand | DeleteTagsCommand): Promise<unknown> };
  readonly cloudwatch: { send(command: PutMetricDataCommand): Promise<unknown> };
  readonly sns: { send(command: PublishCommand): Promise<unknown> };
  readonly probe: (request: ProbeRequest) => Promise<ProbeResponse>;
  readonly remainingMs: () => number;
  readonly log: (line: string) => void;
}

export interface ActSettings {
  readonly stage: string;
  readonly domain: string;
  readonly scaleliteSecret: string;
  readonly bbbSecret: string;
  readonly topicArn: string;
  readonly hookName: string;
  /** The warm-up (launch) hook of the slots with a warm pool. */
  readonly launchHookName: string;
  /** maintenance.chatMessage: the text of a Chat step (rule 10e). */
  readonly chatMessage?: string;
  readonly namespace: string;
}

export interface ActResult {
  readonly done: number;
  readonly failed: readonly string[];
  /** True when the run stopped for lack of time. */
  readonly stopped: boolean;
}

/** CloudWatch unit of each metric the scaler writes. */
const UNITS: Record<keyof Metrics, StandardUnit> = {
  ScalerHeartbeat: 'Count', ActiveHosts: 'Count', CordonedHosts: 'Count', StartingHosts: 'Count', ProcessingRecordings: 'Count',
  TotalLoad: 'Count', FreeSeats: 'Count', VideosPerHost: 'Count', DrainHours: 'None', RegistrationSeconds: 'Seconds',
  RetiringHosts: 'Count', BrokenSlots: 'Count', HostAgeHours: 'None', OverdueHosts: 'Count', OwnHostsDrift: 'Count',
  PendingHandoffs: 'Count', HandoffHoldExpired: 'Count', HandoffSlow: 'Count', NodesWithoutExternalIp: 'Count',
};

/** The tag value of a slot mark: a time as milliseconds, the notified meetings as their short hashes. */
function tagValue(key: string, value: unknown): string {
  if (key === 'notified') return (value as string[]).slice(-NOTIFIED_MAX).map(meetingHash).join(',');
  if (key === 'recordings') return (value as string[]).join(',');
  return String(value);
}

async function tags(deps: ActDeps, group: string, update: Record<string, unknown>): Promise<void> {
  const set = Object.entries(update).filter(([, v]) => v !== null);
  const remove = Object.entries(update).filter(([, v]) => v === null).map(([k]) => k);
  const tag = (key: string, value?: string) => ({ ResourceId: group, ResourceType: 'auto-scaling-group', Key: TAG_PREFIX + key, Value: value, PropagateAtLaunch: false });
  if (set.length > 0) await deps.autoscaling.send(new CreateOrUpdateTagsCommand({ Tags: set.map(([k, v]) => tag(k, tagValue(k, v))) }));
  if (remove.length > 0) await deps.autoscaling.send(new DeleteTagsCommand({ Tags: remove.map((k) => tag(k)) }));
}

async function scalelite(deps: ActDeps, request: ProbeRequest, call: 'addServer' | 'updateServer') {
  const answer = await deps.probe(request);
  return parseServer(call, answer.status, answer.body);
}

async function step(a: Action, world: World, deps: ActDeps, s: ActSettings, now: number): Promise<void> {
  const base = scaleliteBase(s.domain);
  if (a.kind === 'PutMetrics') {
    const MetricData = (Object.entries(a.metrics) as [keyof Metrics, number][]).map(([MetricName, Value]) => ({
      MetricName, Value, Unit: UNITS[MetricName], Timestamp: new Date(now), Dimensions: [{ Name: 'Stage', Value: s.stage }],
    }));
    await deps.cloudwatch.send(new PutMetricDataCommand({ Namespace: s.namespace, MetricData }));
    return;
  }
  if (a.kind === 'SetMarks') {
    if (!world.marksGroup) return;
    await tags(deps, world.marksGroup, a.marks);
    return;
  }
  const ctx = world.slots[a.slot];
  if (!ctx) throw new Error(`a step for the unknown slot ${a.slot}`);
  const group = ctx.groupName;
  switch (a.kind) {
    case 'SetDesired':
      await deps.autoscaling.send(new SetDesiredCapacityCommand({ AutoScalingGroupName: group, DesiredCapacity: a.desired, HonorCooldown: false }));
      return;
    case 'AddServer': {
      const added = await scalelite(deps, addServerRequest(base, s.scaleliteSecret, ctx.serverUrl, s.bbbSecret), 'addServer');
      ctx.serverId = added.id;
      return;
    }
    case 'Enable':
    case 'Cordon':
    case 'Disable': {
      if (!ctx.serverId) throw new Error(`${a.kind} on ${a.slot}, which Scalelite does not list`);
      const state = ({ Enable: 'enabled', Cordon: 'cordoned', Disable: 'disabled' } as const)[a.kind];
      const updated = await scalelite(deps, updateServerRequest(base, s.scaleliteSecret, ctx.serverId, state), 'updateServer');
      if (updated.state !== state) throw new Error(`updateServer on ${a.slot}: Scalelite answered state ${updated.state}, not ${state}`);
      return;
    }
    case 'HeartbeatHook':
    case 'CompleteHook': {
      if (ctx.instanceId !== a.instanceId || ctx.lifecycle !== 'Terminating:Wait') throw new Error(`${a.kind} for ${a.instanceId} on ${a.slot}, which is not the instance waiting in its hook`);
      const target = { AutoScalingGroupName: group, LifecycleHookName: s.hookName, InstanceId: a.instanceId };
      if (a.kind === 'HeartbeatHook') await deps.autoscaling.send(new RecordLifecycleActionHeartbeatCommand(target));
      // Only CONTINUE ever (the Action type has no other result): decide() asks for it only for an idle or dead host.
      else await deps.autoscaling.send(new CompleteLifecycleActionCommand({ ...target, LifecycleActionResult: 'CONTINUE' }));
      return;
    }
    case 'ProceedHook': {
      // Only the instance observe() saw in that very state: the slot's instance in Pending:Wait, or a warm-pool instance
      // in Warmed:Terminating:Wait. Never one in Terminating:Wait: that one may hold people (CompleteHook above).
      const mine = a.hook === 'launch' ? ctx.instanceId === a.instanceId && ctx.lifecycle === 'Pending:Wait' : ctx.warmWaiting.includes(a.instanceId);
      if (!mine) throw new Error(`ProceedHook ${a.hook} for ${a.instanceId} on ${a.slot}, which is not waiting in that hook`);
      await deps.autoscaling.send(new CompleteLifecycleActionCommand({
        AutoScalingGroupName: group, LifecycleHookName: a.hook === 'launch' ? s.launchHookName : s.hookName, InstanceId: a.instanceId, LifecycleActionResult: 'CONTINUE',
      }));
      return;
    }
    case 'MarkBroken':
      // The log names the slot and the reason; the metric BrokenSlots of this run's PutMetrics carries it to the alarm
      // start-failed, also when this slot's later steps fail.
      deps.log(`${a.slot}: BROKEN (${a.reason})`);
      return;
    case 'Notify':
      await deps.sns.send(new PublishCommand({
        TopicArn: s.topicArn,
        Subject: `BigBlueButton ${s.stage}: a meeting on ${a.slot} runs ${a.hours} hours`.slice(0, 100),
        Message: [
          `A meeting on host ${a.slot} (stage ${s.stage}) has been running for ${a.hours} hours with ${a.participants} participants.`,
          `The host is being drained and holds ${a.meetings} meeting(s); it stays until they end. Nobody is removed from a meeting.`,
          `Meeting (internal id): ${a.meetingId}`,
        ].join('\n'),
      }));
      return;
    case 'Chat': {
      // To the host by its name (a cordoned host is still in its target groups), the one write the probe allows a host.
      if (s.chatMessage === undefined) throw new Error(`Chat on ${a.slot} without maintenance.chatMessage`);
      const answer = await deps.probe({ url: chatCall(ctx.serverUrl, s.bbbSecret, a.meetingId, s.chatMessage), method: 'GET' });
      if (answer.status !== 200) throw new Error(`sendChatMessage on ${a.slot}: HTTP ${answer.status}`);
      if (parseChatSent(answer.body) === 'ended') deps.log(`${a.slot}: the meeting ended before its chat message`);
      return;
    }
    case 'Tag':
      await tags(deps, group, a.tags);
      return;
  }
}

/** The slot an action belongs to; SetMarks and PutMetrics belong to none. */
const slotOf = (a: Action) => ('slot' in a ? a.slot : undefined);
const describe = (a: Action) => `${a.kind}${slotOf(a) ? ` ${slotOf(a)}` : ''}`;

export async function act(actions: readonly Action[], world: World, deps: ActDeps, s: ActSettings, now: number): Promise<ActResult> {
  const failedSlots = new Set<string>();
  const failed: string[] = [];
  let done = 0;
  let stopped = false;
  // The waiting instances of groups observe() left out (a slot name on two groups) get their heartbeat first.
  for (const w of world.skippedWaiting) {
    try {
      await deps.autoscaling.send(new RecordLifecycleActionHeartbeatCommand({ AutoScalingGroupName: w.groupName, LifecycleHookName: s.hookName, InstanceId: w.instanceId }));
      done++;
      deps.log(`done HeartbeatHook ${w.instanceId} of the skipped group ${w.groupName}`);
    } catch (e) {
      failed.push(`HeartbeatHook ${w.instanceId} of ${w.groupName}: ${(e as Error).message}`);
      deps.log(`failed HeartbeatHook ${w.instanceId} of ${w.groupName}: ${(e as Error).message}`);
    }
  }
  for (const a of actions) {
    const slot = slotOf(a);
    // A hook heartbeat is never skipped. It changes nothing a later step reads, and without it the hook ends
    // with ABANDON after its timeout, which terminates a host that may still hold a recording in processing.
    if (slot !== undefined && failedSlots.has(slot) && a.kind !== 'HeartbeatHook') {
      deps.log(`skipped ${describe(a)}: an earlier step of ${slot} failed`);
      continue;
    }
    if (deps.remainingMs() < MARGIN_MS) {
      stopped = true;
      deps.log(`stopped before ${describe(a)}: ${deps.remainingMs()} ms left; the next run continues`);
      break;
    }
    try {
      await step(a, world, deps, s, now);
      done++;
      if (a.kind !== 'PutMetrics' && a.kind !== 'Tag' && a.kind !== 'SetMarks') deps.log(`done ${describe(a)}`);
    } catch (e) {
      failed.push(`${describe(a)}: ${(e as Error).message}`);
      deps.log(`failed ${describe(a)}: ${(e as Error).message}`);
      if (slot !== undefined) failedSlots.add(slot);
    }
  }
  return { done, failed, stopped };
}

export interface OwnHostsDeps {
  readonly ec2: {
    send(command: DescribeManagedPrefixListsCommand): Promise<{ PrefixLists?: { PrefixListId?: string; Version?: number; State?: string; MaxEntries?: number }[] }>;
    send(command: GetManagedPrefixListEntriesCommand): Promise<{ Entries?: { Cidr?: string }[]; NextToken?: string }>;
    send(command: ModifyManagedPrefixListCommand): Promise<unknown>;
  };
  readonly log: (line: string) => void;
}

export interface OwnHostsResult {
  /** Entries by which the list differs from the target after this run (the metric OwnHostsDrift). */
  readonly drift: number;
  /** Why the list could not be brought to the target in this run; the run then fails (alarm scaler-errors). */
  readonly error?: string;
}

/** The list's version, state, size and CIDRs as EC2 reports them now. */
async function readList(deps: OwnHostsDeps, listId: string) {
  const list = (await deps.ec2.send(new DescribeManagedPrefixListsCommand({ PrefixListIds: [listId] }))).PrefixLists?.[0];
  if (list?.Version === undefined || list.MaxEntries === undefined) throw new Error(`own hosts: prefix list ${listId} not found`);
  const cidrs: string[] = [];
  let token: string | undefined;
  do {
    const page = await deps.ec2.send(new GetManagedPrefixListEntriesCommand({ PrefixListId: listId, NextToken: token }));
    for (const e of page.Entries ?? []) if (e.Cidr) cidrs.push(e.Cidr);
    token = page.NextToken;
  } while (token);
  return { version: list.Version, state: list.State ?? '', maxEntries: list.MaxEntries, cidrs };
}

/**
 * Brings the prefix list to `target` (landing S1-05b): one ModifyManagedPrefixList with the version read just before
 * (CurrentVersion), so that a change by anybody else in between makes EC2 refuse it instead of being overwritten. On a
 * refusal the list is read again; when its version moved meanwhile, the change is computed anew and sent once more,
 * otherwise the refusal stands. A list still applying an earlier change (state *-in-progress) is left for the next run.
 * Entries beyond the list's MaxEntries stay out and count as drift. A read that fails throws: the run fails.
 */
export async function syncOwnHosts(deps: OwnHostsDeps, listId: string, target: readonly OwnHostEntry[]): Promise<OwnHostsResult> {
  let list = await readList(deps, listId);
  for (let attempt = 1; ; attempt++) {
    if (list.state.endsWith('-in-progress')) {
      deps.log(`own hosts: ${listId} is ${list.state}, left for the next run`);
      return { drift: ownHostsDrift(list.cidrs, target) };
    }
    const plan = planOwnHosts(list.cidrs, target, list.maxEntries);
    if (plan.missing.length > 0) deps.log(`own hosts: ${plan.missing.length} address(es) do not fit into ${listId} (MaxEntries ${list.maxEntries}): ${plan.missing.map((e) => e.description).join(', ')}`);
    if (plan.add.length === 0 && plan.remove.length === 0) return { drift: plan.missing.length };
    try {
      await deps.ec2.send(new ModifyManagedPrefixListCommand({
        PrefixListId: listId,
        CurrentVersion: list.version,
        ...(plan.add.length > 0 ? { AddEntries: plan.add.map((e) => ({ Cidr: e.cidr, Description: e.description })) } : {}),
        ...(plan.remove.length > 0 ? { RemoveEntries: plan.remove.map((Cidr) => ({ Cidr })) } : {}),
      }));
      deps.log(`own hosts: ${listId} version ${list.version}: added ${plan.add.map((e) => `${e.cidr} (${e.description})`).join(', ') || 'none'}; removed ${plan.remove.join(', ') || 'none'}`);
      return { drift: plan.missing.length };
    } catch (e) {
      const before = list.version;
      list = await readList(deps, listId);
      if (attempt === 1 && list.version !== before) {
        deps.log(`own hosts: ${listId} changed from version ${before} to ${list.version} meanwhile (${(e as Error).message}); computing the change again`);
        continue;
      }
      return { drift: ownHostsDrift(list.cidrs, target), error: `ModifyManagedPrefixList ${listId}: ${(e as Error).message}` };
    }
  }
}
