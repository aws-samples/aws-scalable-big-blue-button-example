import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { act, syncOwnHosts } from '../act.ts';
import type { ActDeps, OwnHostsDeps, OwnHostsResult } from '../act.ts';
import { decide } from '../decide.ts';
import { observe } from '../observe.ts';
import type { ObserveDeps } from '../observe.ts';
import type { ProbeRequest, ProbeResponse } from '../probe.ts';
import { SCALER_CONFIG_SHAPE } from '../scaler-types.ts';
import type { Action, ScalerParams } from '../scaler-types.ts';

/**
 * The scaler: every minute from a schedule, and once more on each lifecycle event of
 * a slot group, it reads the world, asks decide() and carries out its steps. It keeps no state of its own: the marks
 * are tags on the slot groups. Configured only through the environment (SCALER_ENV below), so the CDK app and the
 * Terraform version deploy the same zip the same way. One run at a time (reserved concurrency 1). Each run also brings
 * the prefix list bbb-<stage>-own-hosts to the addresses of the running slot and TURN hosts (landing S1-05b), before
 * the steps, so that a host leaving the warm pool is in the list when its warm-up hook is completed; an EC2 state
 * change of any instance starts one more run for that.
 */

/** The environment variables of the scaler function, each one required. */
export const SCALER_ENV = {
  STAGE: 'the stage (config file name); with PROJECT, the tag values of the slot groups the scaler reads',
  PROJECT: 'the project tag value of the slot groups (scalable-bigbluebutton)',
  DOMAIN: 'config domain: Scalelite at scalelite.<domain>, the hosts at gN-k.bbb.<domain>',
  PROBE_FUNCTION: 'name or ARN of the probe function',
  SCALELITE_SECRET_ARN: "ARN of Scalelite's LOADBALANCER_SECRET (a plain string secret)",
  BBB_SECRET_ARN: "ARN of the BigBlueButton hosts' shared secret (a plain string secret)",
  TOPIC_ARN: 'SNS topic for long-meeting reports',
  HOOK_NAME: "the slot groups' termination hook (bbb-drain)",
  LAUNCH_HOOK_NAME: "the launch hook of the slot groups with a warm pool (bbb-warm-up); the scaler completes it when an instance leaves the pool",
  METRIC_NAMESPACE: 'CloudWatch namespace of the metrics (BBB/Cluster)',
  OWN_HOSTS_LIST_ID: 'id of the customer-managed prefix list bbb-<stage>-own-hosts (pl-...), the only one the scaler changes',
  SCALER_PARAMS: 'JSON: the config scaler block plus generation, minHosts and maxHosts of the config bbb block, and the config maintenance block when it has one',
} as const;
export type ScalerEnv = { readonly [K in keyof typeof SCALER_ENV]: string };

/**
 * Hosts asked at once (observe.ts): each host's two calls go together, so at most PROBE_PARALLEL × PROBE_HOST_CALLS = 4
 * probe invocations are in flight, one below the probe function's reserved concurrency of 5 (cdk/lib/scaler-stack.ts
 * PROBE_CONCURRENCY, terraform/modules/scaler/main.tf). More would be throttled, and a throttled host is unknown for
 * the run. The run's time: getServers (8 s at most) beside the AWS reads, then ceil(9 / 2)
 * rounds of host calls (probe.ts HOST_TIMEOUT_MS, 4 s) for 9 hosts: about 30 s of the scaler's 50 s.
 */
export const PROBE_PARALLEL = 2;
/** getMeetings and getRecordings (bbb.ts hostCalls). */
export const PROBE_HOST_CALLS = 2;

