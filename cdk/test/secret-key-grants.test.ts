import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig, parseConfig } from '../lib/config';
import { loadGenerationsLock } from '../lib/generation-lock';
import { loadImageLock } from '../lib/upstream-image';

/**
 * Every role that may read a secret the stage key encrypts may also decrypt it with that
 * key. In a proof run every ECS execution role had secretsmanager:GetSecretValue and no kms: action, so no task with a secret
 * started ("Access to KMS is not allowed"); jest, cdk-nag and checkov did not see it. Checked on every template of every
 * stack, for the example, the example without dockerHubCredentialArn and two generations side by side.
 * owner-order: 2026-11-15
 */

const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });
type Raw = Record<string, any>;

const VARIANTS: Record<string, (raw: Raw) => void> = {
  example: () => undefined,
  'without dockerHubCredentialArn': (r) => { delete r.dockerHubCredentialArn; },
  'two generations': (r) => { r.bbb.generation = 'g2'; r.bbb.retiring = [{ generation: 'g1', recording: true }]; },
};

/** g2 runs the host image set of g1 (a generation needs a set in the lock); its roles are its own. */
const BASE_LOCK = loadImageLock();
const IMAGE_LOCK = { ...BASE_LOCK, generations: { ...BASE_LOCK.generations, g2: BASE_LOCK.generations.g1 } };

function templates(change: (raw: Raw) => void) {
  const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));
  change(raw);
  const config = parseConfig(stage, raw, [...Object.keys(loadGenerationsLock()), 'g2']);
  const stacks = buildApp(newApp(), config, { imageLock: IMAGE_LOCK });
  return { config, templates: Object.fromEntries(Object.values(stacks).map((s) => [s.stackName, Template.fromStack(s).toJSON()])) as Record<string, any> };
}

const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
/** The logical id without CDK's hash suffix, for readable expectations. */
const named = (id: string) => id.replace(/[0-9A-F]{8}$/, '');

/**
 * What a policy grants and the container definitions ask for, across all templates: an imported value is followed to
 * the resource of the stack that exports it, so that "Data/Key.Arn" means the stage key wherever it appears.
 */
