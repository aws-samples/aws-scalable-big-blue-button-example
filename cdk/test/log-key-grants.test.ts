import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig, parseConfig } from '../lib/config';
import { loadGenerationsLock } from '../lib/generation-lock';
import { loadImageLock } from '../lib/upstream-image';

/**
 * 51 AccessDenied kms:GenerateDataKey on the stage key for 17 writers of encrypted log
 * groups, through logs.amazonaws.com (task execution roles, function roles), vpc-flow-logs.amazonaws.com (the flow
 * log's role) and ecs.amazonaws.com (AWSServiceRoleForECS, Container Insights). CloudWatch Logs asks KMS with the
 * writer's identity as well; the key policy named only the service. Checked on every template of every stack: every
 * writer of a log group the stage key encrypts has the key through CloudWatch Logs and nothing wider, and the table
 * names every writer, so that a writer without the grant and a grant without a writer both fail.
 * owner-order: 2026-11-15
 */

const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });
type Raw = Record<string, any>;
const VARIANTS: Record<string, (raw: Raw) => void> = {
  example: () => undefined,
  'two generations': (r) => { r.bbb.generation = 'g2'; r.bbb.retiring = [{ generation: 'g1', recording: true }]; },
};
const BASE_LOCK = loadImageLock();
const IMAGE_LOCK = { ...BASE_LOCK, generations: { ...BASE_LOCK.generations, g2: BASE_LOCK.generations.g1 } };

function templates(change: (raw: Raw) => void) {
  const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));
  change(raw);
  const config = parseConfig(stage, raw, [...Object.keys(loadGenerationsLock()), 'g2']);
  const stacks = buildApp(newApp(), config, { imageLock: IMAGE_LOCK });
  return { config, all: Object.fromEntries(Object.values(stacks).map((s) => [s.stackName, Template.fromStack(s).toJSON()])) as Record<string, any> };
}

const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const named = (ref: string) => ref.split('/')[1].replace(/\.Arn$/, '').replace(/[0-9A-F]{8}$/, '');

function analyse(all: Record<string, any>, region: string) {
  const exports = new Map<string, [string, unknown]>();
  for (const [stack, t] of Object.entries(all)) for (const o of Object.values<any>(t.Outputs ?? {})) if (o.Export) exports.set(o.Export.Name, [stack, o.Value]);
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
  const [[keyId, key]] = Object.entries<any>(data.Resources).filter(([, r]) => r.Type === 'AWS::KMS::Key');
  const stageKey = `${dataStack}/${keyId}.Arn`;

  // The log groups the stage key encrypts, by their ARN and by their name (Ref), as policies and drivers name them.
  const encrypted = new Set<string>();
  for (const [stack, t] of Object.entries(all)) {
    for (const [id, r] of Object.entries<any>(t.Resources)) {
      if (r.Type !== 'AWS::Logs::LogGroup' || resolve(stack, r.Properties.KmsKeyId) !== stageKey) continue;
      encrypted.add(`${stack}/${id}.Arn`);
      encrypted.add(`${stack}/${id}`);
    }
  }

  const statements = new Map<string, { stack: string; s: any }[]>();
  for (const [stack, t] of Object.entries(all)) {
    for (const [id, r] of Object.entries<any>(t.Resources)) {
      if (r.Type === 'AWS::IAM::Policy') {
        for (const role of list<any>(r.Properties.Roles)) for (const s of list<any>(r.Properties.PolicyDocument.Statement)) {
          const k = resolve(stack, role);
          statements.set(k, [...(statements.get(k) ?? []), { stack, s }]);
        }
      }
      if (r.Type === 'AWS::IAM::Role') for (const p of list<any>(r.Properties.Policies)) for (const s of list<any>(p.PolicyDocument.Statement)) {
        statements.set(`${stack}/${id}`, [...(statements.get(`${stack}/${id}`) ?? []), { stack, s }]);
      }
    }
  }

  // Every writer: a role whose policy may put log events into an encrypted group, the execution role of a task that
  // logs to one through awslogs, the role of a function that logs to one, the role of a flow log that delivers to one.
  const writers = new Set<string>();
  const role = (stack: string, arn: any) => resolve(stack, arn).replace(/\.Arn$/, '');
  for (const [r, list_] of statements) {
    for (const { stack, s } of list_) if (list<string>(s.Action).includes('logs:PutLogEvents') && list(s.Resource).some((x) => encrypted.has(resolve(stack, x)))) writers.add(r);
  }
  for (const [stack, t] of Object.entries(all)) {
    for (const [, r] of Object.entries<any>(t.Resources)) {
      if (r.Type === 'AWS::ECS::TaskDefinition') {
        for (const c of r.Properties.ContainerDefinitions) {
          const group = c.LogConfiguration?.Options?.['awslogs-group'];
          if (group && encrypted.has(resolve(stack, group))) writers.add(role(stack, r.Properties.ExecutionRoleArn));
        }
      }
      if (r.Type === 'AWS::Lambda::Function' && r.Properties.LoggingConfig && encrypted.has(resolve(stack, r.Properties.LoggingConfig.LogGroup))) writers.add(role(stack, r.Properties.Role));
      if (r.Type === 'AWS::EC2::FlowLog' && encrypted.has(resolve(stack, r.Properties.LogGroupName))) writers.add(role(stack, r.Properties.DeliverLogsPermissionArn));
    }
  }

  const via = `logs.${region}.amazonaws.com`;
  const isLogKey = (stack: string, s: any) => list(s.Resource).some((x) => resolve(stack, x) === stageKey) && s.Condition?.StringEquals?.['kms:ViaService'] === via;
  const problems: string[] = [];
  for (const w of writers) {
    const grants = (statements.get(w) ?? []).filter(({ stack, s }) => isLogKey(stack, s));
    if (grants.length !== 1) { problems.push(`${w}: ${grants.length} stage key statements through CloudWatch Logs`); continue; }
    const { s } = grants[0];
    if (JSON.stringify([...list<string>(s.Action)].sort()) !== JSON.stringify(['kms:Decrypt', 'kms:GenerateDataKey'])) problems.push(`${w}: actions ${JSON.stringify(s.Action)}`);
    if (Object.keys(s.Condition).length !== 1 || Object.keys(s.Condition.StringEquals).length !== 1) problems.push(`${w}: condition ${JSON.stringify(s.Condition)}`);
  }
  // A grant without a writer would be a right nobody uses.
  for (const [r, list_] of statements) if (list_.some(({ stack, s }) => isLogKey(stack, s)) && !writers.has(r)) problems.push(`${r}: the stage key through CloudWatch Logs, but writes no log group`);
  return { problems, writers: [...writers].map(named).sort(), keyPolicy: key.Properties.KeyPolicy.Statement as any[] };
}

