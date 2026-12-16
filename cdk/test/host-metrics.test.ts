import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { HOST_METRICS_ASSETS, HOST_METRICS_NAMESPACE, withHostMetrics } from '../lib/bbb-host';
import { CONFIG_DIR, hostMetricsOn, loadConfig, parseConfig } from '../lib/config';

/** Host metrics (landing S1-01a): the CloudWatch agent on the BigBlueButton slot hosts and the TURN hosts, only with hostMetrics. */
// owner-order: 2026-11-24 (S1 landing plan approved, S1-01a: host memory and the ENA allowance counters, switch default off)

const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });

function build(change: (raw: Record<string, any>) => void = () => undefined): any {
  const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));
  change(raw);
  return Template.fromStack(buildApp(newApp(), parseConfig(stage, raw)).Media).toJSON();
}

type Resource = { Type: string; Properties: any };
const decode = (userData: string) => zlib.gunzipSync(Buffer.from(userData, 'base64')).toString('utf8');
const entries = (t: any, type: string): [string, Resource][] => Object.entries(t.Resources as Record<string, Resource>).filter(([, r]) => r.Type === type);
/** logical id -> the cloud-config the launch template boots. */
const cloudConfigs = (t: any): Record<string, string> =>
  Object.fromEntries(entries(t, 'AWS::EC2::LaunchTemplate').map(([id, r]) => [id, decode(r.Properties.LaunchTemplateData.UserData)]));
/** logical id -> properties of the roles EC2 instances take (slot hosts and TURN hosts). */
const hostRoles = (t: any): Record<string, any> =>
  Object.fromEntries(entries(t, 'AWS::IAM::Role').filter(([, r]) => JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes('ec2.amazonaws.com')).map(([id, r]) => [id, r.Properties]));

const AGENT_FILE = path.join(HOST_METRICS_ASSETS, 'cloudwatch-agent.json');
const PART = fs.readFileSync(path.join(HOST_METRICS_ASSETS, 'cloud-config-part.yaml'), 'utf8');
const STATEMENT = { Action: 'cloudwatch:PutMetricData', Effect: 'Allow', Resource: '*', Condition: { StringEquals: { 'cloudwatch:namespace': 'BBB/Host' } } };

describe('host metrics: the switch', () => {
  test('absent and false are off, true is on; config/example.json has it off', () => {
    expect(hostMetricsOn({})).toBe(false);
    expect(hostMetricsOn({ hostMetrics: false })).toBe(false);
    expect(hostMetricsOn({ hostMetrics: true })).toBe(true);
    expect(loadConfig('example', CONFIG_DIR).hostMetrics).toBe(false);
    expect(hostMetricsOn(loadConfig('host-metrics', `${CONFIG_DIR}/valid`))).toBe(true);
  });

  test('a value other than true or false is refused', () => {
    expect(() => loadConfig('host-metrics-type', `${CONFIG_DIR}/invalid`)).toThrow('hostMetrics must be boolean');
  });
});

describe('host metrics: the agent', () => {
  test('memory and the three ENA allowance counters, every 60 s, into BBB/Host by instance, as the agent user cwagent', () => {
    expect(HOST_METRICS_NAMESPACE).toBe('BBB/Host');
    expect(JSON.parse(fs.readFileSync(AGENT_FILE, 'utf8'))).toEqual({
      agent: { metrics_collection_interval: 60, omit_hostname: true, run_as_user: 'cwagent' },
      metrics: {
        namespace: 'BBB/Host',
        append_dimensions: { InstanceId: '${aws:InstanceId}' },
        metrics_collected: {
          mem: { measurement: ['mem_used_percent'] },
          ethtool: { metrics_include: ['bw_in_allowance_exceeded', 'bw_out_allowance_exceeded', 'pps_allowance_exceeded'] },
        },
      },
    });
  });

  test('the part continues write_files with the agent file, installs the package and runs the one command that starts it', () => {
    const lines = PART.split('\n');
    expect(lines.filter((l) => /^[a-z_]+:/.test(l))).toEqual(['packages:', 'runcmd:']);
    expect(lines.filter((l) => /^ {2}- /.test(l))).toEqual([
      '  - path: /etc/bbb/cloudwatch-agent.json',
      '  - amazon-cloudwatch-agent',
      '  - [/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl, -a, fetch-config, -m, ec2, -s, -c, "file:/etc/bbb/cloudwatch-agent.json"]',
    ]);
    expect(PART).toContain('  - path: /etc/bbb/cloudwatch-agent.json\n    permissions: "0644"\n    content: ${agent_config}\npackages:\n');
  });

  test('withHostMetrics: off gives the cloud-config byte for byte, on appends the part with the agent file as a JSON string', () => {
    const base = '#cloud-config\nwrite_files:\n  - path: /etc/x\n    content: "y"\n';
    expect(withHostMetrics(base, false)).toBe(base);
    expect(withHostMetrics(base, true)).toBe(base + PART.replace('${agent_config}', JSON.stringify(fs.readFileSync(AGENT_FILE, 'utf8'))));
    expect(() => withHostMetrics('#cloud-config', true)).toThrow(/line break/);
  });
});

