import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig } from '../lib/config';

// owner-order: 2026-12-02 ("mach EKS und Collabora fertig"; EKS landing plan, proof run PE1)
// regression: F2 verifier finding 1, K8sApplyFrontend failing after RETRY_MS on the CloudWatch operator's webhooks
// Landing F3 (F2 verifier, finding 1): the EKS API server calls an add-on's admission webhooks at the pods that serve
// them. A dropped connection costs the webhook's full timeout on every matching write (failurePolicy Ignore), and the
// applier's client gave up at 10 s. For every pinned add-on (eks.lock.json) this test takes the webhook servers of
// fixtures/addon-webhooks.json (read from the chart at the pin's tag), finds the NodePools whose taints the server
// tolerates, and requires an ingress rule from the control plane group to the security group of each such NodePool's
// NodeClass on the server's target port, in every eks variant of config/valid.

const REPO = path.join(__dirname, '..', '..');
const read = (p: string) => JSON.parse(fs.readFileSync(path.join(REPO, p), 'utf8'));
const FIXTURE = read('cdk/test/fixtures/addon-webhooks.json');
const LOCK = read('eks.lock.json');
const VALID = path.join(CONFIG_DIR, 'valid');
const VARIANTS = fs.readdirSync(VALID).filter((f) => /^eks.*\.json$/.test(f)).map((f) => f.replace(/\.json$/, '')).sort();

interface Toleration { key?: string; operator?: 'Exists' | 'Equal'; value?: string; effect?: string }
interface Taint { key: string; value?: string; effect: string }
interface Server { name: string; targetPort: number; tolerations: Toleration[] }
interface Webhook { name: string; server: string; timeoutSeconds: number; failurePolicy: string }

/** Kubernetes' toleration rule: a taint is tolerated by a toleration with its key (or none and Exists), value and effect. */
function tolerates(tolerations: readonly Toleration[], taint: Taint): boolean {
  return tolerations.some((t) => (t.effect === undefined || t.effect === '' || t.effect === taint.effect)
    && (t.key === undefined || t.key === '' ? t.operator === 'Exists' : t.key === taint.key && (t.operator === 'Exists' || (t.value ?? '') === (taint.value ?? ''))));
}

/** The smallest client timeout of a Kubernetes call: TIMEOUT_MS of automation/src/k8s.ts (the scaler and the guard). */
function clientTimeoutMs(): number {
  const m = /^export const TIMEOUT_MS = ([0-9_]+);$/m.exec(fs.readFileSync(path.join(REPO, 'automation', 'src', 'k8s.ts'), 'utf8'));
  if (!m) throw new Error('automation/src/k8s.ts has no TIMEOUT_MS line');
  return Number(m[1].replace(/_/g, ''));
}

/** A CloudFormation value as text: <Import:name>, <Att:id.attr>, <Ref:id>. */
const text = (v: any): string => (typeof v === 'string' ? v : v.Ref ? `<Ref:${v.Ref}>` : v['Fn::GetAtt'] ? `<Att:${v['Fn::GetAtt'].join('.')}>`
  : v['Fn::ImportValue'] ? `<Import:${v['Fn::ImportValue']}>` : v['Fn::Join'][1].map(text).join(v['Fn::Join'][0]));

function synth(variant: string) {
  const app = new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' } });
  const stacks = buildApp(app, loadConfig(variant, VALID), {});
  app.synth();
  const templates = Object.fromEntries(Object.entries(stacks).map(([k, s]) => [k, Template.fromStack(s as any).toJSON()]));
  const network = templates.Network;
  // An export of the Network stack -> the logical id of the security group it names.
  const exports = new Map<string, string>();
  for (const o of Object.values<any>(network.Outputs ?? {})) {
    const att = o.Value?.['Fn::GetAtt'];
    if (o.Export && att && att[1] === 'GroupId') exports.set(o.Export.Name, att[0]);
  }
  const group = (v: string): string => {
    const m = /^<Import:(.+)>$/.exec(v);
    const id = m ? exports.get(m[1]) : undefined;
    if (!id || network.Resources[id]?.Type !== 'AWS::EC2::SecurityGroup') throw new Error(`${variant}: ${v} is no security group of the Network stack`);
    return id;
  };
  const manifests: any[] = Object.values(templates).flatMap((t: any) => Object.values<any>(t.Resources).filter((r) => r.Type === 'Custom::K8sApply').flatMap((r) => JSON.parse(text(r.Properties.Manifests))));
  const nodeClasses = new Map<string, string[]>(manifests.filter((m) => m.kind === 'NodeClass').map((m) => [m.metadata.name, m.spec.securityGroupSelectorTerms.map((t: any) => group(t.id))]));
  const nodePools = manifests.filter((m) => m.kind === 'NodePool').map((m) => ({
    name: m.metadata.name as string, taints: (m.spec.template.spec.taints ?? []) as Taint[], groups: nodeClasses.get(m.spec.template.spec.nodeClassRef.name) ?? [],
  }));
  const [controlPlane] = Object.entries<any>(network.Resources).find(([, r]) => r.Type === 'AWS::EC2::SecurityGroup' && /^EKS control plane/.test(r.Properties.GroupDescription))!;
  const ingress = Object.values<any>(network.Resources).filter((r) => r.Type === 'AWS::EC2::SecurityGroupIngress').map((r) => r.Properties);
  /** True when the control plane group reaches `port` (TCP) on security group `id`. */
  const reaches = (id: string, port: number) => ingress.some((p) => p.GroupId?.['Fn::GetAtt']?.[0] === id && p.SourceSecurityGroupId?.['Fn::GetAtt']?.[0] === controlPlane
    && (p.IpProtocol === 'tcp' || p.IpProtocol === '-1') && p.FromPort <= port && port <= p.ToPort);
  return { nodePools, reaches, ingress, controlPlane, network, templates };
}

