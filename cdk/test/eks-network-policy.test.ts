import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig } from '../lib/config';
import { EKS_ADDONS } from '../lib/eks-cluster-stack';
import { REPO_ROOT } from '../lib/upstream-image';

// owner-order: 2026-12-02 ("mach EKS und Collabora fertig"; EKS landing plan, proof run PE1)
// regression: PE1b finding F2, the add-on pods on the bbb-frontend node cut off from the Kubernetes API
// Landing F2 (stage pe1, 2026-12-04, PE1b finding F2). The NodeClass bbb-frontend set `networkPolicy: DefaultDeny`, so
// Auto Mode denied every pod on those nodes all traffic no NetworkPolicy allows. The add-ons' pods (the frontend node
// is the only one without a taint) had no policy and timed out on the Kubernetes API; amazon-cloudwatch-observability
// stayed CREATING and the Frontend stack hung. These tests read every NodeClass, NetworkPolicy, admission binding and
// pod template the applier gets in all stacks of the eks variants, and the raw templates of assets/k8s.

/**
 * The namespaces of the add-ons of eks.lock.json, as measured on stage pe1 (landings/PE1b/f2-cluster.txt): not in the
 * repository, the add-ons bring them. `hostNetwork`: the add-on runs pods with the host network there (efs-csi-node,
 * fluent-bit); a NodeClass default does not apply to them, the admission binding must leave them out.
 */
const ADDON_NAMESPACES: Record<(typeof EKS_ADDONS)[number], { namespace: string; hostNetwork: boolean }> = {
  'aws-efs-csi-driver': { namespace: 'kube-system', hostNetwork: true },
  'aws-secrets-store-csi-driver-provider': { namespace: 'aws-secrets-manager', hostNetwork: false },
  'amazon-cloudwatch-observability': { namespace: 'amazon-cloudwatch', hostNetwork: true },
};
const EKS_VARIANTS = fs.readdirSync(path.join(CONFIG_DIR, 'valid')).filter((f) => /^eks.*\.json$/.test(f)).map((f) => f.replace(/\.json$/, '')).sort();

/** A CloudFormation value with each intrinsic replaced by a placeholder string: only the manifests' shape is read here. */
const text = (v: any): string => (typeof v === 'string' ? v : v['Fn::Join'] ? v['Fn::Join'][1].map(text).join(v['Fn::Join'][0]) : `<${Object.keys(v)[0]}>`);

/** Every object every Custom::K8sApply of the stacks of config/valid/<variant>.json applies. */
function applied(variant: string): any[] {
  const app = new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' }, analyticsReporting: true });
  const stacks = buildApp(app, loadConfig(variant, path.join(CONFIG_DIR, 'valid')));
  app.synth();
  return Object.values(stacks).flatMap((s) => Object.values(Template.fromStack(s as any).findResources('Custom::K8sApply')))
    .flatMap((r: any) => JSON.parse(text(r.Properties.Manifests)));
}

const WORKLOADS = ['Deployment', 'StatefulSet', 'DaemonSet', 'Job'];
const podSpecs = (list: any[]) => list.filter((m) => WORKLOADS.includes(m.kind)).map((m) => ({ namespace: m.metadata.namespace as string, spec: m.spec.template.spec }));
const egressForAll = (list: any[], namespace: string) => list.some((m) => m.kind === 'NetworkPolicy' && m.metadata.namespace === namespace
  && JSON.stringify(m.spec.podSelector) === '{}' && m.spec.policyTypes.includes('Egress') && (m.spec.egress ?? []).length > 0);

/**
 * The namespaces whose pods a DefaultDeny NodeClass of the list would cut off: for each such NodeClass, each add-on
 * namespace and each namespace of a pod template without the host network that has no NetworkPolicy for all its pods
 * with an egress rule. Host-network pods are left out: the default deny is not configured for them (EKS User Guide,
 * Restrict Pod network traffic, Step 1).
 */
export function starved(list: any[]): string[] {
  const denying = list.filter((m) => m.kind === 'NodeClass' && m.spec.networkPolicy === 'DefaultDeny');
  const namespaces = new Set([
    ...Object.values(ADDON_NAMESPACES).map((a) => a.namespace),
    ...podSpecs(list).filter((p) => p.spec.hostNetwork !== true).map((p) => p.namespace),
  ]);
  return denying.flatMap((c) => [...namespaces].sort().filter((ns) => !egressForAll(list, ns)).map((ns) => `${c.metadata.name}: ${ns}`));
}

