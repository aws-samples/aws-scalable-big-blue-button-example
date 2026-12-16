import * as fs from 'node:fs';
import * as path from 'node:path';
import Ajv2020 from 'ajv/dist/2020';

/**
 * The deployment a load test aims at: acceptance/config/<target>.json, schema version 2
 * (acceptance/config/schema.json), the target file of the acceptance suite. It names addresses, secret ARNs and
 * security group ids only, never a stack of this app, so that the generator serves a stage of the CDK app, of the
 * Terraform form or of another platform alike. A file without schemaVersion is version 1 (L1) and is converted first.
 * acceptance/src/core/target.ts makes the same conversion and the same further checks; the generator also needs aws, a
 * Greenlight administrator by secret ARN, network.admit and load.maxTasks. This is what the stack reads.
 */
export interface LoadtestTarget {
  readonly name: string;
  readonly account: string;
  readonly region: string;
  readonly platform?: 'ecs' | 'eks';
  readonly origin: string;
  readonly bbbApi: string;
  readonly secrets: { readonly greenlightAdminSecretArn: string; readonly kmsKeyArn?: string };
  readonly admit: readonly { readonly securityGroupId: string; readonly protocol: 'tcp' | 'udp'; readonly fromPort: number; readonly toPort: number; readonly description: string }[];
  readonly maxTasks: number;
  /** network.mustBeClosed: NEG-1 probes them; the outsider group lets their TCP ports out. */
  readonly mustBeClosed: readonly { readonly host: string; readonly port: number }[];
}

export const TARGET_DIR = path.join(__dirname, '..', '..', 'acceptance', 'config');
const NAME = /^[a-z][a-z0-9-]{0,19}$/;
const NAME_RULE = 'target name must be lower-case letters, digits and hyphens, starting with a letter, at most 20 characters';
const validate = new Ajv2020({ allErrors: true, strict: true }).compile(JSON.parse(fs.readFileSync(path.join(TARGET_DIR, 'schema.json'), 'utf8')));

export class TargetError extends Error {}

/** Version 1 (L1): a flat file with origin, bbbApi, secrets, admit, hostFilter, maxTasks. */
export function convertV1(v1: Record<string, any>): Record<string, unknown> {
  const s = v1.secrets ?? {};
  return {
    schemaVersion: 2,
    ...(v1.platform ? { platform: v1.platform } : {}),
    greenlight: { url: v1.origin, admin: { secretArn: s.greenlightAdminSecretArn } },
    bbbApi: { url: v1.bbbApi, ...(s.bbbApiSecretArn ? { secret: { secretArn: s.bbbApiSecretArn } } : {}) },
    aws: { account: v1.account, region: v1.region, ...(s.kmsKeyArn ? { kmsKeyArn: s.kmsKeyArn } : {}) },
    ...(v1.admit ? { network: { admit: v1.admit } } : {}),
    ...(v1.hostFilter ? { hosts: { ec2Filter: v1.hostFilter } } : {}),
    ...('maxTasks' in v1 ? { load: { maxTasks: v1.maxTasks } } : {}),
  };
}

const V1_KEYS = ['account', 'region', 'platform', 'origin', 'bbbApi', 'secrets', 'admit', 'hostFilter', 'maxTasks'];
const V1_SECRETS = ['bbbApiSecretArn', 'greenlightAdminSecretArn', 'kmsKeyArn'];

/** Version 1 was strict (L1's schema): a key the conversion would drop is refused instead. */
export function v1Problems(v1: Record<string, any>): string[] {
  const secrets = v1.secrets && typeof v1.secrets === 'object' ? Object.keys(v1.secrets) : [];
  return [...Object.keys(v1).filter((k) => !V1_KEYS.includes(k)).map((k) => `version 1 key ${k} is not known`), ...secrets.filter((k) => !V1_SECRETS.includes(k)).map((k) => `version 1 key secrets.${k} is not known`)];
}