/** Every pinned add-on's webhook server, the NodePools it can run on, and whether the control plane reaches it there. */
function targets(built: ReturnType<typeof synth>) {
  return Object.entries<any>(FIXTURE.addons).flatMap(([addon, a]) => (a.servers as Server[]).flatMap((s) => built.nodePools
    .filter((p) => p.taints.every((t) => t.effect === 'PreferNoSchedule' || tolerates(s.tolerations, t)))
    .flatMap((p) => p.groups.map((g) => ({ addon, server: s.name, port: s.targetPort, pool: p.name, group: g, open: built.reaches(g, s.targetPort) })))));
}

describe('platform eks: the control plane reaches every admission webhook of the pinned add-ons (F3)', () => {
  test('the test data covers exactly the pinned add-ons, at their pinned versions, and names a server for every webhook', () => {
    expect(Object.keys(FIXTURE.addons).sort()).toEqual(Object.keys(LOCK.addons).sort());
    for (const [name, a] of Object.entries<any>(FIXTURE.addons)) {
      expect([name, a.version]).toEqual([name, LOCK.addons[name].version]);
      const servers = new Set((a.servers as Server[]).map((s) => s.name));
      for (const w of a.webhooks as Webhook[]) expect([w.name, servers.has(w.server)]).toEqual([w.name, true]);
    }
    // What the chart of the CloudWatch add-on registers (operator-webhook.yaml): five mutating, four validating, 10 s.
    const cw = FIXTURE.addons['amazon-cloudwatch-observability'];
    expect(cw.webhooks.map((w: Webhook) => `${w.name} ${w.timeoutSeconds} ${w.failurePolicy}`)).toHaveLength(9);
    expect(cw.servers.map((s: Server) => [s.name, s.targetPort, s.tolerations])).toEqual([['amazon-cloudwatch-observability-controller-manager', 9443, []]]);
  });

  test('the toleration rule: no toleration keeps a server off a tainted pool, Exists without a key tolerates every taint', () => {
    const media = { key: 'bbb-generation', value: 'g1', effect: 'NoSchedule' };
    expect(tolerates([], media)).toBe(false);
    expect(tolerates([{ operator: 'Exists' }], media)).toBe(true);
    expect(tolerates([{ key: 'bbb-generation', operator: 'Equal', value: 'g2' }], media)).toBe(false);
    expect(tolerates([{ key: 'bbb-generation', operator: 'Equal', value: 'g1', effect: 'NoExecute' }], media)).toBe(false);
    expect(tolerates([{ key: 'bbb-generation', operator: 'Exists', effect: 'NoSchedule' }], media)).toBe(true);
    expect(tolerates([{ key: 'bbb-role', operator: 'Exists' }], media)).toBe(false);
    expect(tolerates([{ key: 'bbb-role', operator: 'Equal', value: 'g1' }], media)).toBe(false);
  });

  const timeoutMs = clientTimeoutMs();
  describe.each(VARIANTS)('config/valid/%s.json', (variant) => {
    const built = synth(variant);
    const found = targets(built);

    test('the operator\'s webhook server runs only on the untainted pool frontend, whose nodes carry the task group', () => {
      expect(found.map((t) => `${t.server} ${t.pool} ${t.port}`)).toEqual(['amazon-cloudwatch-observability-controller-manager frontend 9443']);
      expect(built.network.Resources[found[0].group].Properties.GroupDescription).toMatch(/Greenlight and Scalelite/);
    });

    test('the control plane group reaches each webhook target port on each group such a server can run on, from the group and no address', () => {
      expect(found.filter((t) => !t.open)).toEqual([]);
      const webhookRules = built.ingress.filter((p) => p.FromPort === 9443 || p.ToPort === 9443);
      expect(webhookRules.map((p) => [p.IpProtocol, p.FromPort, p.ToPort, p.CidrIp, p.SourceSecurityGroupId?.['Fn::GetAtt']?.[0]]))
        .toEqual([['tcp', 9443, 9443, undefined, built.controlPlane]]);
    });

    // With the webhooks reachable, the operator's pod webhook would put Application Signals into every workload behind
    // a Service (auto monitor, on by default since add-on 5.0.0): the configuration turns it off, written out.
    test('the CloudWatch add-on runs with container logs on and Application Signals\' auto monitor off', () => {
      const addons = Object.values<any>(built.templates.Frontend.Resources).filter((r) => r.Type === 'AWS::EKS::Addon' && r.Properties.AddonName === 'amazon-cloudwatch-observability');
      expect(addons.map((a) => JSON.parse(a.Properties.ConfigurationValues))).toEqual([{ containerLogs: { enabled: true }, manager: { applicationSignals: { autoMonitor: { monitorAllServices: false } } } }]);
    });

    test('no webhook whose timeout is at or above the smallest client timeout sits on a closed port', () => {
      const closed = new Set(found.filter((t) => !t.open).map((t) => t.server));
      const slow = Object.values<any>(FIXTURE.addons).flatMap((a) => (a.webhooks as Webhook[]).filter((w) => closed.has(w.server) && w.timeoutSeconds * 1000 >= timeoutMs));
      expect(slow.map((w) => w.name)).toEqual([]);
    });
  });
});
