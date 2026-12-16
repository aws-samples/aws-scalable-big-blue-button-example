import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig } from '../lib/config';
import { buildLoadtestApp, GENERATOR } from '../lib/loadtest-stack';
import { loadTarget, parseTarget, TARGET_DIR } from '../lib/loadtest-target';

/**
 * The load generator (cdk/bin/loadtest.ts), an app of its own: never in the product's stacks; aimed at a target only
 * through acceptance/config/<target>.json (version 2, or version 1 converted); the target admits the tasks only through the prefix list, by the rules of
 * target.admit, never by an address, with no NAT gateway and no Elastic IP.
 * owner-order: 2026-11-18 (200-bot load test on test1, L1 step 3; generator as an extra deployment, L2)
 */

const context = require('../cdk.json').context;
const example = loadTarget('example');
const synth = (target = example) => {
  const app = new App({ context, analyticsReporting: true });
  buildLoadtestApp(app, target);
  return app.synth().stacks.map((s) => s.template as Record<string, any>);
};
/** A state machine's definition; CDK writes it as Fn::Join, whose tokens become placeholders here. */
const definitionOf = (machine: any) => {
  const d = machine.Properties.DefinitionString;
  return JSON.parse(typeof d === 'string' ? d : d['Fn::Join'][1].map((p: unknown) => (typeof p === 'string' ? p : 'TOKEN')).join(''));
};
const ofType = (t: Record<string, any>, type: string) => Object.values(t.Resources).filter((r: any) => r.Type === type) as any[];
const raw = () => JSON.parse(fs.readFileSync(path.join(TARGET_DIR, 'example.json'), 'utf8'));

