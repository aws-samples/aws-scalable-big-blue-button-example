import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp, Layer } from '../lib/app';
import { CONFIG_DIR, loadConfig } from '../lib/config';
import { automationBuild } from '../lib/deploy-helpers';
import { GREENLIGHT_SETUP } from '../lib/frontend-stack';
import { COTURN_ENTRY_POINT } from '../lib/turn-service';
import { LIVEKIT_ENTRY_POINT, RECORDINGS_ENTRY_POINT, START_WAIT_ENTRY_POINT } from '../lib/bbb-slot-generation';

/** The deploy helpers in the Frontend stack, asserted on the template. */

const config = loadConfig('example', CONFIG_DIR);
// With analytics on, every template holds CDKMetadata, as cdk synth writes it (as in frontend.test.ts).
const app = new App({ context: require('../cdk.json').context, analyticsReporting: true });
const stacks = buildApp(app, config);
const templates = Object.fromEntries(Object.entries(stacks).map(([layer, s]) => [layer, Template.fromStack(s)])) as Record<Layer, Template>;
const fe = templates.Frontend;
type Resource = { Type: string; Properties: any; DependsOn?: string[] };
const resources: Record<string, Resource> = fe.toJSON().Resources;
const ofType = (type: string) => Object.entries(resources).filter(([, r]) => r.Type === type);
const one = (type: string, prefix: string): [string, Resource] => {
  const found = ofType(type).filter(([id]) => id.startsWith(prefix));
  expect([type, prefix, found.length]).toEqual([type, prefix, 1]);
  return found[0];
};
const text = (v: any): string => typeof v === 'string' ? v
  : v['Fn::Join'] ? v['Fn::Join'][1].map(text).join(v['Fn::Join'][0])
  : v['Fn::ImportValue'] ? `\${import:${v['Fn::ImportValue']}}` : v.Ref ? `\${${v.Ref}}` : v['Fn::GetAtt'] ? `\${${v['Fn::GetAtt'].join('.')}}` : JSON.stringify(v);