/** Checks the environment and SCALER_PARAMS against the config block's shape; throws with every problem at once. */
export function scalerSettings(env: Readonly<Record<string, string | undefined>>): { env: ScalerEnv; params: ScalerParams } {
  const missing = Object.keys(SCALER_ENV).filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`scaler environment: ${missing.join(', ')} missing`);
  let params: Record<string, unknown>;
  try {
    params = JSON.parse(env.SCALER_PARAMS!);
  } catch {
    throw new Error('scaler environment: SCALER_PARAMS is not JSON');
  }
  const problems: string[] = [];
  const isInt = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;
  for (const [key, kind] of Object.entries(SCALER_CONFIG_SHAPE)) {
    if (kind === 'integer' && !isInt(params[key])) problems.push(`${key} must be a whole number`);
  }
  const schedule = params.minHostsSchedule as { timeZone?: unknown; windows?: unknown } | undefined;
  if (typeof schedule?.timeZone !== 'string' || !Array.isArray(schedule.windows)) problems.push('minHostsSchedule needs timeZone and windows');
  if (typeof params.generation !== 'string' || !/^g[1-9][0-9]*$/.test(params.generation)) problems.push('generation must look like g1');
  for (const key of ['minHosts', 'maxHosts']) if (!isInt(params[key])) problems.push(`${key} must be a whole number`);
  const maintenance = params.maintenance as { timeZone?: unknown; windows?: unknown; hostMaxAgeHours?: unknown } | undefined;
  if (maintenance !== undefined && (typeof maintenance?.timeZone !== 'string' || !Array.isArray(maintenance.windows) || !isInt(maintenance.hostMaxAgeHours))) {
    problems.push('maintenance needs timeZone, windows and hostMaxAgeHours');
  }
  if (params.recordingHoldMin !== undefined && !(isInt(params.recordingHoldMin) && (params.recordingHoldMin as number) >= 1)) problems.push('recordingHoldMin must be a whole number of minutes');
  if (problems.length > 0) throw new Error(`scaler environment: SCALER_PARAMS: ${problems.join('; ')}`);
  return { env: Object.fromEntries(Object.keys(SCALER_ENV).map((k) => [k, env[k]!])) as ScalerEnv, params: params as unknown as ScalerParams };
}

export interface ScalerDeps {
  readonly autoscaling: ObserveDeps['autoscaling'] & ActDeps['autoscaling'];
  readonly elb: ObserveDeps['elb'];
  readonly ec2: ObserveDeps['ec2'] & OwnHostsDeps['ec2'];
  readonly cloudwatch: ActDeps['cloudwatch'] & ObserveDeps['cloudwatch'];
  readonly sns: ActDeps['sns'];
  readonly secrets: { send(command: GetSecretValueCommand): Promise<{ SecretString?: string }> };
  readonly lambda: { send(command: InvokeCommand, options?: { abortSignal?: AbortSignal }): Promise<{ StatusCode?: number; FunctionError?: string; Payload?: Uint8Array }> };
  readonly now: () => number;
  readonly log: (line: string) => void;
}

/** Calls the probe function synchronously; its error (refused, timeout, network) becomes an error here. */
export function probeInvoker(lambda: ScalerDeps['lambda'], functionName: string): (request: ProbeRequest) => Promise<ProbeResponse> {
  return async (request) => {
    const answer = await lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: 'RequestResponse', Payload: new TextEncoder().encode(JSON.stringify(request)) }));
    const payload = answer.Payload ? new TextDecoder().decode(answer.Payload) : '';
    if (answer.FunctionError) {
      let message = answer.FunctionError;
      try {
        message = (JSON.parse(payload) as { errorMessage?: string }).errorMessage ?? message;
      } catch { /* keep the error kind */ }
      throw new Error(`probe: ${message}`);
    }
    const r = JSON.parse(payload) as ProbeResponse;
    if (typeof r?.status !== 'number' || typeof r.body !== 'string') throw new Error('probe: an answer without status and body');
    return r;
  };
}

/**
 * The hand-off files function of the stage (recording.offHost, landing S1-06d), by the name both forms give it
 * (cdk/lib/recording-worker.ts, terraform/modules/media/recording-worker.tf): the scaler asks it which record keys are
 * handed off. By name, so that the Scaler stack takes no value from Media.
 */
export const handoffFilesFunction = (stage: string): string => `bbb-${stage}-recording-handoff-files`;

/** The longest the scaler waits for the hand-off question (landing S1-06e). The function reads three directories on EFS;
 *  a hanging NFS mount keeps the call open until its own timeout of 60 s, past the scaler's 50 s. */
export const HANDOFF_CALL_MS = 10_000;
/** The time a run keeps for decide() and act() after the question (heartbeats of a host in the termination hook
 *  included; act stops at MARGIN_MS); less left than this plus HANDOFF_CALL_MIN_MS and the function is not asked. */
export const HANDOFF_RESERVE_MS = 15_000;
/** A shorter deadline than this is no question worth asking: the run treats the hand-off as unknown at once. */
export const HANDOFF_CALL_MIN_MS = 1_000;

/**
 * Asks the hand-off files function (mode handed) within min(HANDOFF_CALL_MS, remaining time − HANDOFF_RESERVE_MS). Its
 * error, no answer by then, or too little time left becomes an error here, and observe() keeps every key pending: the
 * host stays (fail closed). The deadline does not wait for the SDK: a client that ignores the abort still loses the race.
 */