/** Checks the parsed content of a target file; throws one TargetError that lists every problem. */
export function parseTarget(name: string, raw: unknown): LoadtestTarget {
  const errors: string[] = [];
  if (!NAME.test(name)) errors.push(NAME_RULE);
  const converted = !!raw && typeof raw === 'object' && !('schemaVersion' in raw);
  if (converted) errors.push(...v1Problems(raw as Record<string, any>));
  const data = converted ? convertV1(raw as Record<string, any>) : raw;
  let flat: LoadtestTarget | undefined;
  if (!validate(data)) {
    errors.push(...(validate.errors ?? []).map((e) => `${e.instancePath || 'target'} ${e.message}${e.params && 'additionalProperty' in e.params ? `: ${e.params.additionalProperty}` : ''}`));
  } else {
    const t = data as Record<string, any>;
    const admit: LoadtestTarget['admit'] = t.network?.admit ?? [];
    admit.forEach((a, i) => {
      if (a.toPort < a.fromPort) errors.push(`network.admit[${i}].toPort must not be below fromPort`);
      // Each entry is one rule that costs maxTasks of its group's 60; two on one group are refused.
      if (admit.findIndex((b) => b.securityGroupId === a.securityGroupId) < i) errors.push(`network.admit[${i}].securityGroupId ${a.securityGroupId} is admitted twice; one entry per group`);
    });
    const adminArn: string | undefined = t.greenlight.admin.secretArn;
    if (!t.aws) errors.push('the generator needs aws (account and region)');
    if (!adminArn) errors.push('the generator needs greenlight.admin.secretArn (its tasks read the administrator as ECS secrets)');
    if (!admit.length) errors.push('the generator needs network.admit');
    if (!t.load) errors.push('the generator needs load.maxTasks');
    for (const [where, arn] of [['greenlight.admin', adminArn], ['bbbApi.secret', t.bbbApi.secret?.secretArn]] as [string, string | undefined][]) {
      if (!arn || !t.aws) continue;
      const [, , , region, account] = arn.split(':');
      if (region !== t.aws.region || account !== t.aws.account) errors.push(`${where}.secretArn must be in account ${t.aws.account} and region ${t.aws.region}`);
    }
    if (!errors.length) {
      flat = {
        name,
        account: t.aws.account,
        region: t.aws.region,
        platform: t.platform,
        origin: t.greenlight.url,
        bbbApi: t.bbbApi.url,
        secrets: { greenlightAdminSecretArn: adminArn as string, ...(t.aws.kmsKeyArn ? { kmsKeyArn: t.aws.kmsKeyArn } : {}) },
        admit,
        maxTasks: t.load.maxTasks,
        mustBeClosed: t.network?.mustBeClosed ?? [],
      };
    }
  }
  if (errors.length || !flat) throw new TargetError(`acceptance/config/${name}.json is invalid${converted ? ' (read as version 1 and converted)' : ''}:\n  - ${errors.join('\n  - ')}`);
  return flat;
}

/** Reads acceptance/config/<name>.json; `name` is the value of `-c target=<name>`. */
export function loadTarget(name: unknown, dir = TARGET_DIR): LoadtestTarget {
  if (typeof name !== 'string' || name === '' || name === 'schema') {
    throw new TargetError('No target chosen: pass -c target=<name> to use acceptance/config/<name>.json (for example -c target=example).');
  }
  // The name is checked before the file is read: a name like ../../package must not reach outside config/.
  if (!NAME.test(name)) throw new TargetError(`-c target=${JSON.stringify(name).slice(0, 40)}: ${NAME_RULE}`);
  const file = path.join(dir, `${name}.json`);
  if (!fs.existsSync(file)) throw new TargetError(`acceptance/config/${name}.json does not exist. Copy acceptance/config/example.json and fill in the values of your deployment.`);
  return parseTarget(name, JSON.parse(fs.readFileSync(file, 'utf8')));
}