describe('platform eks, network policy defaults (landing F2)', () => {
  const lists = Object.fromEntries(EKS_VARIANTS.map((v) => [v, applied(v)]));

  test('the eks variants are the four of config/valid, and the add-on map names every add-on of eks.lock.json', () => {
    expect(EKS_VARIANTS).toEqual(['eks', 'eks-edges', 'eks-no-turn', 'eks-retiring']);
    expect(Object.keys(ADDON_NAMESPACES).sort()).toEqual([...EKS_ADDONS].sort());
  });

  test.each(EKS_VARIANTS)('%s: no NodeClass sets networkPolicy, so every node keeps the default DefaultAllow, and no namespace is cut off', (v) => {
    const classes = lists[v].filter((m) => m.kind === 'NodeClass');
    expect(classes.map((c) => c.metadata.name).sort()).toEqual(v === 'eks-no-turn' ? ['bbb-frontend', 'bbb-media'] : ['bbb-frontend', 'bbb-media', 'bbb-turn']);
    expect(classes.filter((c) => 'networkPolicy' in c.spec).map((c) => c.metadata.name)).toEqual([]);
    expect(starved(lists[v])).toEqual([]);
  });

  test('the check has teeth: DefaultDeny on bbb-frontend cuts off the three add-on namespaces, and only a policy for all their pods lifts it', () => {
    const list = structuredClone(lists.eks);
    list.find((m) => m.kind === 'NodeClass' && m.metadata.name === 'bbb-frontend').spec.networkPolicy = 'DefaultDeny';
    expect(starved(list)).toEqual(['bbb-frontend: amazon-cloudwatch', 'bbb-frontend: aws-secrets-manager', 'bbb-frontend: kube-system']);
    const policy = (namespace: string, podSelector: object, egress: object[]) => ({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'x', namespace }, spec: { podSelector, policyTypes: ['Egress'], egress } });
    // Selecting some pods only, or no egress rule, does not lift it.
    expect(starved([...list, policy('kube-system', { matchLabels: { app: 'efs-csi-controller' } }, [{}]), policy('amazon-cloudwatch', {}, [])])).toHaveLength(3);
    expect(starved([...list, ...['kube-system', 'amazon-cloudwatch', 'aws-secrets-manager'].map((ns) => policy(ns, {}, [{}]))])).toEqual([]);
  });

  test.each(EKS_VARIANTS)('%s: the isolation of bbb-frontend rests on its own policies: deny all in and out for every pod, out only DNS, HTTPS, the data stores and SMTP', (v) => {
    const np = lists[v].filter((m) => m.kind === 'NetworkPolicy');
    // toEqual, not toMatchObject: {} in a subset match would accept any podSelector (mutant M06).
    const deny = np.find((m) => m.metadata.name === 'default-deny');
    expect([deny.metadata.namespace, deny.spec]).toEqual(['bbb-frontend', { podSelector: {}, policyTypes: ['Ingress', 'Egress'] }]);
    // Every NetworkPolicy is in bbb-frontend: one in an add-on's namespace would restrict the add-on pods it selects.
    expect([...new Set(np.map((m) => m.metadata.namespace))]).toEqual(['bbb-frontend']);
    const ports = np.flatMap((m) => (m.spec.egress ?? []).flatMap((e: any) => e.ports.map((p: any) => `${p.protocol}/${p.port}`)));
    expect([...new Set(ports)].sort()).toEqual(['TCP/3000', 'TCP/443', 'TCP/53', 'TCP/5432', 'TCP/587', 'TCP/6379', 'UDP/53']);
  });

  test.each(EKS_VARIANTS)('%s: the admission binding leaves out every add-on namespace with host-network pods, and the product puts no pod there', (v) => {
    const binding = lists[v].find((m) => m.kind === 'ValidatingAdmissionPolicyBinding');
    const [expr] = binding.spec.matchResources.namespaceSelector.matchExpressions;
    expect(expr).toMatchObject({ key: 'kubernetes.io/metadata.name', operator: 'NotIn' });
    for (const a of Object.values(ADDON_NAMESPACES).filter((x) => x.hostNetwork)) expect(expr.values).toContain(a.namespace);
    const addon = new Set(Object.values(ADDON_NAMESPACES).map((a) => a.namespace));
    expect(podSpecs(lists[v]).filter((p) => addon.has(p.namespace))).toEqual([]);
    // Every pod template outside bbb-media and bbb-turn is without the host network, so the bbb-frontend policies hold for it.
    expect(podSpecs(lists[v]).filter((p) => p.spec.hostNetwork === true).map((p) => p.namespace).filter((ns) => !['bbb-media', 'bbb-turn'].includes(ns))).toEqual([]);
  });

  test('assets/k8s: no template sets networkPolicy on a NodeClass (the Terraform form reads the same files)', () => {
    const dir = path.join(REPO_ROOT, 'assets', 'k8s');
    const classes = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).flatMap((f) => (JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as any[])
      .filter((m) => m.kind === 'NodeClass').map((m) => [f, m.metadata.name, m.spec.networkPolicy ?? 'unset']));
    expect(classes).toEqual([['nodeclasses.json', 'bbb-media', 'unset'], ['nodeclasses.json', 'bbb-frontend', 'unset'], ['turn-nodes.json', 'bbb-turn', 'unset']]);
  });
});