const FRONTEND = ['DbUsersHelperRole', 'GreenlightSetupHelperRole', 'SmtpHelperRole', 'greenlightExecutionRole', 'greenlightsetupExecutionRole', 'scaleliteapiExecutionRole', 'scalelitenginxExecutionRole', 'scalelitepollerExecutionRole', 'scaleliterecordingimporterExecutionRole'];
const SCALER = ['ProbeRole', 'RecordingFilesRole', 'RetentionProbeRole', 'RetentionRole', 'ScalerRole'];
const MEDIA = ['DefaultPresentationHelperRole', 'GenerationGuardHelperRole', 'TurnExecutionRole'];
const generation = (g: string) => [`Generation${g}RolesbaseExecutionRole`, `Generation${g}RolesmeetExecutionRole`];

describe('log-key-grants', () => {
  test.each(Object.keys(VARIANTS))('%s: every writer of a log group the stage key encrypts has the key through CloudWatch Logs, and only those', (variant) => {
    const { config, all } = templates(VARIANTS[variant]);
    const { problems, writers } = analyse(all, config.region);
    expect(problems).toEqual([]);
    const slots = variant === 'two generations' ? [...generation('g1'), ...generation('g2')] : generation('g1');
    expect(writers).toEqual([...FRONTEND, ...SCALER, ...MEDIA, ...slots, 'FlowLogIAMRole'].sort());
  }, 120_000);

  test('the key policy: CloudWatch Logs for this account\'s log groups, the ECS service-linked role only through CloudWatch Logs, no "*" principal', () => {
    const { keyPolicy } = analyse(templates(VARIANTS.example).all, 'eu-central-1');
    expect(keyPolicy).toEqual(expect.arrayContaining([
      {
        Effect: 'Allow', Principal: { Service: 'logs.eu-central-1.amazonaws.com' }, Resource: '*',
        Action: ['kms:Decrypt', 'kms:DescribeKey', 'kms:Encrypt', 'kms:GenerateDataKey', 'kms:GenerateDataKeyWithoutPlaintext', 'kms:ReEncryptFrom', 'kms:ReEncryptTo'],
        Condition: { ArnLike: { 'kms:EncryptionContext:aws:logs:arn': 'arn:aws:logs:eu-central-1:123456789012:log-group:*' } },
      },
      {
        Effect: 'Allow', Principal: { AWS: 'arn:aws:iam::123456789012:role/aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS' }, Resource: '*',
        Action: ['kms:Decrypt', 'kms:GenerateDataKey'],
        Condition: { StringEquals: { 'kms:ViaService': 'logs.eu-central-1.amazonaws.com' } },
      },
    ]));
    for (const s of keyPolicy) expect(JSON.stringify(s.Principal)).not.toMatch(/"\*"/);
    // Only the account root (administration, Secrets Manager), the two services and the ECS service-linked role.
    expect(keyPolicy.map((s) => JSON.stringify(s.Principal)).sort()).toEqual([
      '{"AWS":"arn:aws:iam::123456789012:role/aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS"}',
      '{"AWS":"arn:aws:iam::123456789012:root"}', '{"AWS":"arn:aws:iam::123456789012:root"}',
      '{"Service":"cloudwatch.amazonaws.com"}', '{"Service":"logs.eu-central-1.amazonaws.com"}',
    ]);
  }, 120_000);
});
