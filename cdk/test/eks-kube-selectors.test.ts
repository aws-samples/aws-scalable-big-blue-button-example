import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig } from '../lib/config';
import { REPO_ROOT } from '../lib/upstream-image';

// owner-order: 2026-12-02 ("mach EKS und Collabora fertig"; EKS landing plan, proof run PE1)
// regression: PE1e finding F7, the scaler's kube read found 0 slot Deployments on stage pe1
// Landing F7 (stage pe1, 2026-12-05). automation src/kube.ts listed the slot Deployments by
// app.kubernetes.io/name=bbb-slot, a label only their pod templates carried; the scaler saw no slot and the generation
// guard saw none running. Every test of automation seeded its fake objects with the label, so nothing failed offline.
// Here the real kube function (fixtures/kube-cross-check.mjs) reads a Kubernetes API that holds exactly what the
// Custom::K8sApply resources of each eks variant apply (plus the pods and nodes their controllers make), and each
// selector, name and namespace it uses must select exactly the objects it is for. The Terraform form has the same
// manifests (tools/parity-check.mjs compares them) and its own assertions on the same selector
// (terraform/tests/k8s-slots.tftest.hcl, turn-eks.tftest.hcl).

const EKS_VARIANTS = fs.readdirSync(path.join(CONFIG_DIR, 'valid')).filter((f) => /^eks.*\.json$/.test(f)).map((f) => f.replace(/\.json$/, '')).sort();
const text = (v: any): string => (typeof v === 'string' ? v : v['Fn::Join'] ? v['Fn::Join'][1].map(text).join(v['Fn::Join'][0]) : `<${Object.keys(v)[0]}>`);
type Obj = Record<string, any>;

interface Request { method: string; path: string; selector?: string; items?: string[] }
interface Seen {
  namespace: string;
  turnRole: string;
  error?: string;
  calls: Record<'scaler' | 'guard', { requests: Request[]; world: { deployments: { slot: string }[]; pods: { slot: string; node?: string }[]; nodes: { name: string; nodePool?: string }[]; bindings?: { slot: string }[] } }>;
  writes: { request: Obj; result?: { done: string }; error?: string; requests: Request[] }[];
}

/** The resources of every stack of config/valid/<variant>.json, by stack. */
function synth(variant: string): Record<string, Obj>[] {
  const app = new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' }, analyticsReporting: true });
  const stacks = buildApp(app, loadConfig(variant, path.join(CONFIG_DIR, 'valid')));
  app.synth();
  return Object.values(stacks).map((s) => (Template.fromStack(s as any).toJSON() as { Resources: Record<string, Obj> }).Resources);
}

/** The kube function of automation src/kube.ts on the cluster of `manifests`. */
function crossCheck(manifests: Obj[]): Seen {
  return JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'fixtures', 'kube-cross-check.mjs')], { cwd: path.join(REPO_ROOT, 'automation'), input: JSON.stringify(manifests) }).toString());
}

/** The Kubernetes groups of the kube function with KUBE_CALLS `calls`: its role's access entries in the same stack. */
function groupsOf(stacks: Record<string, Obj>[], calls: string): string[] {
  return stacks.flatMap((r) => Object.values(r).filter((f) => f.Type === 'AWS::Lambda::Function' && f.Properties.Environment?.Variables?.KUBE_CALLS === calls)
    .flatMap((f) => Object.values(r).filter((a) => a.Type === 'AWS::EKS::AccessEntry' && JSON.stringify(a.Properties.PrincipalArn) === JSON.stringify(f.Properties.Role))
      .flatMap((a) => a.Properties.KubernetesGroups as string[])));
}

/** A request path as RBAC reads it. */
function attributes(r: Request): { verb: string; group: string; resource: string; namespace?: string; name?: string } {
  const parts = r.path.split('/').filter(Boolean);
  const group = parts[0] === 'api' ? '' : parts[1];
  let rest = parts.slice(parts[0] === 'api' ? 2 : 3);
  let namespace: string | undefined;
  if (rest[0] === 'namespaces' && rest.length > 2) { namespace = rest[1]; rest = rest.slice(2); }
  const [plural, name, sub] = rest;
  const verb = r.method === 'GET' ? (name === undefined ? 'list' : 'get') : r.method.toLowerCase();
  return { verb, group, resource: sub ? `${plural}/${sub}` : plural, ...(namespace ? { namespace } : {}), ...(name ? { name } : {}) };
}

/** Whether the RBAC objects of `manifests` let a member of `groups` make request `r` (bindings to groups only). */
function allowed(manifests: Obj[], groups: readonly string[], r: Request): boolean {
  const a = attributes(r);
  const bound = (b: Obj) => (b.subjects ?? []).some((s: Obj) => s.kind === 'Group' && groups.includes(s.name));
  const roles = [
    ...manifests.filter((b) => b.kind === 'ClusterRoleBinding' && bound(b)).map((b) => manifests.find((x) => x.kind === 'ClusterRole' && x.metadata.name === b.roleRef.name)),
    ...(a.namespace === undefined ? [] : manifests.filter((b) => b.kind === 'RoleBinding' && b.metadata.namespace === a.namespace && bound(b))
      .map((b) => manifests.find((x) => x.kind === b.roleRef.kind && x.metadata.name === b.roleRef.name && (b.roleRef.kind === 'ClusterRole' || x.metadata.namespace === a.namespace)))),
  ].filter(Boolean) as Obj[];
  return roles.some((role) => (role.rules ?? []).some((rule: Obj) => (rule.apiGroups ?? []).some((g: string) => g === '*' || g === a.group)
    && (rule.resources ?? []).some((x: string) => x === '*' || x === a.resource)
    && (rule.verbs ?? []).some((v: string) => v === '*' || v === a.verb)
    && (rule.resourceNames === undefined || (a.name !== undefined && rule.resourceNames.includes(a.name)))));
}