export function handedOffInvoker(lambda: ScalerDeps['lambda'], functionName: string, remainingMs: () => number): (keys: readonly string[]) => Promise<readonly string[]> {
  return async (keys) => {
    const ms = Math.min(HANDOFF_CALL_MS, remainingMs() - HANDOFF_RESERVE_MS);
    if (ms < HANDOFF_CALL_MIN_MS) throw new Error(`hand-off files: not asked, ${remainingMs()} ms left in the run`);
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error(`hand-off files: no answer within ${ms} ms`));
      }, ms);
    });
    let answer: Awaited<ReturnType<ScalerDeps['lambda']['send']>>;
    try {
      const call = lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: 'RequestResponse', Payload: new TextEncoder().encode(JSON.stringify({ mode: 'handed', keys })) }), { abortSignal: abort.signal });
      answer = await Promise.race([call, deadline]);
    } finally {
      clearTimeout(timer);
    }
    if (answer.FunctionError) throw new Error(`hand-off files: ${answer.FunctionError}`);
    const r = JSON.parse(answer.Payload ? new TextDecoder().decode(answer.Payload) : '') as { handed?: unknown };
    if (!Array.isArray(r?.handed) || !r.handed.every((k) => typeof k === 'string')) throw new Error('hand-off files: an answer without handed');
    return r.handed as string[];
  };
}

/** Reads a plain-string secret (the scaler's two, the retention run's Scalelite secret). */
export async function secret(deps: Pick<ScalerDeps, 'secrets'>, arn: string): Promise<string> {
  const value = (await deps.secrets.send(new GetSecretValueCommand({ SecretId: arn }))).SecretString?.trim();
  if (!value) throw new Error(`secret ${arn} has no string value`);
  return value;
}

/** What started the run, for the log: the schedule, or a slot group's lifecycle event (an extra run, nothing more). */
export function trigger(event: unknown): string {
  const e = event as { 'detail-type'?: string; detail?: { AutoScalingGroupName?: string; EC2InstanceId?: string } } | null;
  if (e && typeof e === 'object' && typeof e['detail-type'] === 'string') return `${e['detail-type']} ${e.detail?.AutoScalingGroupName ?? ''} ${e.detail?.EC2InstanceId ?? ''}`.trim();
  return 'schedule';
}

const summary = (actions: readonly Action[]) => actions.filter((a) => a.kind !== 'PutMetrics').map((a) => `${a.kind}${'slot' in a ? `(${a.slot})` : ''}`).join(' ') || 'nothing to do';

export async function runScaler(event: unknown, remainingMs: () => number, settings: { env: ScalerEnv; params: ScalerParams }, deps: ScalerDeps): Promise<{ actions: number; failed: number }> {
  const { env, params } = settings;
  deps.log(`run: ${trigger(event)}`);
  const [scaleliteSecret, bbbSecret] = await Promise.all([secret(deps, env.SCALELITE_SECRET_ARN), secret(deps, env.BBB_SECRET_ARN)]);
  const probe = probeInvoker(deps.lambda, env.PROBE_FUNCTION);
  const handedOff = params.recordingHoldMin === undefined ? {} : { handedOff: handedOffInvoker(deps.lambda, handoffFilesFunction(env.STAGE), remainingMs) };
  const world = await observe({ ...deps, probe, ...handedOff }, { project: env.PROJECT, stage: env.STAGE, domain: env.DOMAIN, scaleliteSecret, bbbSecret, parallel: PROBE_PARALLEL });
  const now = deps.now();
  const decided = decide(world.observation, params, now, deps.log);
  deps.log(`decided: ${summary(decided)}`);
  // The list first: a failed read or change of it fails the run at the end, but never holds up the steps.
  let own: Partial<OwnHostsResult>;
  try {
    own = await syncOwnHosts(deps, env.OWN_HOSTS_LIST_ID, world.ownHosts);
  } catch (e) {
    own = { error: `own hosts: ${(e as Error).message}` };
  }
  // OwnHostsDrift goes with this run's other metrics; unknown (the list could not be read) it is left out, never 0.
  const actions = own.drift === undefined ? decided : decided.map((a) => (a.kind === 'PutMetrics' ? { ...a, metrics: { ...a.metrics, OwnHostsDrift: own.drift } } : a));
  const result = await act(actions, world, { ...deps, probe, remainingMs }, {
    stage: env.STAGE, domain: env.DOMAIN, scaleliteSecret, bbbSecret, topicArn: env.TOPIC_ARN, hookName: env.HOOK_NAME, launchHookName: env.LAUNCH_HOOK_NAME, namespace: env.METRIC_NAMESPACE,
    ...(params.maintenance?.chatMessage !== undefined ? { chatMessage: params.maintenance.chatMessage } : {}),
  }, now);
  // A failed step fails the run, so that the function's Errors metric and its alarm see it; the next run repairs it.
  const failed = [...(own.error ? [own.error] : []), ...result.failed];
  if (failed.length > 0) throw new Error(`${failed.length} step(s) failed: ${failed.join('; ')}`);
  return { actions: result.done, failed: 0 };
}