/** Every statement of the policies attached to a role (by logical id prefix). */
function statements(rolePrefix: string): any[] {
  const [role] = one('AWS::IAM::Role', rolePrefix);
  const inline = resources[role].Properties.Policies ?? [];
  expect(inline).toEqual([]);
  expect(resources[role].Properties.ManagedPolicyArns).toBeUndefined();
  return ofType('AWS::IAM::Policy').filter(([, p]) => (p.Properties.Roles ?? []).some((r: any) => r.Ref === role)).flatMap(([, p]) => p.Properties.PolicyDocument.Statement);
}
const summary = (list: any[]) => list.map((s) => ({ actions: [s.Action].flat().sort(), resources: [s.Resource].flat().map(text), condition: s.Condition }));
/** The two logging statements of a helper role: its log streams, and the stage key through CloudWatch Logs. */
const LOG_KEY = { actions: ['kms:Decrypt', 'kms:GenerateDataKey'], resources: [expect.stringMatching(/^\$\{import:Bbb-example-Data:ExportsOutputFnGetAttKey/)], condition: { StringEquals: { 'kms:ViaService': 'logs.eu-central-1.amazonaws.com' } } };
const logging = (s: ReturnType<typeof summary>[number]) => s.actions.includes('logs:PutLogEvents') || s.condition?.StringEquals?.['kms:ViaService'] === 'logs.eu-central-1.amazonaws.com';

describe('deploy helpers: functions', () => {
  const zip = automationBuild().zip;
  const functions = ofType('AWS::Lambda::Function');

  test('three functions from the one automation zip: Node.js 24 on arm64, 15 minutes, one at a time, no VPC, no environment', () => {
    expect(functions.map(([, f]) => f.Properties.Handler).sort()).toEqual(['index.dbUsers', 'index.greenlightSetup', 'index.smtpPassword']);
    const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const outdir = app.synth().directory;
    for (const [, f] of functions) {
      expect(f.Properties).toMatchObject({ Runtime: 'nodejs24.x', Architectures: ['arm64'], Timeout: 900, MemorySize: 256, ReservedConcurrentExecutions: 1 });
      // The asset is the zip itself, byte for byte: the same file Terraform deploys.
      expect(sha256(path.join(outdir, `asset.${f.Properties.Code.S3Key}`))).toBe(sha256(zip));
      expect(f.Properties.VpcConfig).toBeUndefined();
      expect(f.Properties.Environment).toBeUndefined();
      // Only on its role's policy: the role itself is referenced already (cfn-lint W3005).
      expect(f.DependsOn).toEqual([expect.stringMatching(/HelperRoleDefaultPolicy[0-9A-F]{8}$/)]);
    }
    for (const [, c] of ofType('AWS::Lambda::EventInvokeConfig')) expect(c.Properties.MaximumRetryAttempts).toBe(0);
    expect(ofType('AWS::Lambda::EventInvokeConfig')).toHaveLength(3);
  });

  test('each logs only into its own log group: logRetentionDays, the stage key', () => {
    for (const [prefix, name] of [['GreenlightSetupHelper', 'greenlight-setup-helper'], ['SmtpHelper', 'smtp-password-helper'], ['DbUsersHelper', 'db-users-helper']]) {
      const [groupId, group] = one('AWS::Logs::LogGroup', `${prefix}LogGroup`);
      expect(group.Properties).toMatchObject({ LogGroupName: `/bbb/example/${name}`, RetentionInDays: config.logRetentionDays });
      expect(text(group.Properties.KmsKeyId)).toMatch(/^\$\{import:Bbb-example-Data:ExportsOutputFnGetAttKey/);
      const [, fn] = one('AWS::Lambda::Function', `${prefix}Function`);
      expect(fn.Properties.LoggingConfig).toEqual({ LogGroup: { Ref: groupId } });
      expect(summary(statements(`${prefix}Role`)).filter(logging)).toEqual([
        { actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [`\${${groupId}.Arn}`], condition: undefined },
        LOG_KEY,
      ]);
    }
  });

  test('no helper policy allows every action or every resource', () => {
    for (const prefix of ['GreenlightSetupHelperRole', 'SmtpHelperRole', 'DbUsersHelperRole']) {
      for (const s of statements(prefix)) {
        expect([s.Action].flat()).not.toContainEqual(expect.stringMatching(/\*/));
        expect([s.Resource].flat().map(text)).not.toContain('*');
      }
    }
  });
});

describe('deploy helpers: greenlight-setup', () => {
  const [runId, run] = one('Custom::GreenlightSetup', 'GreenlightSetupHelperRun');
  const [setupTaskId, setupTask] = one('AWS::ECS::TaskDefinition', 'greenlightsetupTaskDefinition');

  test('IAM: RunTask only of the setup task definition in this cluster, PassRole only of its two roles to ECS, tasks of this cluster only', () => {
    const cluster = '${import:Bbb-example-Cluster:ExportsOutputFnGetAttCluster';
    const list = summary(statements('GreenlightSetupHelperRole')).filter((s) => !logging(s));
    expect(list).toHaveLength(4);
    const inCluster = (s: any) => text(s.condition.ArnEquals['ecs:cluster']);
    const runTask = list.find((s) => s.actions.includes('ecs:RunTask'))!;
    expect(runTask.actions).toEqual(['ecs:RunTask']);
    expect(runTask.resources).toEqual([`\${${setupTaskId}}`]);
    expect(inCluster(runTask)).toMatch(new RegExp(`^${cluster.replace(/[$.{]/g, '\\$&')}`));
    const pass = list.find((s) => s.actions.includes('iam:PassRole'))!;
    expect(pass.resources.sort()).toEqual([text(setupTask.Properties.ExecutionRoleArn), text(setupTask.Properties.TaskRoleArn)].sort());
    expect(pass.condition).toEqual({ StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } });
    const watch = list.find((s) => s.actions.includes('ecs:DescribeTasks'))!;
    expect(watch.actions).toEqual(['ecs:DescribeTasks', 'ecs:StopTask']);
    expect(watch.resources).toEqual(['arn:aws:ecs:eu-central-1:123456789012:task/bbb-example/*']);
    expect(inCluster(watch)).toMatch(/ExportsOutputFnGetAttCluster/);
    const tag = list.find((s) => s.actions.includes('ecs:TagResource'))!;
    expect(tag).toEqual({ actions: ['ecs:TagResource'], resources: watch.resources, condition: { StringEquals: { 'ecs:CreateAction': 'RunTask' } } });
  });

  test('the run: the setup task definition, the public subnets and the task group, the helper as service token, a time limit', () => {
    const p = run.Properties;
    expect(text(p.ServiceToken)).toMatch(/^\$\{GreenlightSetupHelperFunction[0-9A-F]+\.Arn\}$/);
    expect(p).toMatchObject({ TaskDefinition: { Ref: setupTaskId }, ContainerName: 'greenlight-setup', AssignPublicIp: 'ENABLED', AdminEmail: config.adminEmail, ServiceTimeout: '960' });
    expect(text(p.Cluster)).toMatch(/ExportsOutputFnGetAttCluster/);
    expect(p.Subnets.map(text)).toEqual([expect.stringMatching(/ExportsOutputRefVpcpublicSubnet1/), expect.stringMatching(/ExportsOutputRefVpcpublicSubnet2/)]);
    expect(p.SecurityGroups.map(text)).toEqual([expect.stringMatching(/ExportsOutputFnGetAttTaskSecurityGroup/)]);
    expect(setupTask.Properties).toMatchObject({ Family: 'bbb-example-greenlight-setup', Cpu: '1024', Memory: '2048', NetworkMode: 'awsvpc', RequiresCompatibilities: ['FARGATE'] });
  });

  test('order: the run waits for the setup task\'s roles and policies; the Greenlight service waits for the run', () => {
    const roles = ['greenlightsetupExecutionRole', 'greenlightsetupExecutionRoleDefaultPolicy', 'greenlightsetupTaskRole'];
    for (const prefix of roles) expect(run.DependsOn).toContainEqual(expect.stringMatching(new RegExp(`^${prefix}[0-9A-F]{8}$`)));
    const [, greenlight] = one('AWS::ECS::Service', 'greenlightService');
    expect(greenlight.DependsOn).toContain(runId);
    for (const [id, service] of ofType('AWS::ECS::Service')) if (!id.startsWith('greenlight')) expect([id, service.DependsOn ?? []]).not.toContainEqual(expect.arrayContaining([runId]));
  });

  test('no secret value in the template: the administrator only as a generated secret and as ECS secrets of the setup task', () => {
    const [adminId, admin] = one('AWS::SecretsManager::Secret', 'GreenlightAdmin');
    expect(admin.Properties.SecretString).toBeUndefined();
    expect(admin.Properties.GenerateSecretString).toEqual({
      SecretStringTemplate: JSON.stringify({ email: config.adminEmail }), GenerateStringKey: 'password', PasswordLength: 32, IncludeSpace: false, RequireEachIncludedType: true,
    });
    const references = JSON.stringify(Object.entries(resources).filter(([id]) => id !== adminId).map(([, r]) => r)).match(new RegExp(`"${adminId}"`, 'g')) ?? [];
    expect(references.length).toBeGreaterThan(0);
    const container = setupTask.Properties.ContainerDefinitions[0];
    expect(container.Secrets.filter((s: any) => s.Name.startsWith('ADMIN_')).map((s: any) => [s.Name, text(s.ValueFrom)])).toEqual([
      ['ADMIN_EMAIL', `\${${adminId}}:email::`], ['ADMIN_PASSWORD', `\${${adminId}}:password::`],
    ]);
    for (const c of ofType('AWS::ECS::TaskDefinition').flatMap(([, t]) => t.Properties.ContainerDefinitions)) {
      expect(JSON.stringify(c.Environment ?? [])).not.toMatch(/ADMIN_|PASSWORD/);
      expect(JSON.stringify([c.EntryPoint, c.Command])).not.toMatch(/\$\{|resolve:secretsmanager|ADMIN_PASSWORD"?\s*[:=]/);
    }
    expect(JSON.stringify(run.Properties)).not.toMatch(/password/i);
  });
});

describe('deploy helpers: smtp-password', () => {
  const [credentialsId, credentials] = one('Custom::SmtpPassword', 'SmtpHelperCredentials');
  const [secretId, secret] = one('AWS::SecretsManager::Secret', 'SmtpSecret');
  const [userId, user] = one('AWS::IAM::User', 'SmtpSendingUser');

  test('IAM: access keys only of the sending user, only the SMTP secret, the stage key only through Secrets Manager', () => {
    const list = summary(statements('SmtpHelperRole')).filter((s) => !logging(s));
    expect(list).toEqual([
      { actions: ['iam:CreateAccessKey', 'iam:DeleteAccessKey', 'iam:ListAccessKeys'], resources: [`\${${userId}.Arn}`], condition: undefined },
      { actions: ['secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue'], resources: [`\${${secretId}}`], condition: undefined },
      { actions: ['kms:Decrypt', 'kms:GenerateDataKey'], resources: [expect.stringMatching(/^\$\{import:Bbb-example-Data:ExportsOutputFnGetAttKey/)], condition: { StringEquals: { 'kms:ViaService': 'secretsmanager.eu-central-1.amazonaws.com' } } },
    ]);
  });

  test('the sending user has no policy of its own and no key in the template; its group may send only from the sender address', () => {
    expect(user.Properties.Policies).toBeUndefined();
    expect(user.Properties.ManagedPolicyArns).toBeUndefined();
    expect(ofType('AWS::IAM::AccessKey')).toEqual([]);
    const [groupId] = one('AWS::IAM::Group', 'SmtpSendingGroup');
    expect(user.Properties.Groups).toEqual([{ Ref: groupId }]);
    const groupStatements = ofType('AWS::IAM::Policy').filter(([, p]) => (p.Properties.Groups ?? []).some((g: any) => g.Ref === groupId)).flatMap(([, p]) => p.Properties.PolicyDocument.Statement);
    expect(summary(groupStatements)).toEqual([{
      actions: ['ses:SendRawEmail'], resources: [`arn:aws:ses:eu-central-1:123456789012:identity/${config.adminEmail}`, `arn:aws:ses:eu-central-1:123456789012:identity/${config.domain}`], condition: { StringEquals: { 'ses:FromAddress': `noreply@${config.domain}` } },
    }]);
  });

  test('the secret holds a generated placeholder until the helper writes it; the run names user, secret and region only', () => {
    expect(secret.Properties.SecretString).toBeUndefined();
    expect(secret.Properties.GenerateSecretString).toMatchObject({ SecretStringTemplate: '{}', GenerateStringKey: 'placeholder' });
    expect(text(secret.Properties.KmsKeyId)).toMatch(/^\$\{import:Bbb-example-Data:ExportsOutputFnGetAttKey/);
    const { ServiceToken, ...p } = credentials.Properties;
    expect(text(ServiceToken)).toMatch(/^\$\{SmtpHelperFunction[0-9A-F]+\.Arn\}$/);
    expect(p).toEqual({ UserName: { Ref: userId }, SecretId: { Ref: secretId }, Region: 'eu-central-1', ServiceTimeout: '960' });
  });

  test('Greenlight starts after the credentials exist and again whenever the key changes', () => {
    const greenlight = ofType('AWS::ECS::TaskDefinition').find(([, t]) => t.Properties.Family === 'bbb-example-greenlight')![1];
    const environment = Object.fromEntries(greenlight.Properties.ContainerDefinitions[0].Environment.map((e: any) => [e.Name, e.Value]));
    expect(environment.SMTP_CREDENTIALS_VERSION).toEqual({ 'Fn::GetAtt': [credentialsId, 'CredentialsVersion'] });
  });
});

describe('deploy helpers: db-users', () => {
  const [usersId, users] = one('Custom::DbUsers', 'DbUsersHelperUsers');
  const adminSecret = '${import:Bbb-example-Data:ExportsOutputFnGetAttDatabaseB269D8BBMasterUserSecretSecretArn';
  const appSecret = (app: string) => `\${import:Bbb-example-Data:ExportsOutputRefDatabaseUser${app}`;
  const cluster = 'arn:aws:rds:eu-central-1:123456789012:cluster:${import:Bbb-example-Data:ExportsOutputRefDatabase';
  const taskDefinition = (name: string) => ofType('AWS::ECS::TaskDefinition').find(([, t]) => t.Properties.Family === `bbb-example-${name}`)![1].Properties.ContainerDefinitions[0];

  test('IAM: SQL only on this cluster, only the admin secret and the two user secrets, writes only to the user secrets, the key only through Secrets Manager', () => {
    const list = summary(statements('DbUsersHelperRole')).filter((s) => !logging(s));
    expect(list).toEqual([
      { actions: ['rds-data:ExecuteStatement'], resources: [expect.stringMatching(new RegExp(`^${cluster.replace(/[$.{]/g, '\\$&')}`))], condition: undefined },
      { actions: ['secretsmanager:GetSecretValue'], resources: [expect.stringContaining(adminSecret), expect.stringContaining(appSecret('greenlight')), expect.stringContaining(appSecret('scalelite'))], condition: undefined },
      { actions: ['secretsmanager:PutSecretValue'], resources: [expect.stringContaining(appSecret('greenlight')), expect.stringContaining(appSecret('scalelite'))], condition: undefined },
      { actions: ['kms:Decrypt', 'kms:GenerateDataKey'], resources: [expect.stringMatching(/^\$\{import:Bbb-example-Data:ExportsOutputFnGetAttKey/)], condition: { StringEquals: { 'kms:ViaService': 'secretsmanager.eu-central-1.amazonaws.com' } } },
    ]);
  });

  test('the run: the cluster, the admin secret, one user per application with its secret, CREATEDB only for Scalelite, the contract of the helper', () => {
    const { ServiceToken, ...p } = users.Properties;
    expect(text(ServiceToken)).toMatch(/^\$\{DbUsersHelperFunction[0-9A-F]+\.Arn\}$/);
    expect(text(p.ClusterArn)).toMatch(new RegExp(`^${cluster.replace(/[$.{]/g, '\\$&')}`));
    expect(text(p.MasterSecretArn)).toContain(adminSecret);
    expect(p.PasswordRotation).toBe('0');
    expect(p.ServiceTimeout).toBe('960');
    expect(p.Users.map((u: any) => ({ ...u, SecretArn: text(u.SecretArn) }))).toEqual([
      { Role: 'greenlight', Database: 'greenlight', CreateDb: 'false', SecretArn: expect.stringContaining(appSecret('greenlight')) },
      { Role: 'scalelite', Database: 'scalelite', CreateDb: 'true', SecretArn: expect.stringContaining(appSecret('scalelite')) },
    ]);
    expect(Object.keys(p).filter((k) => k !== 'ServiceTimeout').sort()).toEqual(Object.keys(automationBuild().environment.dbUsers).sort());
    expect(JSON.stringify(p)).not.toMatch(/password"|SecretString|resolve:secretsmanager/i);
  });

  test('a new aurora.passwordRotation reaches the run', () => {
    const rotated = { ...config, aurora: { ...config.aurora, passwordRotation: 3 } };
    const t = Template.fromStack(buildApp(new App({ context: require('../cdk.json').context }), rotated).Frontend);
    expect(Object.values(t.findResources('Custom::DbUsers')).map((r: any) => r.Properties.PasswordRotation)).toEqual(['3']);
  });

  test('each application logs in only as its own user, over TLS, to its own database; nginx gets no database login', () => {
    const own = { greenlight: 'greenlight', 'greenlight-setup': 'greenlight', 'scalelite-api': 'scalelite', 'scalelite-poller': 'scalelite', 'scalelite-recording-importer': 'scalelite' } as const;
    for (const [name, app] of Object.entries(own)) {
      const c = taskDefinition(name);
      const pg = c.Secrets.filter((s: any) => s.Name.startsWith('PG')).map((s: any) => [s.Name, text(s.ValueFrom)]).sort();
      expect([name, pg]).toEqual([name, [['PGPASSWORD', expect.stringMatching(new RegExp(`^${appSecret(app).replace(/[$.{]/g, '\\$&')}[0-9A-F]+\\}:password::$`))], ['PGUSER', expect.stringMatching(new RegExp(`^${appSecret(app).replace(/[$.{]/g, '\\$&')}[0-9A-F]+\\}:username::$`))]]]);
      const url = text(c.Environment.find((e: any) => e.Name === 'DATABASE_URL').Value);
      expect([name, url]).toEqual([name, expect.stringMatching(new RegExp(`^postgres://\\$\\{import:Bbb-example-Data:ExportsOutputFnGetAttDatabase[^}]+\\}:5432/${app}\\?sslmode=require$`))]);
    }
    expect(JSON.stringify(taskDefinition('scalelite-nginx'))).not.toMatch(/PGUSER|PGPASSWORD|DATABASE_URL|DatabaseUser/);
  });

  test('no task, no service and no other role reads the admin secret: only the helper\'s policy names it, in any stack', () => {
    const naming: string[] = [];
    for (const [layer, t] of Object.entries(templates)) {
      for (const [id, r] of Object.entries(t.toJSON().Resources as Record<string, Resource>)) {
        if (/MasterUserSecret/.test(JSON.stringify(r.Properties ?? {})) && r.Type !== 'AWS::RDS::DBCluster') naming.push(`${layer}/${id}`);
      }
    }
    expect(naming.sort()).toEqual([expect.stringMatching(/^Frontend\/DbUsersHelperRoleDefaultPolicy[0-9A-F]{8}$/), `Frontend/${usersId}`]);
    for (const [, td] of ofType('AWS::ECS::TaskDefinition')) expect(JSON.stringify(td.Properties)).not.toMatch(/MasterUserSecret/);
  });

  test('order: the services that use the database and the Greenlight setup wait for the users; a rotation restarts the services', () => {
    for (const service of ['greenlightService', 'scaleliteapiService', 'scalelitepollerService', 'scaleliterecordingimporterService']) {
      expect([service, one('AWS::ECS::Service', service)[1].DependsOn]).toEqual([service, expect.arrayContaining([usersId])]);
    }
    expect(one('AWS::ECS::Service', 'scalelitenginxService')[1].DependsOn ?? []).not.toContain(usersId);
    expect(one('Custom::GreenlightSetup', 'GreenlightSetupHelperRun')[1].DependsOn).toContain(usersId);
    const version = (name: string) => taskDefinition(name).Environment.find((e: any) => e.Name === 'DATABASE_CREDENTIALS_VERSION')?.Value;
    expect(version('greenlight')).toEqual({ 'Fn::GetAtt': [usersId, 'greenlight'] });
    for (const name of ['scalelite-api', 'scalelite-poller', 'scalelite-recording-importer']) expect([name, version(name)]).toEqual([name, { 'Fn::GetAtt': [usersId, 'scalelite'] }]);
    // The setup task reads the secret when it starts; a version would only start it again for nothing.
    expect(version(GREENLIGHT_SETUP)).toBeUndefined();
  });
});

describe('deploy helpers: the app as a whole', () => {
  test('no container of any stack runs a shell command but coturn\'s COTURN_START, LiveKit\'s LIVEKIT_START (cdk/test/turn.test.ts), the meet task\'s START_WAIT (cdk/test/media.test.ts), its default-presentation (cdk/test/default-presentation.test.ts) and the recordings container\'s RECORDINGS_START (cdk/test/media.test.ts)', () => {
    for (const [layer, t] of Object.entries(templates)) {
      for (const [, r] of Object.entries(t.toJSON().Resources as Record<string, Resource>).filter(([, r]) => r.Type === 'AWS::ECS::TaskDefinition')) {
        for (const c of r.Properties.ContainerDefinitions) {
          if (layer === 'Media' && c.Name === 'wait-for-base') {
            expect([c.EntryPoint, c.Command]).toEqual([START_WAIT_ENTRY_POINT, undefined]);
            continue;
          }
          if (layer === 'Media' && c.Name === 'default-presentation') {
            expect(c.EntryPoint.slice(0, 2)).toEqual(['/bin/sh', '-c']);
            expect(c.Command).toBeUndefined();
            continue;
          }
          if (layer === 'Media' && c.Name === 'recordings') {
            expect([c.EntryPoint, c.Command]).toEqual([RECORDINGS_ENTRY_POINT, undefined]);
            continue;
          }
          if (layer === 'Media' && c.Name === 'livekit') {
            expect([c.EntryPoint, c.Command]).toEqual([LIVEKIT_ENTRY_POINT, ['--config', '/etc/livekit/livekit.yaml']]);
            continue;
          }
          if (layer === 'Media' && c.Name === 'coturn') {
            expect(c.EntryPoint).toEqual(COTURN_ENTRY_POINT);
            expect(JSON.stringify(c.Command)).not.toMatch(/"(\/bin\/|\/usr\/bin\/)?(ba|da|z)?sh"\s*,\s*"-c"/);
            continue;
          }
          expect([layer, c.Name, JSON.stringify([c.EntryPoint ?? [], c.Command ?? []])]).not.toEqual([layer, c.Name, expect.stringMatching(/"(\/bin\/|\/usr\/bin\/)?(ba|da|z)?sh"\s*,\s*"-c"/)]);
          expect(JSON.stringify(c.HealthCheck ?? {})).not.toMatch(/CMD-SHELL/);
        }
      }
    }
  });

  test('synth without the automation build stops and says what to run', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'no-automation-'));
    try {
      expect(() => automationBuild(empty)).toThrow(/run "npm ci && npm run build" in automation\//);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});
