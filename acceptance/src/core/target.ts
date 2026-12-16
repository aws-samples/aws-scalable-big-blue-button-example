// The deployment under test: acceptance/config/<target>.json, schema version 2 (config/schema.json). A file without
// schemaVersion is version 1 (L1's load generator format) and is converted first. The generator app's loader
// (cdk/lib/loadtest-target.ts) makes the same conversion and the same further checks; config/schema.json is the one
// schema for both.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';

export type SecretRef = { secretArn: string } | { env: string };
export type AdminRef = { secretArn: string } | { emailEnv: string; passwordEnv: string };

export interface Admit {
  securityGroupId: string;
  protocol: 'tcp' | 'udp';
  fromPort: number;
  toPort: number;
  description: string;
}

export interface Target {
  name: string;
  schemaVersion: 2;
  platform?: 'ecs' | 'eks';
  greenlight: { url: string; admin: AdminRef };
  bbbApi: { url: string; secret?: SecretRef };
  aws?: { account: string; region: string; kmsKeyArn?: string };
  features?: { recording?: boolean; recordingDefault?: 'unpublished' | 'published' | 'protected'; breakout?: boolean; sharedNotes?: boolean; mail?: boolean; officeConversion?: boolean };
  network?: { admit?: Admit[]; mustBeClosed?: { host: string; port: number }[] };
  hosts?: { ec2Filter?: { name: string; values: string[] }[]; ecsClusters?: string[]; mayScaleToZero?: string[] };
  scaling?: { seatsPerHost?: number; reserveSeats?: number; startTimeoutMin?: number; minHosts?: number; stage?: string };
  observability?: { alarmPrefix?: string; alarmCount?: number; dashboard?: string };
  load?: { maxTasks: number };
}

export const CONFIG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'config');
const NAME = /^[a-z][a-z0-9-]{0,19}$/;
const NAME_RULE = 'target name must be lower-case letters, digits and hyphens, starting with a letter, at most 20 characters';
let validate: ReturnType<Ajv2020['compile']> | undefined;

export class TargetError extends Error {}

/** Pure: how many ARNs do not name `account` in their account field (arn:partition:service:region:account:...). An
 * ARN without an account field, or no ARN at all, counts as foreign: it proves nothing about the account. */
export const foreignArns = (arns: (string | undefined)[], account: string): number => arns.filter((a) => (a ?? '').split(':')[4] !== account).length;

/** Version 1 (L1): a flat file with origin, bbbApi, secrets, admit, hostFilter, maxTasks. */
export function convertV1(v1: Record<string, any>): Record<string, unknown> {
  const s = v1.secrets ?? {};
  const out: Record<string, unknown> = {
    schemaVersion: 2,
    ...(v1.platform ? { platform: v1.platform } : {}),
    greenlight: { url: v1.origin, admin: { secretArn: s.greenlightAdminSecretArn } },
    bbbApi: { url: v1.bbbApi, ...(s.bbbApiSecretArn ? { secret: { secretArn: s.bbbApiSecretArn } } : {}) },
    aws: { account: v1.account, region: v1.region, ...(s.kmsKeyArn ? { kmsKeyArn: s.kmsKeyArn } : {}) },
    ...(v1.admit ? { network: { admit: v1.admit } } : {}),
    ...(v1.hostFilter ? { hosts: { ec2Filter: v1.hostFilter } } : {}),
    ...('maxTasks' in v1 ? { load: { maxTasks: v1.maxTasks } } : {}),
  };
  return out;
}

const V1_KEYS = ['account', 'region', 'platform', 'origin', 'bbbApi', 'secrets', 'admit', 'hostFilter', 'maxTasks'];
const V1_SECRETS = ['bbbApiSecretArn', 'greenlightAdminSecretArn', 'kmsKeyArn'];

/** Version 1 was strict (L1's schema): a key the conversion would drop is refused instead. */
export function v1Problems(v1: Record<string, any>): string[] {
  const secrets = v1.secrets && typeof v1.secrets === 'object' ? Object.keys(v1.secrets) : [];
  return [...Object.keys(v1).filter((k) => !V1_KEYS.includes(k)).map((k) => `version 1 key ${k} is not known`), ...secrets.filter((k) => !V1_SECRETS.includes(k)).map((k) => `version 1 key secrets.${k} is not known`)];
}

/** Checks a parsed target file (converting version 1); throws one TargetError that lists every problem. */
export function parseTarget(name: string, raw: unknown): { target: Target; converted: boolean } {
  const errors: string[] = [];
  if (!NAME.test(name)) errors.push(NAME_RULE);
  const converted = !!raw && typeof raw === 'object' && !('schemaVersion' in raw);
  if (converted) errors.push(...v1Problems(raw as Record<string, any>));
  const data = converted ? convertV1(raw as Record<string, any>) : raw;
  validate ??= new Ajv2020({ allErrors: true, strict: true }).compile(JSON.parse(readFileSync(join(CONFIG_DIR, 'schema.json'), 'utf8')));
  if (!validate(data)) {
    errors.push(...(validate.errors ?? []).map((e) => `${e.instancePath || 'target'} ${e.message}${e.params && 'additionalProperty' in e.params ? `: ${e.params.additionalProperty}` : ''}`));
  } else {
    const t = data as Omit<Target, 'name'>;
    const admit = t.network?.admit ?? [];
    admit.forEach((a, i) => {
      if (a.toPort < a.fromPort) errors.push(`network.admit[${i}].toPort must not be below fromPort`);
      if (admit.findIndex((b) => b.securityGroupId === a.securityGroupId) < i) errors.push(`network.admit[${i}].securityGroupId ${a.securityGroupId} is admitted twice; one entry per group`);
    });
    const arns = [['greenlight.admin', (t.greenlight.admin as { secretArn?: string }).secretArn], ['bbbApi.secret', (t.bbbApi.secret as { secretArn?: string } | undefined)?.secretArn]] as const;
    for (const [where, arn] of arns) {
      if (!arn) continue;
      if (!t.aws) errors.push(`${where} names a secret ARN, so aws (account and region) is needed`);
      else {
        const [, , , region, account] = arn.split(':');
        if (region !== t.aws.region || account !== t.aws.account) errors.push(`${where}.secretArn must be in account ${t.aws.account} and region ${t.aws.region}`);
      }
    }
  }
  if (errors.length) throw new TargetError(`acceptance/config/${name}.json is invalid${converted ? ' (read as version 1 and converted)' : ''}:\n  - ${errors.join('\n  - ')}`);
  return { target: { name, ...(data as Omit<Target, 'name'>) }, converted };
}

export function loadTarget(name: string, dir = CONFIG_DIR): { target: Target; converted: boolean } {
  if (!name || name === 'schema') throw new TargetError('no target: pass --target <name> for acceptance/config/<name>.json');
  // The name is checked before the file is read: a name like ../../package must not reach outside config/.
  if (!NAME.test(name)) throw new TargetError(`--target ${JSON.stringify(name).slice(0, 40)}: ${NAME_RULE}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'));
  } catch (e) {
    throw new TargetError(`acceptance/config/${name}.json cannot be read: ${(e as Error).message.split('\n')[0]}. Copy config/example.json and fill in your deployment.`);
  }
  return parseTarget(name, raw);
}
