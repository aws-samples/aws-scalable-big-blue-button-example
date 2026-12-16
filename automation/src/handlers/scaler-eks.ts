import { InvokeCommand } from '@aws-sdk/client-lambda';
import { syncOwnHosts } from '../act.ts';
import type { OwnHostsResult } from '../act.ts';
import { actEks } from '../act-eks.ts';
import { decide } from '../decide.ts';
import type { KubeRequest, KubeResponse } from '../kube.ts';
import { observeEks } from '../observe-eks.ts';
import type { Action, ScalerParams } from '../scaler-types.ts';
import { handedOffInvoker, handoffFilesFunction, PROBE_PARALLEL, probeInvoker, scalerSettings, secret, trigger } from './scaler.ts';
import type { ScalerDeps } from './scaler.ts';

/**
 * The scaler of platform eks (landing E07): handler index.scalerEks, outside the VPC like index.scaler, every minute
 * from the schedule. The same decide() and act() as on ECS; observe-eks.ts and act-eks.ts read and change the slot
 * Deployments through the kube function (src/kube.ts, inside the VPC). No Auto Scaling, no EC2 read; EC2 only for the
 * prefix list bbb-<stage>-own-hosts.
 */

export const SCALER_EKS_ENV = {
  STAGE: 'the stage (config file name)',
  DOMAIN: 'config domain: Scalelite at scalelite.<domain>, the hosts at gN-k.bbb.<domain>',
  PROBE_FUNCTION: 'name or ARN of the probe function',
  KUBE_FUNCTION: 'name or ARN of the kube function with KUBE_CALLS=scaler (src/kube.ts)',
  SCALELITE_SECRET_ARN: "ARN of Scalelite's LOADBALANCER_SECRET (a plain string secret)",
  BBB_SECRET_ARN: "ARN of the BigBlueButton hosts' shared secret (a plain string secret)",
  TOPIC_ARN: 'SNS topic for long-meeting reports',
  METRIC_NAMESPACE: 'CloudWatch namespace of the metrics (BBB/Cluster)',
  OWN_HOSTS_LIST_ID: 'id of the customer-managed prefix list bbb-<stage>-own-hosts (pl-...), the only one the scaler changes',
  SCALER_PARAMS: 'JSON: as for index.scaler, plus urgentAgeHours (eks.nodeMaxAgeHours minus scaler.drainNotifyHours)',
} as const;
export type ScalerEksEnv = { readonly [K in keyof typeof SCALER_EKS_ENV]: string };

/** The environment of index.scalerEks; SCALER_PARAMS as index.scaler checks it, and urgentAgeHours a whole number. */
export function scalerEksSettings(env: Readonly<Record<string, string | undefined>>): { env: ScalerEksEnv; params: ScalerParams } {
  const missing = Object.keys(SCALER_EKS_ENV).filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`scaler environment: ${missing.join(', ')} missing`);
  // The checks of index.scaler, with the names it alone needs filled in.
  const { params } = scalerSettings({ ...env, PROJECT: '-', HOOK_NAME: '-', LAUNCH_HOOK_NAME: '-' });
  if (!Number.isInteger(params.urgentAgeHours) || params.urgentAgeHours! < 1) throw new Error('scaler environment: SCALER_PARAMS: urgentAgeHours must be a whole number of hours');
  if (params.maintenance === undefined) throw new Error('scaler environment: SCALER_PARAMS: platform eks needs maintenance');
  return { env: Object.fromEntries(Object.keys(SCALER_EKS_ENV).map((k) => [k, env[k]!])) as ScalerEksEnv, params };
}

/** Calls the kube function synchronously; its error becomes an error here (the run then acts on nothing). */
export function kubeInvoker(lambda: ScalerDeps['lambda'], functionName: string): (request: KubeRequest) => Promise<KubeResponse> {
  return async (request) => {
    const answer = await lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: 'RequestResponse', Payload: new TextEncoder().encode(JSON.stringify(request)) }));
    const payload = answer.Payload ? new TextDecoder().decode(answer.Payload) : '';
    if (answer.FunctionError) {
      let message = answer.FunctionError;
      try {
        message = (JSON.parse(payload) as { errorMessage?: string }).errorMessage ?? message;
      } catch { /* keep the error kind */ }
      throw new Error(`kube ${request.op}: ${message}`);
    }
    return JSON.parse(payload) as KubeResponse;
  };
}

export type ScalerEksDeps = Omit<ScalerDeps, 'autoscaling' | 'elb'> & { readonly elb: ScalerDeps['elb'] };

const summary = (actions: readonly Action[]) => actions.filter((a) => a.kind !== 'PutMetrics').map((a) => `${a.kind}${'slot' in a ? `(${a.slot})` : ''}`).join(' ') || 'nothing to do';

export async function runScalerEks(event: unknown, remainingMs: () => number, settings: { env: ScalerEksEnv; params: ScalerParams }, deps: ScalerEksDeps): Promise<{ actions: number; failed: number }> {
  const { env, params } = settings;
  deps.log(`run: ${trigger(event)}`);
  const [scaleliteSecret, bbbSecret] = await Promise.all([secret(deps, env.SCALELITE_SECRET_ARN), secret(deps, env.BBB_SECRET_ARN)]);
  const probe = probeInvoker(deps.lambda, env.PROBE_FUNCTION);
  const kube = kubeInvoker(deps.lambda, env.KUBE_FUNCTION);
  const handedOff = params.recordingHoldMin === undefined ? {} : { handedOff: handedOffInvoker(deps.lambda, handoffFilesFunction(env.STAGE), remainingMs) };
  const world = await observeEks({ ...deps, probe, kube, ...handedOff }, { project: '-', stage: env.STAGE, domain: env.DOMAIN, scaleliteSecret, bbbSecret, parallel: PROBE_PARALLEL });
  const now = deps.now();
  const decided = decide(world.observation, params, now, deps.log);
  deps.log(`decided: ${summary(decided)}`);
  let own: Partial<OwnHostsResult>;
  try {
    own = await syncOwnHosts(deps, env.OWN_HOSTS_LIST_ID, world.ownHosts);
  } catch (e) {
    own = { error: `own hosts: ${(e as Error).message}` };
  }
  // OwnHostsDrift as on ECS (left out, never 0, when the list could not be read); NodesWithoutExternalIp (landing E12b)
  // from the nodes this run read, whatever the list did.
  const extra = { ...(own.drift === undefined ? {} : { OwnHostsDrift: own.drift }), NodesWithoutExternalIp: world.nodesWithoutExternalIp };
  const actions = decided.map((a) => (a.kind === 'PutMetrics' ? { ...a, metrics: { ...a.metrics, ...extra } } : a));
  const result = await actEks(actions, world, { ...deps, probe, kube, remainingMs }, {
    stage: env.STAGE, domain: env.DOMAIN, scaleliteSecret, bbbSecret, topicArn: env.TOPIC_ARN, namespace: env.METRIC_NAMESPACE,
    ...(params.maintenance?.chatMessage !== undefined ? { chatMessage: params.maintenance.chatMessage } : {}),
  }, now);
  const failed = [...(own.error ? [own.error] : []), ...result.failed];
  if (failed.length > 0) throw new Error(`${failed.length} step(s) failed: ${failed.join('; ')}`);
  return { actions: result.done, failed: 0 };
}