describe('host metrics off (config/example.json)', () => {
  const md = build();

  test('no host boots the agent, and the host roles keep only the ECS agent', () => {
    const configs = cloudConfigs(md);
    expect(Object.keys(configs)).toHaveLength(4);
    for (const c of Object.values(configs)) expect(c).not.toMatch(/cloudwatch|packages:|runcmd:/);
    const roles = hostRoles(md);
    expect(Object.keys(roles)).toHaveLength(2);
    for (const r of Object.values(roles)) {
      expect(r.Policies.map((p: any) => p.PolicyName)).toEqual(['ecs-agent']);
      expect(JSON.stringify(r.Policies)).not.toContain('cloudwatch:');
      expect(r.Description).toMatch(/ \(ECS agent only\)$/);
    }
  });
});

describe('host metrics on', () => {
  const off = build();
  const on = build((r) => { r.hostMetrics = true; });

  test('the three slot hosts and the TURN hosts boot their own cloud-config with the agent part after it', () => {
    const before = cloudConfigs(off);
    const after = cloudConfigs(on);
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    expect(Object.keys(after).filter((id) => id.startsWith('Turn'))).toHaveLength(1);
    expect(Object.keys(after).filter((id) => id.startsWith('Generationg1'))).toHaveLength(3);
    for (const [id, c] of Object.entries(after)) {
      expect(c).toBe(withHostMetrics(before[id], true));
      const lines = c.split('\n');
      const at = lines.indexOf('  - path: /etc/bbb/cloudwatch-agent.json');
      expect(JSON.parse(lines[at + 2].replace(/^ {4}content: /, ''))).toBe(fs.readFileSync(AGENT_FILE, 'utf8'));
      expect(lines.filter((l) => l === 'write_files:')).toHaveLength(1);
    }
  });

  test('each host role: ecs-agent unchanged, and a policy host-metrics with PutMetricData into BBB/Host only', () => {
    const before = hostRoles(off);
    const after = hostRoles(on);
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    expect(Object.keys(after)).toHaveLength(2);
    for (const [id, r] of Object.entries(after)) {
      expect(r.Policies.map((p: any) => p.PolicyName)).toEqual(['ecs-agent', 'host-metrics']);
      expect(r.Policies[0]).toEqual(before[id].Policies[0]);
      expect(r.Policies[1].PolicyDocument.Statement).toEqual([STATEMENT]);
      expect(r.ManagedPolicyArns).toBeUndefined();
      expect(r.Description).toBe(before[id].Description.replace(/\(ECS agent only\)$/, '(ECS agent and CloudWatch agent only)'));
    }
  });

  test('nothing else in the Media stack changes: no other role, policy, security group, rule or resource', () => {
    const changed = new Set([...Object.keys(cloudConfigs(on)), ...Object.keys(hostRoles(on))]);
    const rest = (t: any) => Object.fromEntries(Object.entries(t.Resources).filter(([id]) => !changed.has(id)));
    expect(rest(on)).toEqual(rest(off));
    for (const id of Object.keys(cloudConfigs(on))) {
      const { UserData: a, ...lt } = on.Resources[id].Properties.LaunchTemplateData;
      const { UserData: b, ...ltOff } = off.Resources[id].Properties.LaunchTemplateData;
      expect(lt).toEqual(ltOff);
      expect(a).not.toBe(b);
    }
  });
});
