import fsp from 'node:fs/promises';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { AutoScalingClient } from '@aws-sdk/client-auto-scaling';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { EC2Client } from '@aws-sdk/client-ec2';
import { ECSClient } from '@aws-sdk/client-ecs';
import { ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { IAMClient } from '@aws-sdk/client-iam';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { RDSDataClient } from '@aws-sdk/client-rds-data';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SNSClient } from '@aws-sdk/client-sns';
import { SQSClient } from '@aws-sdk/client-sqs';
import { dbUsersHelper } from './db-users.ts';
import { defaultPresentationHelper } from './default-presentation.ts';
import { generationGuard as guard, generationGuardEks as guardEks } from './generation-guard.ts';
import { greenlightSetup as setup } from './greenlight-setup.ts';
import { k8sApplyHelper } from './k8s-apply.ts';
import { probeConfig, probeHandler } from './handlers/probe.ts';
import { recordingFilesSettings, runRecordingFiles } from './handlers/recording-files.ts';
import { retentionSettings, runRetention } from './handlers/retention.ts';
import type { RetentionDeps } from './handlers/retention.ts';
import { runScaler, scalerSettings } from './handlers/scaler.ts';
import { kubeInvoker, runScalerEks, scalerEksSettings } from './handlers/scaler-eks.ts';
import type { ScalerEksDeps } from './handlers/scaler-eks.ts';
import { kubeSettings, runKube } from './kube.ts';
import type { KubeWorld } from './kube.ts';
import type { ScalerDeps } from './handlers/scaler.ts';
import { lambdaHandler } from './lifecycle.ts';
import { handoffFilesSettings, handoffSettings, runHandoff, runHandoffFiles } from './recording-handoff.ts';
import type { HandoffDeps } from './recording-handoff.ts';
import { smtpPasswordHelper } from './smtp-password.ts';

/**
 * The entry points of the one Lambda zip (dist/automation.zip): handler index.greenlightSetup, index.smtpPassword,
 * index.dbUsers, index.generationGuard, index.defaultPresentation, index.scaler, index.probe, index.retention, index.recordingFiles,
 * index.recordingHandoff, index.handoffFiles, index.k8sApply, index.scalerEks, index.kube and index.generationGuardEks.
 * The SDK clients take the region and the credentials of the function's own role from the Lambda environment.
 */

const log = (line: string) => console.log(line);

export const greenlightSetup = lambdaHandler('greenlight-setup', (request) =>
  setup(request, { ecs: new ECSClient({}), sleep: (ms) => sleep(ms), now: Date.now, log }));

export const smtpPassword = lambdaHandler('smtp-password', (request) =>
  smtpPasswordHelper(request, { iam: new IAMClient({}), secrets: new SecretsManagerClient({}), sleep: (ms) => sleep(ms), now: Date.now, log }));

export const dbUsers = lambdaHandler('db-users', (request) =>
  dbUsersHelper(request, { rds: new RDSDataClient({}), secrets: new SecretsManagerClient({}), sleep: (ms) => sleep(ms), now: Date.now, log }));

export const generationGuard = lambdaHandler('generation-guard', (request) =>
  guard(request, { autoscaling: new AutoScalingClient({}), cloudformation: new CloudFormationClient({}), sleep: (ms) => sleep(ms), now: Date.now, log }));

export const defaultPresentation = lambdaHandler('default-presentation', (request) =>
  defaultPresentationHelper(request, {
    secrets: new SecretsManagerClient({}),
    // Node's web stream is async iterable; the DOM type lib does not say so.
    fetch: async (url, init) => { const r = await fetch(url, init); return { status: r.status, body: r.body as unknown as AsyncIterable<Uint8Array> | null }; },
    sleep: (ms) => sleep(ms), now: Date.now, log,
  }));

// The scaler: handler index.scaler outside the VPC, index.probe inside it. Both read only their environment
// (SCALER_ENV in handlers/scaler.ts, PROBE_ENV in handlers/probe.ts); the clients retry with the SDK's standard mode.
let settings: ReturnType<typeof scalerSettings> | undefined;
let scalerClients: Omit<ScalerDeps, 'now' | 'log'> | undefined;
export const scaler = async (event: unknown, context: { getRemainingTimeInMillis(): number }) => {
  settings ??= scalerSettings(process.env);
  scalerClients ??= {
    autoscaling: new AutoScalingClient({}), elb: new ElasticLoadBalancingV2Client({}), ec2: new EC2Client({}), cloudwatch: new CloudWatchClient({}),
    sns: new SNSClient({}), secrets: new SecretsManagerClient({}), lambda: new LambdaClient({}),
  };
  return runScaler(event, () => context.getRemainingTimeInMillis(), settings, { ...scalerClients, now: Date.now, log });
};
let probeSettings: ReturnType<typeof probeConfig> | undefined;
export const probe = probeHandler(() => (probeSettings ??= probeConfig(process.env)), (url, options, done) => https.request(url, options, done), log);