describe('load generator', () => {
  const [lt] = synth();

  test('the product app has no load generator; the generator app has only its stack', () => {
    const stacks = Object.values(buildApp(new App({ context }), loadConfig('example', CONFIG_DIR))).map((s) => s.stackName);
    expect(stacks).toHaveLength(7);
    expect(stacks.some((n) => /loadtest/i.test(n))).toBe(false);
    expect(synth()).toHaveLength(1);
  });

  test('the target admits the generators only through the prefix list, one rule per admit entry', () => {
    const [list] = ofType(lt, 'AWS::EC2::PrefixList');
    expect(list.Properties).toMatchObject({ AddressFamily: 'IPv4', MaxEntries: example.maxTasks });
    expect(list.Properties.Entries ?? []).toEqual([]);
    const ingress = ofType(lt, 'AWS::EC2::SecurityGroupIngress').map((r) => r.Properties);
    expect(ingress).toEqual(example.admit.map((a) => ({
      GroupId: a.securityGroupId, IpProtocol: a.protocol, FromPort: a.fromPort, ToPort: a.toPort, Description: a.description, SourcePrefixListId: expect.anything(),
    })));
    const [group] = ofType(lt, 'AWS::EC2::SecurityGroup');
    expect(group.Properties.SecurityGroupIngress).toBeUndefined();
    for (const type of ['AWS::EC2::EIP', 'AWS::EC2::NatGateway', 'AWS::EC2::VPCPeeringConnection', 'AWS::EC2::TransitGatewayAttachment']) expect(ofType(lt, type)).toHaveLength(0);
    expect(JSON.stringify(lt)).not.toContain('Fn::ImportValue');
  });

  // owner-order: 2026-11-19 (L2c part 2: the network profiles TURN-2 and NEG-1, offline)
  test('the two network profiles: no ingress; TURN-2 only TCP 443 out; NEG-1 the generators\' egress and no admit rule of its own', () => {
    const groups = Object.fromEntries(Object.entries(lt.Resources as Record<string, { Type: string; Properties: Record<string, any> }>)
      .filter(([, r]) => r.Type === 'AWS::EC2::SecurityGroup').map(([id, r]) => [id.replace(/[0-9A-F]{8}$/, ''), r.Properties]));
    expect(Object.keys(groups).sort()).toEqual(['GeneratorSecurityGroup', 'OutsiderSecurityGroup', 'TcpOnlySecurityGroup']);
    for (const g of Object.values(groups)) expect(g.SecurityGroupIngress).toBeUndefined();
    const egress = (g: Record<string, any>) => (g.SecurityGroupEgress as { IpProtocol: string; FromPort: number; ToPort: number }[]).map((e) => `${e.IpProtocol} ${e.FromPort}-${e.ToPort}`);
    expect(egress(groups.TcpOnlySecurityGroup)).toEqual(['tcp 443-443']);
    expect(egress(groups.OutsiderSecurityGroup)).toEqual(egress(groups.GeneratorSecurityGroup));
    // V-L2c-part2 finding 1: the outsider group also lets out each TCP port of network.mustBeClosed (once, 443 not
    // twice), so a closed port there is the target's refusal, not the task's own block. IPv4 only.
    const closedRaw = raw();
    closedRaw.network.mustBeClosed = [{ host: 'db.example.com', port: 5432 }, { host: 'g1-1.bbb.example.com', port: 8443 }, { host: 'other.example.com', port: 5432 }, { host: 'x.example.com', port: 443 }];
    const [withClosed] = synth(parseTarget('closed', closedRaw));
    const outsider = ofType(withClosed, 'AWS::EC2::SecurityGroup').find((g) => /NEG-1/.test(g.Properties.GroupDescription)).Properties;
    expect(egress(outsider)).toEqual([...egress(groups.GeneratorSecurityGroup).slice(0, 1), 'tcp 5432-5432', 'tcp 8443-8443', ...egress(groups.GeneratorSecurityGroup).slice(1)]);
    expect(outsider.SecurityGroupIngress).toBeUndefined();
    for (const g of [...Object.values(groups), outsider]) for (const e of g.SecurityGroupEgress) expect(e).toEqual(expect.objectContaining({ CidrIp: '0.0.0.0/0' }));
    expect(JSON.stringify(withClosed)).not.toContain('CidrIpv6');
    // The target admits only the prefix list, whatever group a task has: no rule names one of the three groups.
    for (const r of ofType(lt, 'AWS::EC2::SecurityGroupIngress')) expect(r.Properties.SourceSecurityGroupId).toBeUndefined();
    const outputs = Object.keys(lt.Outputs ?? {});
    expect(outputs).toEqual(expect.arrayContaining(['TcpOnlySecurityGroup', 'OutsiderSecurityGroup']));
  });

  test('the task: its size, a read-only root, the administrator only as ECS secrets, the key only for that secret', () => {
    Template.fromJSON(lt).hasResourceProperties('AWS::ECS::TaskDefinition', {
      Cpu: String(GENERATOR.cpu),
      Memory: String(GENERATOR.memoryMiB),
      RuntimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
      ContainerDefinitions: [Match.objectLike({
        ReadonlyRootFilesystem: true,
        User: GENERATOR.user,
        Secrets: [
          { Name: 'GL_EMAIL', ValueFrom: `${example.secrets.greenlightAdminSecretArn}:email::` },
          { Name: 'GL_PASSWORD', ValueFrom: `${example.secrets.greenlightAdminSecretArn}:password::` },
        ],
      })],
    });
    const statements = ofType(lt, 'AWS::IAM::Policy').flatMap((p) => p.Properties.PolicyDocument.Statement);
    expect(statements.filter((s) => [s.Action].flat().includes('kms:Decrypt'))).toEqual([expect.objectContaining({
      Resource: example.secrets.kmsKeyArn,
      Condition: { StringEquals: { 'kms:ViaService': 'secretsmanager.eu-central-1.amazonaws.com', 'kms:EncryptionContext:SecretARN': [example.secrets.greenlightAdminSecretArn] } },
    })]);
    expect(JSON.stringify(lt)).not.toContain(raw().bbbApi.secret.secretArn); // only the orchestrator reads it
    const noKeyRaw = raw();
    delete noKeyRaw.aws.kmsKeyArn;
    const [noKey] = synth(parseTarget('nokey', noKeyRaw));
    expect(JSON.stringify(noKey)).not.toContain('kms:Decrypt');
  });

  test('the guard: every 10 minutes, empties the list only while no task runs', () => {
    const [schedule] = ofType(lt, 'AWS::Scheduler::Schedule');
    expect(schedule.Properties.ScheduleExpression).toBe(GENERATOR.guardSchedule);
    const definition = JSON.stringify(ofType(lt, 'AWS::StepFunctions::StateMachine')[0].Properties.DefinitionString);
    for (const call of ['ecs:listTasks', 'ec2:getManagedPrefixListEntries', 'ec2:modifyManagedPrefixList']) expect(definition).toContain(call);
    expect(definition).toContain('running > 0');
    // The states themselves: while a task runs the machine ends; only otherwise it reads and empties the list.
    const states = definitionOf(ofType(lt, 'AWS::StepFunctions::StateMachine')[0]).States;
    expect(states['Generators running?'].Choices).toEqual([{ Condition: '{% $states.input.running > 0 %}', Next: 'Nothing to do' }]);
    expect(states['Generators running?'].Default).toBe('GetEntries');
    expect(states['Nothing to do'].Type).toBe('Succeed');
  });

  test('the guard may change only its own prefix list', () => {
    const [machine] = ofType(lt, 'AWS::StepFunctions::StateMachine');
    const role = machine.Properties.RoleArn['Fn::GetAtt'][0];
    const statements = ofType(lt, 'AWS::IAM::Policy')
      .filter((p) => p.Properties.Roles.some((r: any) => r.Ref === role))
      .flatMap((p) => p.Properties.PolicyDocument.Statement);
    const [list] = Object.entries(lt.Resources).find(([, r]: [string, any]) => r.Type === 'AWS::EC2::PrefixList') as [string, any];
    for (const action of ['ec2:modifyManagedPrefixList', 'ec2:getManagedPrefixListEntries']) {
      const grants = statements.filter((st) => [st.Action].flat().includes(action));
      expect(grants).toHaveLength(1);
      expect(grants[0].Resource).toEqual({ 'Fn::GetAtt': [list, 'Arn'] });
    }
    expect(statements.filter((st) => [st.Action].flat().some((x: string) => /^ec2:(Modify|Create|Delete|Authorize|Revoke)/i.test(x)) && st.Resource === '*')).toEqual([]);
  });

  test('the image is built for the platform the task runs on (arm64)', () => {
    const app = new App({ context, analyticsReporting: true });
    buildLoadtestApp(app, example);
    const assembly = app.synth();
    const manifests = assembly.artifacts.filter((a) => a.manifest.type === 'cdk:asset-manifest');
    const images = manifests.flatMap((m) => Object.values(JSON.parse(fs.readFileSync(path.join(assembly.directory, (m.manifest.properties as { file: string }).file), 'utf8')).dockerImages ?? {}));
    expect(images.map((i: any) => i.source.platform)).toEqual(['linux/arm64']);
  });

  test('the image runs as a user that is not root', () => {
    const lines = fs.readFileSync(path.join(__dirname, '..', '..', 'acceptance', 'Dockerfile'), 'utf8').split('\n').map((l) => l.trim());
    const lastFrom = lines.map((l) => /^FROM\s/i.test(l)).lastIndexOf(true);
    const user = lines.slice(lastFrom).find((l) => /^USER\s/i.test(l));
    expect(user).toBeDefined();
    expect(user!.split(/\s+/)[1]).not.toMatch(/^(root|0)(:|$)/);
    expect(lines.indexOf(user!)).toBeLessThan(lines.findIndex((l) => /^ENTRYPOINT\s/i.test(l)));
    expect(GENERATOR.user).not.toMatch(/^(root|0)(:|$)/);
  });

  test('outputs the orchestrator reads by name', () => {
    expect(Object.keys(lt.Outputs).sort()).toEqual(['Cluster', 'ContainerName', 'LogGroup', 'MaxTasks', 'OutsiderSecurityGroup', 'PrefixList', 'SecurityGroup', 'Subnets', 'TaskDefinition', 'TcpOnlySecurityGroup']);
  });

  test('a target file is checked before anything is built', () => {
    expect(() => loadTarget(undefined)).toThrow(/pass -c target=<name>/);
    expect(() => loadTarget('nosuch')).toThrow(/acceptance\/config\/nosuch.json does not exist/);
    expect(() => loadTarget('../../package')).toThrow(/-c target="..\/..\/package": target name must be/);
  });

  // regression: V-L2a (2026-11-19) found no test that tells the two target loaders apart; the suite's test reads the same file.
  test('the generator names the problems of the shared target cases (acceptance/test/target-cases.json)', () => {
    const { cases } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'acceptance', 'test', 'target-cases.json'), 'utf8')) as { cases: { case: string; name: string; target: unknown; generator: string[] }[] };
    for (const c of cases) {
      let message = '';
      try {
        parseTarget(c.name, c.target);
      } catch (e) {
        message = (e as Error).message;
      }
      const problems = message ? message.split('\n  - ').slice(1) : [];
      expect({ case: c.case, count: problems.length }).toEqual({ case: c.case, count: c.generator.length });
      c.generator.forEach((p, i) => expect({ case: c.case, problem: problems[i] }).toEqual({ case: c.case, problem: expect.stringContaining(p) }));
    }
  });

  test('a version 1 target (L1) is converted and builds the same stack', () => {
    const v2 = raw();
    const v1 = {
      account: v2.aws.account, region: v2.aws.region, platform: v2.platform, origin: v2.greenlight.url, bbbApi: v2.bbbApi.url,
      secrets: { bbbApiSecretArn: v2.bbbApi.secret.secretArn, greenlightAdminSecretArn: v2.greenlight.admin.secretArn, kmsKeyArn: v2.aws.kmsKeyArn },
      admit: v2.network.admit, hostFilter: v2.hosts.ec2Filter, maxTasks: v2.load.maxTasks,
    };
    expect(parseTarget('example', v1)).toEqual(example);
  });
});
