import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, Config, loadConfig, parseConfig } from '../lib/config';
import { automationBuild, checkContract } from '../lib/deploy-helpers';
import { loadImageLock } from '../lib/upstream-image';

/**
 * generation-guard, a deploy must not delete a slot whose host may hold a meeting: the helper and its one
 * custom resource in the Media stack, asserted on the template. Its decisions: automation/test/generation-guard.test.ts.
 * With a generation in bbb.retiring it lists and waits for the slots of both.
 * owner-order: 2026-11-13 (two generations side by side, max 8 hosts per generation; answered by the owner)
 */

type Resource = { Type: string; Properties: any; DependsOn?: string[] };
const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });
const example = loadConfig('example', CONFIG_DIR);
/** g2 runs the set of g1 (so does g2 of generations.lock.json since landing E13). */
const base = loadImageLock();
const imageLock = { ...base, generations: { ...base.generations, g2: base.generations.g1 } };
function build(change: (raw: Record<string, any>) => void = () => undefined) {
  const { stage, ...raw } = JSON.parse(JSON.stringify(example));
  change(raw);
  const app = newApp();
  const stacks = buildApp(app, parseConfig(stage, raw, ['g1', 'g2']), { imageLock });
  const templates = Object.fromEntries(Object.entries(stacks).map(([layer, s]) => [layer, Template.fromStack(s).toJSON()])) as Record<string, { Resources: Record<string, Resource> }>;
  return { app, templates, md: templates.Media.Resources };
}
const ofType = (resources: Record<string, Resource>, type: string) => Object.entries(resources).filter(([, r]) => r.Type === type);
const guardOf = (md: Record<string, Resource>) => {
  const found = ofType(md, 'Custom::GenerationGuard');
  expect(found).toHaveLength(1);
  return found[0];
};