// The retention run: handler index.retention outside the VPC, once a night; its probe is index.probe with
// PROBE_CALLS=retention. It reads only its environment (RETENTION_ENV in handlers/retention.ts).
let retentionConfig: ReturnType<typeof retentionSettings> | undefined;
let retentionClients: Omit<RetentionDeps, 'now' | 'log'> | undefined;
export const retention = async (event: unknown, context: { getRemainingTimeInMillis(): number }) => {
  retentionConfig ??= retentionSettings(process.env);
  retentionClients ??= { cloudwatch: new CloudWatchClient({}), sns: new SNSClient({}), secrets: new SecretsManagerClient({}), lambda: new LambdaClient({}) };
  return runRetention(event, () => context.getRemainingTimeInMillis(), retentionConfig, { ...retentionClients, now: Date.now, log });
};

// The recording files function: handler index.recordingFiles inside the VPC with the EFS access point
// /recordings/unpublished mounted; no AWS client, no network but NFS. It reads only its environment (RECORDING_FILES_ENV).
let filesConfig: ReturnType<typeof recordingFilesSettings> | undefined;
export const recordingFiles = async (event: unknown, context: { getRemainingTimeInMillis(): number }) => {
  filesConfig ??= recordingFilesSettings(process.env);
  return runRecordingFiles(event, () => context.getRemainingTimeInMillis(), filesConfig, { fs: fsp, now: Date.now, log });
};

// The recording hand-off off the hosts (recording.offHost, landing S1-06c): index.recordingHandoff outside the VPC
// (schedule, queue and task state events; two functions of it since landing S1-06f), index.handoffFiles inside it with the access point /handoff mounted and no
// AWS client. Both read only their environment (RECORDING_HANDOFF_ENV, HANDOFF_FILES_ENV in recording-handoff.ts).
let handoffConfig: ReturnType<typeof handoffSettings> | undefined;
let handoffClients: Omit<HandoffDeps, 'log'> | undefined;
export const recordingHandoff = async (event: unknown) => {
  handoffConfig ??= handoffSettings(process.env);
  handoffClients ??= { ecs: new ECSClient({}), sqs: new SQSClient({}), lambda: new LambdaClient({}), cloudwatch: new CloudWatchClient({}) };
  return runHandoff(event, handoffConfig, { ...handoffClients, log });
};
let handoffFilesConfig: ReturnType<typeof handoffFilesSettings> | undefined;
export const handoffFiles = async (event: unknown) => {
  handoffFilesConfig ??= handoffFilesSettings(process.env);
  return runHandoffFiles(event, handoffFilesConfig, { fs: fsp, now: Date.now, log });
};

// The applier of platform eks (landing E04): index.k8sApply inside the VPC, the Kubernetes API's private endpoint its
// only peer besides the CloudFormation answer; no AWS client, the bearer of each request is signed with the role's
// credentials from the Lambda environment.
export const k8sApply = lambdaHandler('k8s-apply', (request) =>
  k8sApplyHelper(request, {
    credentials: async () => ({ accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '', secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '', sessionToken: process.env.AWS_SESSION_TOKEN }),
    sleep: (ms) => sleep(ms), now: Date.now, log, error: (line) => console.error(line),
  }));

// Platform eks (landing E07): the scaler index.scalerEks outside the VPC, the kube function index.kube inside it (the
// Kubernetes API's private endpoint its only peer besides S3), and the generation guard index.generationGuardEks, which
// reads the slot Deployments through a kube function with KUBE_CALLS=guard.
let eksSettings: ReturnType<typeof scalerEksSettings> | undefined;
let eksClients: Omit<ScalerEksDeps, 'now' | 'log'> | undefined;
export const scalerEks = async (event: unknown, context: { getRemainingTimeInMillis(): number }) => {
  eksSettings ??= scalerEksSettings(process.env);
  eksClients ??= {
    elb: new ElasticLoadBalancingV2Client({}), ec2: new EC2Client({}), cloudwatch: new CloudWatchClient({}),
    sns: new SNSClient({}), secrets: new SecretsManagerClient({}), lambda: new LambdaClient({}),
  };
  return runScalerEks(event, () => context.getRemainingTimeInMillis(), eksSettings, { ...eksClients, now: Date.now, log });
};
let kubeEnv: ReturnType<typeof kubeSettings> | undefined;
export const kube = async (event: unknown) => {
  kubeEnv ??= kubeSettings(process.env);
  return runKube(event, kubeEnv, {
    credentials: async () => ({ accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '', secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '', sessionToken: process.env.AWS_SESSION_TOKEN }),
    region: process.env.AWS_REGION ?? '', log,
  });
};
export const generationGuardEks = lambdaHandler('generation-guard', (request) => {
  const lambda = new LambdaClient({});
  return guardEks(request, { kube: (name) => () => kubeInvoker(lambda, name)({ op: 'read' }) as Promise<KubeWorld>, cloudformation: new CloudFormationClient({}), sleep: (ms) => sleep(ms), now: Date.now, log });
});

// The scaler's decision core (pure, no AWS client).
export { classify, decide, minimumHosts } from './decide.ts';
export type { SlotState } from './decide.ts';
export { scalerParams } from './scaler-types.ts';
export type { Action, Observation, ScalerConfig, ScalerParams, SlotObservation } from './scaler-types.ts';
