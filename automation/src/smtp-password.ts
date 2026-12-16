import { createHash, createHmac } from 'node:crypto';
import { CreateAccessKeyCommand, DeleteAccessKeyCommand, ListAccessKeysCommand, NoSuchEntityException } from '@aws-sdk/client-iam';
import type { IAMClient } from '@aws-sdk/client-iam';
import { GetSecretValueCommand, PutSecretValueCommand, ResourceNotFoundException } from '@aws-sdk/client-secrets-manager';
import type { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { UNTIL_DEADLINE_MS, untilAllowed } from './iam-wait.ts';
import type { Waiting } from './iam-wait.ts';
import { errorText, NOT_CREATED, redacted, text } from './lifecycle.ts';
import type { Request, Result } from './lifecycle.ts';

/**
 * Deploy helper smtp-password (CDK app and Terraform form; the provider's attribute ses_smtp_password_v4 of
 * aws_iam_access_key would put the password into the Terraform state, so Terraform calls this helper as well):
 * makes an IAM access key for the dedicated SES sending user, derives the SES SMTP password from its secret key and
 * writes only the SMTP user name (the access key id) and that password into the secret. The secret access key itself
 * is never stored, logged or returned.
 *
 * Properties: UserName (the sending user), SecretId (the secret's ARN), Region (where the SMTP endpoint is).
 * Create and update: when the secret already names a key the user still has, nothing changes (a repeated run makes
 *   no second key). Otherwise every key of the user is removed first (none is in use: the secret names none of them),
 *   then a new one is made. The physical id is the access key id, so a new key means a new id.
 * Delete: of the resource's current key (the one the secret names, or none was stored): every key of the user, so that
 *   CloudFormation can delete the user. Of an earlier key, after an update made a new one: only that key.
 * Data CredentialsVersion: a hash of the access key id; a service that reads the secret only at start puts it into its
 *   task definition and so restarts when the key changes.
 * Every call IAM refuses is repeated until IAM has applied the helper role's policy (src/iam-wait.ts), up to
 * UNTIL_DEADLINE_MS after its first refusal. Its log lines and a failure never hold the new key's secret or password.
 */

const DATE = '11111111';
const SERVICE = 'ses';
const TERMINAL = 'aws4_request';
const MESSAGE = 'SendRawEmail';
const VERSION = 0x04;

/** The SES SMTP password of a secret access key for one region (SES developer guide, smtp-credentials). */
export function deriveSmtpPassword(secretAccessKey: string, region: string): string {
  let signature = createHmac('sha256', `AWS4${secretAccessKey}`).update(DATE).digest();
  for (const part of [region, SERVICE, TERMINAL, MESSAGE]) signature = createHmac('sha256', signature).update(part).digest();
  return Buffer.concat([Buffer.from([VERSION]), signature]).toString('base64');
}

/** Long-term IAM access key ids start with AKIA. */
const ACCESS_KEY_ID = /^AKIA[A-Z0-9]{16}$/;

export const credentialsVersion = (accessKeyId: string): string => createHash('sha256').update(accessKeyId).digest('hex').slice(0, 16);

export interface SmtpDeps extends Waiting {
  readonly iam: Pick<IAMClient, 'send'>;
  readonly secrets: Pick<SecretsManagerClient, 'send'>;
}

/** The name of each call, written out: the bundle renames the classes (PutSecretValueCommand4), so no class name is used. */
const CALLS: readonly [Function, string][] = [
  [GetSecretValueCommand, 'GetSecretValue'], [PutSecretValueCommand, 'PutSecretValue'],
  [ListAccessKeysCommand, 'ListAccessKeys'], [DeleteAccessKeyCommand, 'DeleteAccessKey'], [CreateAccessKeyCommand, 'CreateAccessKey'],
];
export const callName = (command: unknown): string => CALLS.find(([type]) => command instanceof type)?.[1] ?? 'AWS call';

/** The clients of `deps`, each call repeated while IAM refuses it (src/iam-wait.ts), the log cleaned of `hidden`. */
function patient(deps: SmtpDeps, deadline: number, hidden: readonly string[]): SmtpDeps {
  const iam = deps.iam.send.bind(deps.iam) as (command: unknown) => Promise<unknown>;
  const secrets = deps.secrets.send.bind(deps.secrets) as (command: unknown) => Promise<unknown>;
  const bound = { deadline, waitMs: UNTIL_DEADLINE_MS };
  const waiting = { ...deps, log: (line: string) => deps.log(redacted(line, hidden)) };
  return {
    ...deps,
    iam: { send: ((command: unknown) => untilAllowed(callName(command), () => iam(command), bound, waiting)) as SmtpDeps['iam']['send'] },
    secrets: { send: ((command: unknown) => untilAllowed(callName(command), () => secrets(command), bound, waiting)) as SmtpDeps['secrets']['send'] },
  };
}

/** The access key id the secret names, if it holds one. */
async function storedUser(deps: SmtpDeps, secretId: string): Promise<string | undefined> {
  try {
    const { SecretString } = await deps.secrets.send(new GetSecretValueCommand({ SecretId: secretId }));
    const username = (JSON.parse(SecretString ?? '{}') as { username?: unknown }).username;
    return typeof username === 'string' && ACCESS_KEY_ID.test(username) ? username : undefined;
  } catch (e) {
    // A secret without a value yet, or one that holds the deploy's placeholder: nothing stored.
    if (e instanceof ResourceNotFoundException || e instanceof SyntaxError) return undefined;
    throw e;
  }
}

async function keysOf(deps: SmtpDeps, userName: string): Promise<string[]> {
  // shortcut: one page; IAM allows at most two access keys per user.
  const { AccessKeyMetadata } = await deps.iam.send(new ListAccessKeysCommand({ UserName: userName }));
  return (AccessKeyMetadata ?? []).map((k) => k.AccessKeyId).filter((id): id is string => typeof id === 'string');
}

async function deleteKey(deps: SmtpDeps, userName: string, accessKeyId: string): Promise<void> {
  try {
    await deps.iam.send(new DeleteAccessKeyCommand({ UserName: userName, AccessKeyId: accessKeyId }));
    deps.log(`deleted access key ${accessKeyId} of ${userName}`);
  } catch (e) {
    if (!(e instanceof NoSuchEntityException)) throw e;
    deps.log(`access key ${accessKeyId} of ${userName} was already gone`);
  }
}

const result = (accessKeyId: string): Result => ({ physicalId: accessKeyId, data: { CredentialsVersion: credentialsVersion(accessKeyId) } });

export async function smtpPasswordHelper(request: Request, given: SmtpDeps): Promise<Result> {
  const hidden: string[] = [];
  try {
    return await run(request, patient(given, request.deadline, hidden), hidden);
  } catch (e) {
    const message = e instanceof Error && e.name === 'Error' ? e.message : errorText(e);
    if (!hidden.some((s) => message.includes(s))) throw e;
    throw new Error(redacted(message, hidden));
  }
}

async function run(request: Request, deps: SmtpDeps, hidden: string[]): Promise<Result> {
  const p = request.properties;
  const userName = text(p, 'UserName');
  const secretId = text(p, 'SecretId');
  const stored = await storedUser(deps, secretId);
  const keys = await keysOf(deps, userName);

  if (request.action === 'delete') {
    const id = request.physicalId;
    const current = id === undefined || !ACCESS_KEY_ID.test(id) || id === stored;
    for (const key of current ? keys : keys.filter((k) => k === id)) await deleteKey(deps, userName, key);
    return { physicalId: id ?? NOT_CREATED };
  }

  const region = text(p, 'Region');
  if (stored !== undefined && keys.includes(stored)) {
    deps.log(`the secret names access key ${stored}, which ${userName} still has: unchanged`);
    return result(stored);
  }
  for (const key of keys) await deleteKey(deps, userName, key);
  const { AccessKey } = await deps.iam.send(new CreateAccessKeyCommand({ UserName: userName }));
  if (!AccessKey?.AccessKeyId || !AccessKey.SecretAccessKey) throw new Error(`CreateAccessKey for ${userName} returned no key`);
  const password = deriveSmtpPassword(AccessKey.SecretAccessKey, region);
  hidden.push(AccessKey.SecretAccessKey, password);
  await deps.secrets.send(new PutSecretValueCommand({ SecretId: secretId, SecretString: JSON.stringify({ username: AccessKey.AccessKeyId, password }) }));
  deps.log(`made access key ${AccessKey.AccessKeyId} for ${userName} and stored its SMTP password for ${region}`);
  return result(AccessKey.AccessKeyId);
}