function analyse(all: Record<string, any>, region: string) {
  const exports = new Map<string, [string, unknown]>();
  for (const [stack, t] of Object.entries(all)) {
    for (const o of Object.values<any>(t.Outputs ?? {})) if (o.Export) exports.set(o.Export.Name, [stack, o.Value]);
  }
  const resolve = (stack: string, v: any): string => {
    if (typeof v === 'string') return `literal:${v}`;
    if (v?.['Fn::ImportValue']) {
      const target = exports.get(v['Fn::ImportValue']);
      return target ? resolve(target[0], target[1]) : `import:${v['Fn::ImportValue']}`;
    }
    if (v?.Ref) return `${stack}/${v.Ref}`;
    if (v?.['Fn::GetAtt']) return `${stack}/${v['Fn::GetAtt'][0]}.${v['Fn::GetAtt'][1]}`;
    return JSON.stringify(v);
  };
  const [dataStack, data] = Object.entries(all).find(([name]) => name.endsWith('-Data'))!;
  const keys = Object.entries<any>(data.Resources).filter(([, r]) => r.Type === 'AWS::KMS::Key').map(([id]) => `${dataStack}/${id}.Arn`);
  expect(keys).toHaveLength(1);
  const stageKey = keys[0];

  // The secrets the stage key encrypts: Secrets Manager secrets with that KmsKeyId, and the RDS-managed admin secret.
  const stageSecrets = new Set<string>();
  for (const [stack, t] of Object.entries(all)) {
    for (const [id, r] of Object.entries<any>(t.Resources)) {
      if (r.Type === 'AWS::SecretsManager::Secret' && resolve(stack, r.Properties.KmsKeyId) === stageKey) stageSecrets.add(`${stack}/${id}`);
      if (r.Type === 'AWS::RDS::DBCluster' && resolve(stack, r.Properties.MasterUserSecret?.KmsKeyId) === stageKey) stageSecrets.add(`${stack}/${id}.MasterUserSecret.SecretArn`);
    }
  }

  // Every Allow statement of every identity policy, by role: AWS::IAM::Policy and a role's inline policies.
  const statements = new Map<string, { stack: string; s: any }[]>();
  const add = (role: string, stack: string, doc: any) => {
    for (const s of list<any>(doc.Statement)) if (s.Effect === 'Allow') statements.set(role, [...(statements.get(role) ?? []), { stack, s }]);
  };
  for (const [stack, t] of Object.entries(all)) {
    for (const [id, r] of Object.entries<any>(t.Resources)) {
      if (r.Type === 'AWS::IAM::Policy') for (const role of list<any>(r.Properties.Roles)) add(resolve(stack, role), stack, r.Properties.PolicyDocument);
      if (r.Type === 'AWS::IAM::Role') for (const p of list<any>(r.Properties.Policies)) add(`${stack}/${id}`, stack, p.PolicyDocument);
    }
  }

  const allows = (s: any, action: string) => list<string>(s.Action).includes(action);
  const reads = (role: string) => (statements.get(role) ?? []).filter(({ s }) => allows(s, 'secretsmanager:GetSecretValue'))
    .flatMap(({ stack, s }) => list(s.Resource).map((r) => resolve(stack, r)));
  /** kms:Decrypt on the stage key for this secret: only through Secrets Manager, and for this secret if the statement names secrets. */
  const decrypts = (role: string, secret: string) => (statements.get(role) ?? []).some(({ stack, s }) => {
    if (!allows(s, 'kms:Decrypt') || !list(s.Resource).some((r) => resolve(stack, r) === stageKey)) return false;
    const { StringEquals = {}, ...other } = s.Condition ?? {};
    const { 'kms:ViaService': via, 'kms:EncryptionContext:SecretARN': arns, ...unknown } = StringEquals;
    if (Object.keys(other).length > 0 || Object.keys(unknown).length > 0) return false;
    if (via !== `secretsmanager.${region}.amazonaws.com`) return false;
    return arns === undefined || list(arns).some((a) => resolve(stack, a) === secret);
  });

  const problems: string[] = [];
  const readers = new Set<string>();
  const check = (role: string, secret: string, what: string) => {
    if (!stageSecrets.has(secret)) {
      // A secret of the owner (dockerHubCredentialArn) is a literal ARN; anything else must be known here.
      if (!secret.startsWith('literal:')) problems.push(`${what}: ${secret} is no secret this test knows`);
      return;
    }
    readers.add(named(role.split('/')[1]));
    if (!decrypts(role, secret)) problems.push(`${what}: ${role} may read ${secret} but not decrypt it with the stage key`);
  };

  // 1. Every policy statement that allows GetSecretValue on a stage secret has a matching kms:Decrypt for its role.
  for (const role of statements.keys()) for (const secret of reads(role)) check(role, secret, 'policy');

  // 2. Every secret of every container definition: its execution role reads it and may decrypt it.
  for (const [stack, t] of Object.entries(all)) {
    for (const [id, r] of Object.entries<any>(t.Resources)) {
      if (r.Type !== 'AWS::ECS::TaskDefinition') continue;
      const role = resolve(stack, r.Properties.ExecutionRoleArn).replace(/\.Arn$/, '');
      for (const c of r.Properties.ContainerDefinitions) {
        const valueFroms = [...list<any>(c.Secrets).map((x) => x.ValueFrom), ...(c.RepositoryCredentials ? [c.RepositoryCredentials.CredentialsParameter] : [])];
        for (const valueFrom of valueFroms) {
          // A JSON field: Fn::Join of the secret's ARN and ":<field>::".
          const base = valueFrom?.['Fn::Join'] ? valueFrom['Fn::Join'][1][0] : valueFrom;
          const secret = resolve(stack, base);
          const what = `container ${c.Name} of ${named(id)}`;
          if (stageSecrets.has(secret) && !reads(role).includes(secret)) problems.push(`${what}: ${role} may not read ${secret}`);
          check(role, secret, what);
        }
      }
    }
  }
  return { problems, readers: [...readers].sort(), stageSecrets };
}

const FRONTEND = ['DbUsersHelperRole', 'SmtpHelperRole', 'greenlightExecutionRole', 'greenlightsetupExecutionRole', 'scaleliteapiExecutionRole', 'scalelitepollerExecutionRole', 'scaleliterecordingimporterExecutionRole'];
const SCALER = ['RetentionRole', 'ScalerRole'];
const generation = (g: string) => [`Generation${g}RolesbaseExecutionRole`, `Generation${g}RolesmeetExecutionRole`];

describe('secret-key-grants', () => {
  test.each(Object.keys(VARIANTS))('%s: every role that reads a stage secret may decrypt it with the stage key', (variant) => {
    const { config, templates: all } = templates(VARIANTS[variant]);
    const { problems, readers } = analyse(all, config.region);
    expect(problems).toEqual([]);
    const slots = variant === 'two generations' ? [...generation('g1'), ...generation('g2')] : generation('g1');
    expect(readers).toEqual([...FRONTEND, ...SCALER, ...slots, 'TurnExecutionRole', 'DefaultPresentationHelperRole'].sort());
  }, 120_000);

  test('the stage key encrypts every secret of the deployment', () => {
    const { templates: all } = templates(VARIANTS.example);
    const { stageSecrets } = analyse(all, 'eu-central-1');
    const secrets = Object.values(all).flatMap((t: any) => Object.values<any>(t.Resources).filter((r) => r.Type === 'AWS::SecretsManager::Secret'));
    // Every Secrets Manager secret, and the admin secret of Aurora.
    expect(stageSecrets.size).toBe(secrets.length + 1);
  }, 120_000);
});