describe('generation-guard', () => {
  const { app, templates, md } = build();
  const [guardId, guard] = guardOf(md);
  const helper = Object.entries(md).filter(([id]) => id.startsWith('GenerationGuardHelper'));
  const [roleId] = ofType(md, 'AWS::IAM::Role').find(([id]) => id.startsWith('GenerationGuardHelperRole'))!;
  const policies = ofType(md, 'AWS::IAM::Policy').filter(([, p]) => (p.Properties.Roles ?? []).some((r: any) => r.Ref === roleId));
  const [fnId, fn] = ofType(md, 'AWS::Lambda::Function').find(([id]) => id.startsWith('GenerationGuardHelperFunction'))!;

  test('one function from the automation zip: index.generationGuard, Node.js 24 on arm64, 15 minutes, one at a time, no retry, no VPC, no environment', () => {
    expect(ofType(md, 'AWS::Lambda::Function').filter(([id]) => id.startsWith('GenerationGuard'))).toHaveLength(1);
    expect(fn.Properties).toMatchObject({ Handler: 'index.generationGuard', Runtime: 'nodejs24.x', Architectures: ['arm64'], Timeout: 900, MemorySize: 256, ReservedConcurrentExecutions: 1 });
    expect(fn.Properties.VpcConfig).toBeUndefined();
    expect(fn.Properties.Environment).toBeUndefined();
    expect(fn.DependsOn).toEqual([policies[0][0]]);
    const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    expect(sha256(path.join(app.synth().directory, `asset.${fn.Properties.Code.S3Key}`))).toBe(sha256(automationBuild().zip));
    const [, invoke] = ofType(md, 'AWS::Lambda::EventInvokeConfig').find(([id]) => id.startsWith('GenerationGuardHelper'))!;
    expect(invoke.Properties.MaximumRetryAttempts).toBe(0);
  });

  test('fifteen reserved concurrent executions in the whole app: the scaler 1, its probe 5, the retention run 1 and its probe 2, the recording files function 1, the five deploy helpers 1 each', () => {
    const reserved = Object.values(templates).flatMap((t) => ofType(t.Resources, 'AWS::Lambda::Function').map(([, f]) => f.Properties.ReservedConcurrentExecutions ?? 0));
    expect(reserved.reduce((a, b) => a + b, 0)).toBe(15);
  });

  test('its own log group: /bbb/<stage>/generation-guard-helper, logRetentionDays, the stage key', () => {
    const [groupId, group] = ofType(md, 'AWS::Logs::LogGroup').find(([id]) => id.startsWith('GenerationGuardHelperLogGroup'))!;
    expect(group.Properties).toMatchObject({ LogGroupName: '/bbb/example/generation-guard-helper', RetentionInDays: example.logRetentionDays });
    expect(JSON.stringify(group.Properties.KmsKeyId)).toMatch(/Bbb-example-Cluster:ExportsOutput|Bbb-example-Data:ExportsOutput/);
    expect(fn.Properties.LoggingConfig).toEqual({ LogGroup: { Ref: groupId } });
  });

  test('IAM, statement by statement: its log streams and the stage key through CloudWatch Logs, DescribeAutoScalingGroups (only * exists), DescribeStacks on this stack, DeleteLifecycleHook only on this stage\'s slot groups; nothing else', () => {
    const role = md[roleId].Properties;
    expect(role.ManagedPolicyArns).toBeUndefined();
    expect(role.Policies).toBeUndefined();
    expect(role.AssumeRolePolicyDocument.Statement).toEqual([{ Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' } }]);
    expect(policies).toHaveLength(1);
    const logGroup = ofType(md, 'AWS::Logs::LogGroup').find(([id]) => id.startsWith('GenerationGuardHelperLogGroup'))![0];
    expect(policies[0][1].Properties.PolicyDocument.Statement).toEqual([
      { Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Effect: 'Allow', Resource: { 'Fn::GetAtt': [logGroup, 'Arn'] } },
      // CloudWatch Logs uses the writer's identity with the stage key, too.
      {
        Action: ['kms:Decrypt', 'kms:GenerateDataKey'], Effect: 'Allow', Resource: { 'Fn::ImportValue': expect.stringMatching(/^Bbb-example-Data:ExportsOutputFnGetAttKey/) },
        Condition: { StringEquals: { 'kms:ViaService': 'logs.eu-central-1.amazonaws.com' } },
      },
      { Action: 'autoscaling:DescribeAutoScalingGroups', Effect: 'Allow', Resource: '*' },
      { Action: 'cloudformation:DescribeStacks', Effect: 'Allow', Resource: { Ref: 'AWS::StackId' } },
      // The only write, used only while the whole stack is deleted (automation/src/generation-guard.ts).
      {
        Action: 'autoscaling:DeleteLifecycleHook', Effect: 'Allow',
        Resource: 'arn:aws:autoscaling:eu-central-1:123456789012:autoScalingGroup:*:autoScalingGroupName/*',
        Condition: { StringEquals: { 'aws:ResourceTag/project': 'scalable-bigbluebutton', 'aws:ResourceTag/stage': 'example' }, Null: { 'aws:ResourceTag/bbb:slot': 'false' } },
      },
    ]);
    // No policy anywhere else names this role.
    for (const t of Object.values(templates)) {
      for (const [id, p] of ofType(t.Resources, 'AWS::IAM::Policy')) if (id !== policies[0][0]) expect(JSON.stringify(p.Properties.Roles ?? [])).not.toContain(roleId);
    }
  });

  test('the resource: the helper as service token, project, stage and every slot, the helper\'s contract', () => {
    const { ServiceToken, ServiceTimeout, ...p } = guard.Properties;
    expect(ServiceToken).toEqual({ 'Fn::GetAtt': [fnId, 'Arn'] });
    expect(ServiceTimeout).toBe('960');
    expect(p).toEqual({ Project: 'scalable-bigbluebutton', Stage: 'example', Slots: ['g1-1', 'g1-2', 'g1-3'], HookName: 'bbb-drain' });
    // The hook the guard deletes in a teardown is the slot groups' termination hook.
    for (const [, g] of ofType(md, 'AWS::AutoScaling::AutoScalingGroup').filter(([, x]) => x.Properties.Tags.some((t: any) => t.Key === 'bbb:slot'))) {
      expect(g.Properties.LifecycleHookSpecificationList.filter((h: any) => h.LifecycleTransition === 'autoscaling:EC2_INSTANCE_TERMINATING').map((h: any) => h.LifecycleHookName)).toEqual([p.HookName]);
    }
    expect(Object.keys(p).sort()).toEqual(Object.keys(automationBuild().environment.generationGuard).sort());
    // Synth stops when the helper's contract and the properties drift apart (db-users the same).
    expect(() => checkContract('generation-guard', { Project: 'p', Stage: 's' }, automationBuild().environment.generationGuard))
      .toThrow('generation-guard: properties Project, Stage differ from the helper\'s contract: HookName, Project, Slots, Stage');
  });

  test('deleted before every slot\'s Auto Scaling group and daemon services: DependsOn names exactly those', () => {
    const slotGroups = ofType(md, 'AWS::AutoScaling::AutoScalingGroup').filter(([, g]) => g.Properties.Tags.some((t: any) => t.Key === 'bbb:slot')).map(([id]) => id);
    const services = ofType(md, 'AWS::ECS::Service').filter(([, s]) => s.Properties.Tags.some((t: any) => t.Key === 'bbb:slot')).map(([id]) => id);
    expect([slotGroups.length, services.length]).toEqual([3, 6]);
    expect([...guard.DependsOn!].sort()).toEqual([...slotGroups, ...services].sort());
  });

  test('more slots: every one is listed and waited for; the logical id stays when the generation changes', () => {
    const wide = build((raw) => { raw.bbb.maxHosts = 5; });
    const [, five] = guardOf(wide.md);
    expect(five.Properties.Slots).toEqual(['g1-1', 'g1-2', 'g1-3', 'g1-4', 'g1-5']);
    expect(five.DependsOn).toHaveLength(15);
    const next = build((raw) => { raw.bbb.generation = 'g2'; });
    const [nextId, g2] = guardOf(next.md);
    expect(nextId).toBe(guardId);
    expect(g2.Properties.Slots).toEqual(['g2-1', 'g2-2', 'g2-3']);
  });

  test('two generations: the slots of both, in the order of their numbers, and it waits for both; the way back leaves it unchanged', () => {
    const change = build((raw) => { raw.bbb.generation = 'g2'; raw.bbb.retiring = [{ generation: 'g1', recording: true }]; });
    const [changeId, both] = guardOf(change.md);
    expect(changeId).toBe(guardId);
    expect(both.Properties.Slots).toEqual(['g1-1', 'g1-2', 'g1-3', 'g2-1', 'g2-2', 'g2-3']);
    const waited = (md: Record<string, Resource>, generation: string) => [...ofType(md, 'AWS::AutoScaling::AutoScalingGroup'), ...ofType(md, 'AWS::ECS::Service')]
      .filter(([, r]) => r.Properties.Tags.some((t: any) => t.Key === 'bbb:generation' && t.Value === generation)).map(([id]) => id);
    expect([waited(change.md, 'g1').length, waited(change.md, 'g2').length]).toEqual([9, 9]);
    expect([...both.DependsOn!].sort()).toEqual([...waited(change.md, 'g1'), ...waited(change.md, 'g2')].sort());
    const back = build((raw) => { raw.bbb.generation = 'g1'; raw.bbb.retiring = [{ generation: 'g2', recording: true }]; });
    expect(guardOf(back.md)[1].Properties).toEqual(both.Properties);
  });

  test('tags: project, stage and owner on each of its resources that takes tags; no generation tag, it belongs to none', () => {
    const tagged = helper.filter(([, r]) => ['AWS::IAM::Role', 'AWS::Lambda::Function', 'AWS::Logs::LogGroup'].includes(r.Type));
    expect(tagged).toHaveLength(3);
    for (const [id, r] of tagged) {
      const tags = Object.fromEntries((r.Properties.Tags ?? []).map((t: any) => [t.Key, t.Value]));
      expect([id, tags]).toEqual([id, { project: 'scalable-bigbluebutton', stage: 'example', owner: (example as Config).tags.owner }]);
    }
  });
});