describe.each(EKS_VARIANTS)('kube function on the objects of %s', (variant) => {
  const stacks = synth(variant);
  const manifests: Obj[] = stacks.flatMap((r) => Object.values(r).filter((x) => x.Type === 'Custom::K8sApply').flatMap((x) => JSON.parse(text(x.Properties.Manifests))));
  /** The slots the stage has: the generation guard's Slots, as Media hands them to it. */
  const slots: string[] = stacks.flatMap((r) => Object.values(r).filter((x) => x.Type === 'Custom::GenerationGuard' && x.Properties.KubeFunction !== undefined).flatMap((x) => x.Properties.Slots)).sort();
  const seen = crossCheck(manifests);
  const ns = seen.namespace;

  test('the stage has slots and the kube function ran without an error', () => {
    expect(slots.length).toBeGreaterThan(0);
    expect(seen.error).toBeUndefined();
  });

  test.each(['scaler', 'guard'] as const)('read (%s): the Deployment and pod selectors select exactly the slot Deployments and their pods', (calls) => {
    const { requests, world } = seen.calls[calls];
    const list = (plural: string) => requests.filter((r) => r.method === 'GET' && r.path.endsWith(`/namespaces/${ns}/${plural}`));
    const deployments = list('deployments');
    const pods = list('pods');
    expect(deployments).toHaveLength(1);
    expect(pods).toHaveLength(1);
    expect(deployments[0].items).toEqual(slots.map((s) => `Deployment ${ns}/slot-${s}`));
    expect(pods[0].items).toEqual(slots.map((s) => `Pod ${ns}/slot-${s}-7d4b9c8f6d-q2x7z`));
    expect(world.deployments.map((d) => d.slot).sort()).toEqual(slots);
    expect(world.pods.map((p) => p.slot).sort()).toEqual(slots);
    // The node of every slot pod, never the frontend's: the own-hosts list and the host age read them.
    const nodes = new Map(world.nodes.map((n) => [n.name, n]));
    for (const p of world.pods) expect(nodes.get(p.node!)?.nodePool).toMatch(/^bbb-g[1-9][0-9]*$/);
    expect(world.nodes.filter((n) => !/^bbb-g[1-9][0-9]*$/.test(n.nodePool ?? '') && n.nodePool !== seen.turnRole)).toEqual([]);
  });

  // F7 verification N1: the fake API above makes each pod from the template's labels and never reads spec.selector.
  // Kubernetes refuses a Deployment whose selector its template's labels do not match, and spec.selector cannot
  // change on an existing stage; so it stays exactly bbb-slot, and the pods it selects carry what the kube function
  // lists them by.
  test('spec.selector of every slot Deployment is bbb-slot alone and selects the pods the kube function lists', () => {
    const podSelector = seen.calls.scaler.requests.find((r) => r.method === 'GET' && r.path.endsWith(`/namespaces/${ns}/pods`))!.selector!;
    const wanted = Object.fromEntries(podSelector.split(',').map((kv) => kv.split('=')));
    const deployments = manifests.filter((m) => m.kind === 'Deployment' && m.metadata.namespace === ns);
    expect(deployments.map((d) => d.metadata.name).sort()).toEqual(slots.map((s) => `slot-${s}`));
    for (const d of deployments) {
      const slot = d.metadata.name.replace(/^slot-/, '');
      const labels = d.spec.template.metadata.labels;
      expect(d.spec.selector).toEqual({ matchLabels: { 'bbb-slot': slot } });
      expect(labels).toMatchObject(d.spec.selector.matchLabels);
      expect(labels).toMatchObject(wanted);
    }
  });

  test('read (scaler): two TargetGroupBindings per slot; the guard reads none', () => {
    const bindings = seen.calls.scaler.world.bindings ?? [];
    expect(slots.flatMap((s) => bindings.filter((b) => b.slot === s).length === 2 ? [] : [s])).toEqual([]);
    expect(bindings).toHaveLength(2 * slots.length);
    expect(seen.calls.guard.world.bindings).toBeUndefined();
  });

  test('read: the nodes of coturn are in the NodePool the own-hosts list reads as TURN (prefix-list.ts TURN_ROLE)', () => {
    const coturn = manifests.find((m) => m.kind === 'Deployment' && m.metadata.name === 'coturn');
    const turnNodes = seen.calls.scaler.world.nodes.filter((n) => n.nodePool === seen.turnRole);
    if (coturn === undefined) {
      expect(turnNodes).toEqual([]);
      return;
    }
    expect(coturn.spec.template.spec.nodeSelector['karpenter.sh/nodepool']).toBe(seen.turnRole);
    expect(turnNodes).toHaveLength(1);
  });

  test('scale, annotate and release address the slot Deployment and pod the read returned', () => {
    expect(seen.writes.map((w) => `${w.request.op} ${w.request.slot}: ${w.error ?? w.result!.done}`).sort())
      .toEqual(slots.flatMap((s) => [`scale ${s}: scaled`, `annotate ${s}: annotated`, `release ${s}: deleted`]).sort());
  });

  test.each(['scaler', 'guard'] as const)('RBAC lets the Kubernetes group of the %s kube function make every request it made', (calls) => {
    const groups = groupsOf(stacks, calls);
    expect(groups).toHaveLength(1);
    const made = [...seen.calls[calls].requests, ...(calls === 'scaler' ? seen.writes.flatMap((w) => w.requests) : [])];
    expect(made.length).toBeGreaterThan(0);
    expect(made.filter((r) => !allowed(manifests, groups, r)).map((r) => `${r.method} ${r.path}`)).toEqual([]);
  });
});
