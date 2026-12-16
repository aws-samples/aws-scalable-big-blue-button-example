import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig } from '../lib/config';

// owner-order: 2026-12-02 ("mach EKS und Collabora fertig"; EKS landing plan, proof run PE1c)
// regression: PE1c finding F4, scalelite-nginx as uid 1000 could not write its configuration, pid and temp paths
// Landing F4: every Frontend pod of platform eks is checked against what its pinned image needs at start
// (fixtures/frontend-images.json, read from each image without starting it): the digest is the one the facts were read
// from, Pod Security restricted (non-root), every path the workload writes is writable by the pod's user (its owner and
// mode in the image, or a writable volume mounted there), an emptyDir that hides image files the start reads is filled
// by an init container, and a port below 1024 has the pod sysctl net.ipv4.ip_unprivileged_port_start (a capability
// added for a non-root process is not effective). The mutants at the end show that each rule catches its case.
// regression: PE1d finding F5, the Service scalelite-api put SCALELITE_API_PORT=tcp://<ip>:3000 into the nginx pod
// Landing F5: every pod the applier gets, in any stack, has enableServiceLinks false, and no variable Kubernetes still
// sets (its own Service kubernetes) or would set for a Service of the pod's namespace hides a name the workload's start
// reads (fixtures/frontend-images.json env, read from each image) unless the product sets that name itself.

const REPO = path.join(__dirname, '..', '..');
const read = (p: string) => JSON.parse(fs.readFileSync(path.join(REPO, p), 'utf8'));
const FIXTURE = read('cdk/test/fixtures/frontend-images.json');
const LOCK = read('images.lock.json');
const VALID = path.join(CONFIG_DIR, 'valid');
const VARIANTS = fs.readdirSync(VALID).filter((f) => /^eks.*\.json$/.test(f)).map((f) => f.replace(/\.json$/, '')).sort();
const PORT_SYSCTL = 'net.ipv4.ip_unprivileged_port_start';

interface ImagePath { path: string; owner: [number, number] | null; mode: string | null; content: boolean }
interface Service { namespace: string; name: string; ports: { name?: string; port: number; protocol?: string }[] }
interface Env { apps: Record<string, string[]>; workloads: Record<string, { app: string | null; start: Record<string, string | null> }>; collisions: { workload: string; variable: string; service: string }[] }
interface Facts { env?: Env; images: Record<string, { ref: string; uid: number; gid: number; paths: ImagePath[] }>; workloads: Record<string, { image: string; listens: number[]; writes: string[] }> }

/** A CloudFormation value as text: <Import:name>, <Att:id.attr>, <Ref:id>. */
const text = (v: any): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : v.Ref ? `<Ref:${v.Ref}>` : v['Fn::GetAtt'] ? `<Att:${v['Fn::GetAtt'].join('.')}>`
  : v['Fn::ImportValue'] ? `<Import:${v['Fn::ImportValue']}>` : v['Fn::Join'][1].map(text).join(v['Fn::Join'][0]));

const WORKLOADS = ['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'ReplicaSet', 'Pod'];
/** The pod spec of a workload object. */
const podOf = (m: any) => (m.kind === 'Pod' ? m.spec : m.kind === 'CronJob' ? m.spec.jobTemplate.spec.template.spec : m.spec.template.spec);
interface Synth {
  /** The pod templates of the Frontend layer by workload name. */
  frontend: Record<string, any>;
  /** Every workload object the applier gets from any stack (landing F5), with its namespace and pod spec. */
  all: { stack: string; kind: string; namespace: string; name: string; pod: any }[];
  /** Every Service the applier gets, as Kubernetes reads it for service links. */
  services: Service[];
}
function synth(variant: string): Synth {
  const app = new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' } });
  const stacks: Record<string, any> = buildApp(app, loadConfig(variant, VALID), {});
  app.synth();
  const of = (stack: any) => Object.values<any>(Template.fromStack(stack).toJSON().Resources).filter((r) => r.Type === 'Custom::K8sApply').flatMap((r) => JSON.parse(text(r.Properties.Manifests)));
  const manifests = Object.entries(stacks).filter(([, st]) => st).flatMap(([stack, st]) => of(st).map((m: any) => ({ stack, m })));
  const workloads = manifests.filter(({ m }) => WORKLOADS.includes(m.kind));
  return {
    frontend: Object.fromEntries(workloads.filter(({ stack }) => stack === 'Frontend').map(({ m }) => [m.metadata.name, podOf(m)])),
    all: workloads.map(({ stack, m }) => ({ stack, kind: m.kind, namespace: m.metadata.namespace, name: m.metadata.name, pod: podOf(m) })),
    services: manifests.filter(({ m }) => m.kind === 'Service').map(({ m }) => ({ namespace: m.metadata.namespace, name: m.metadata.name, ports: m.spec.ports })),
  };
}

const SYNTH: Record<string, Synth> = Object.fromEntries(VARIANTS.map((v) => [v, synth(v)]));

/**
 * The docker-link variables kubelet sets for Services (pkg/kubelet/envvars of Kubernetes): for a Service X with a
 * cluster IP, X_SERVICE_HOST, X_SERVICE_PORT, X_SERVICE_PORT_<port name> per named port, X_PORT for the first port,
 * and X_PORT_<port>_<PROTOCOL> with _PROTO, _PORT and _ADDR per port; X is the name in capitals with "-" as "_".
 */
export function linkVariables(services: readonly Service[]): Map<string, string> {
  const out = new Map<string, string>();
  const upper = (n: string) => n.toUpperCase().replace(/-/g, '_');
  for (const s of services) {
    const x = upper(s.name);
    const put = (v: string) => { if (!out.has(v)) out.set(v, s.name); };
    put(`${x}_SERVICE_HOST`);
    s.ports.forEach((p, i) => {
      const at = `${x}_PORT_${p.port}_${(p.protocol ?? 'TCP').toUpperCase()}`;
      if (i === 0) { put(`${x}_SERVICE_PORT`); put(`${x}_PORT`); }
      if (p.name) put(`${x}_SERVICE_PORT_${upper(p.name)}`);
      for (const suffix of ['', '_PROTO', '_PORT', '_ADDR']) put(`${at}${suffix}`);
    });
  }
  return out;
}
/** kubelet sets the API server's Service default/kubernetes (port https 443) in every pod, enableServiceLinks or not. */
const ALWAYS: Service = { namespace: 'default', name: 'kubernetes', ports: [{ name: 'https', port: 443, protocol: 'TCP' }] };

/** The names a workload's start reads, with the default it uses when unset (null: none recorded). */
function reads(env: Env, name: string): Map<string, string | null> | undefined {
  const w = env.workloads[name];
  if (!w) return undefined;
  const out = new Map<string, string | null>((w.app === null ? [] : env.apps[w.app] ?? []).map((n) => [n, null]));
  for (const [n, d] of Object.entries(w.start)) out.set(n, d);
  return out;
}

/** The variables Kubernetes sets over a name the start reads; links: as if the pod had enableServiceLinks true. */
export function collisions(name: string, namespace: string, pod: any, services: readonly Service[], env: Env, links: boolean): { variable: string; service: string; fallback: string | null }[] {
  const read = reads(env, name);
  if (!read) return [];
  const own = new Set<string>((pod.containers[0].env ?? []).map((e: any) => e.name));
  const set = linkVariables([ALWAYS, ...(links ? services.filter((s) => s.namespace === namespace) : [])]);
  return [...read].filter(([v]) => set.has(v) && !own.has(v)).map(([variable, fallback]) => ({ variable, service: set.get(variable)!, fallback }));
}

/** The problems of one pod with service links; none is the pass. frontend: the workload must be in the fixture's env. */
export function serviceLinkProblems(name: string, namespace: string, pod: any, services: readonly Service[], env: Env, frontend: boolean): string[] {
  const out: string[] = [];
  if (pod.enableServiceLinks !== false) out.push(`${namespace}/${name}: enableServiceLinks must be false (Kubernetes puts <SERVICE>_PORT=tcp://<ip>:<port> and the like of every Service of the namespace into the pod)`);
  if (frontend && !reads(env, name)) out.push(`${namespace}/${name}: no workload in the env of fixtures/frontend-images.json (read what its start reads first)`);
  for (const c of collisions(name, namespace, pod, services, env, pod.enableServiceLinks !== false)) {
    out.push(`${namespace}/${name}: Kubernetes sets ${c.variable} (Service ${c.service}), which its start reads${c.fallback === null ? '' : ` (default ${c.fallback})`}`);
  }
  return out;
}

/** Every pod of a variant against the service-link rules, and the fixture's collisions against those links would make. */
export function variantLinkProblems(v: Synth, env: Env): string[] {
  const out = v.all.flatMap((w) => serviceLinkProblems(w.name, w.namespace, w.pod, v.services, env, w.stack === 'Frontend'));
  for (const name of Object.keys(env.workloads)) if (!v.frontend[name]) out.push(`${name}: in the env of fixtures/frontend-images.json, but no Frontend pod`);
  for (const app of new Set(Object.values(env.workloads).map((w) => w.app))) if (app !== null && !env.apps[app]) out.push(`env app ${app}: no names in fixtures/frontend-images.json`);
  const found = v.all.filter((w) => w.stack === 'Frontend').flatMap((w) => collisions(w.name, w.namespace, w.pod, v.services, env, true).map((c) => ({ workload: w.name, variable: c.variable, service: c.service })));
  const key = (c: { workload: string; variable: string; service: string }) => `${c.workload} ${c.variable} ${c.service}`;
  const want = env.collisions.map(key).sort();
  const have = found.map(key).sort();
  if (JSON.stringify(want) !== JSON.stringify(have)) out.push(`with service links the Services would hide [${have.join('; ')}], fixtures/frontend-images.json env.collisions lists [${want.join('; ')}] (read the images again)`);
  return out;
}

const digest = (ref: string) => ref.slice(ref.indexOf('@sha256:') + 1);
const under = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);
/** Unix permission: `bit` 2 is write, 1 is search (x), for the owner, the group or the others. */
function may(entry: ImagePath, uid: number, gid: number, bit: 1 | 2): boolean {
  const perm = parseInt(entry.mode!, 8) & 0o777;
  const shift = uid === entry.owner![0] ? 6 : gid === entry.owner![1] ? 3 : 0;
  return ((perm >> shift) & bit) !== 0;
}

/** The problems of one workload's pod against the image facts; none is the pass. */
export function problems(name: string, pod: any, facts: Facts, lock: any): string[] {
  const out: string[] = [];
  const w = facts.workloads[name];
  if (!w) return [`${name}: no workload in fixtures/frontend-images.json (read its image first)`];
  const image = facts.images[w.image];
  if (image.ref !== lock.images[w.image]?.ref) out.push(`${name}: images.lock.json pins ${lock.images[w.image]?.ref}, the facts were read from ${image.ref}`);
  const [main] = pod.containers;
  if (!String(main.image).endsWith(`@${digest(image.ref)}`)) out.push(`${name}: the pod runs ${main.image}, the facts are of ${digest(image.ref)}`);
  const sc = pod.securityContext ?? {};
  const uid: number = main.securityContext?.runAsUser ?? sc.runAsUser ?? image.uid;
  const gid: number = main.securityContext?.runAsGroup ?? sc.runAsGroup ?? image.gid;
  if (sc.runAsNonRoot !== true || uid === 0) out.push(`${name}: Pod Security restricted (bbb-frontend) needs runAsNonRoot and a uid other than 0, has ${uid}`);
  const volume = (v: string) => pod.volumes.find((x: any) => x.name === v);
  // Ports: a non-root process binds below 1024 only with the pod sysctl; root under drop ALL needs NET_BIND_SERVICE.
  const start = Number((sc.sysctls ?? []).find((s: any) => s.name === PORT_SYSCTL)?.value ?? 1024);
  for (const port of w.listens.filter((p) => p < 1024)) {
    if (uid !== 0 && start > port) out.push(`${name}: uid ${uid} listens on ${port} without ${PORT_SYSCTL} <= ${port}`);
    if (uid === 0 && !(main.securityContext?.capabilities?.add ?? []).includes('NET_BIND_SERVICE')) out.push(`${name}: root listens on ${port} without NET_BIND_SERVICE`);
  }
  // Writes: a writable volume at the path or above it, or the image's owner and mode with every directory above searchable.
  for (const p of w.writes) {
    if (main.volumeMounts.some((m: any) => m.readOnly !== true && under(p, m.mountPath))) continue;
    const entry = image.paths.find((e) => e.path === p);
    if (!entry || entry.owner === null) { out.push(`${name}: writes ${p}, absent in the image, and mounts no writable volume there`); continue; }
    const above = image.paths.filter((e) => e.owner !== null && e.path !== p && under(p, e.path));
    if (!may(entry, uid, gid, 2) || !above.every((e) => may(e, uid, gid, 1))) out.push(`${name}: uid ${uid} gid ${gid} cannot write ${p} (${entry.owner.join('/')} ${entry.mode}) and mounts no writable volume there`);
  }
  // An emptyDir on or above image files the start reads hides them: an init container must fill it.
  for (const m of main.volumeMounts) {
    if (!volume(m.name)?.emptyDir) continue;
    const hidden = image.paths.filter((e) => e.content && under(e.path, m.mountPath));
    if (hidden.length === 0) continue;
    const fillers = (pod.initContainers ?? []).filter((i: any) => i.volumeMounts.some((x: any) => x.name === m.name && x.readOnly !== true));
    if (fillers.length === 0) out.push(`${name}: the emptyDir ${m.name} on ${m.mountPath} hides ${hidden.map((e) => e.path).join(', ')} of the image and no init container fills it`);
  }
  // A seed container copies the image's own files of the path its volume is mounted at.
  for (const i of (pod.initContainers ?? []).filter((x: any) => /-seed$/.test(x.name))) {
    const [into] = i.volumeMounts;
    const at = main.volumeMounts.find((m: any) => m.name === into?.name);
    if (i.image !== main.image || !at || JSON.stringify(i.command) !== JSON.stringify(['cp', '-R', `${at.mountPath}/.`, into.mountPath]) || into.readOnly === true) {
      out.push(`${name}: seed container ${i.name} must copy ${at?.mountPath}/. of the same image into its writable mount`);
    }
  }
  return out;
}

describe('platform eks, Frontend pods against their images (landing F4)', () => {
  const built = Object.fromEntries(VARIANTS.map((v) => [v, SYNTH[v].frontend]));

  test('the fixture covers every pinned Frontend image at the digest of images.lock.json', () => {
    for (const w of Object.values<any>(FIXTURE.workloads)) expect(FIXTURE.images[w.image]).toBeDefined();
    for (const [key, image] of Object.entries<any>(FIXTURE.images)) expect([key, image.ref]).toEqual([key, LOCK.images[key].ref]);
  });

  test.each(VARIANTS)('%s: every pod passes its image facts, and every pod is a workload of the fixture', (variant) => {
    expect(Object.keys(built[variant]).sort()).toEqual(Object.keys(FIXTURE.workloads).sort());
    for (const [name, pod] of Object.entries(built[variant])) expect([name, problems(name, pod, FIXTURE, LOCK)]).toEqual([name, []]);
  });

  // Each mutant changes one fact of the pods, the fixture or the lock; the rules must report it.
  const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x));
  const main = (pod: any) => pod.containers[0];
  const dropMount = (pod: any, v: string) => { main(pod).volumeMounts = main(pod).volumeMounts.filter((m: any) => m.name !== v); };
  const emptyDirAt = (pod: any, v: string, at: string) => { pod.volumes.push({ name: v, emptyDir: {} }); main(pod).volumeMounts.push({ name: v, mountPath: at, readOnly: false }); };
  const MUTANTS: [string, string, (pods: Record<string, any>, facts: Facts, lock: any) => void, RegExp][] = [
    ['M01 nginx as uid 1000 (the PE1c defect)', 'scalelite-nginx', (p) => { p['scalelite-nginx'].securityContext.runAsUser = 1000; p['scalelite-nginx'].securityContext.runAsGroup = 1000; }, /uid 1000 gid 1000 cannot write \/run\/nginx/],
    ['M02 nginx as root', 'scalelite-nginx', (p) => { p['scalelite-nginx'].securityContext.runAsUser = 0; }, /Pod Security restricted/],
    ['M03 nginx without runAsNonRoot', 'scalelite-nginx', (p) => { delete p['scalelite-nginx'].securityContext.runAsNonRoot; }, /Pod Security restricted/],
    ['M04 nginx without the emptyDir on /etc/nginx/http.d', 'scalelite-nginx', (p) => dropMount(p['scalelite-nginx'], 'nginx-http-d'), /cannot write \/etc\/nginx\/http.d/],
    ['M05 nginx mounts /etc/nginx/http.d read-only', 'scalelite-nginx', (p) => { main(p['scalelite-nginx']).volumeMounts.find((m: any) => m.name === 'nginx-http-d').readOnly = true; }, /cannot write \/etc\/nginx\/http.d/],
    ['M06 nginx without its seed container', 'scalelite-nginx', (p) => { p['scalelite-nginx'].initContainers = p['scalelite-nginx'].initContainers.filter((i: any) => !/-seed$/.test(i.name)); }, /hides \/etc\/nginx\/http.d/],
    ['M07 seed copies another directory', 'scalelite-nginx', (p) => { p['scalelite-nginx'].initContainers.find((i: any) => /-seed$/.test(i.name)).command[2] = '/etc/nginx/conf.d/.'; }, /seed container nginx-http-d-seed/],
    ['M08 seed from another image', 'scalelite-nginx', (p) => { p['scalelite-nginx'].initContainers.find((i: any) => /-seed$/.test(i.name)).image = 'docker.io/library/alpine@sha256:0'; }, /seed container nginx-http-d-seed/],
    ['M09 nginx without the port sysctl', 'scalelite-nginx', (p) => { delete p['scalelite-nginx'].securityContext.sysctls; }, /listens on 80 without/],
    ['M10 port sysctl at 1024', 'scalelite-nginx', (p) => { p['scalelite-nginx'].securityContext.sysctls[0].value = '1024'; }, /listens on 80 without/],
    ['M11 NET_BIND_SERVICE instead of the sysctl for a non-root nginx', 'scalelite-nginx', (p) => { delete p['scalelite-nginx'].securityContext.sysctls; main(p['scalelite-nginx']).securityContext.capabilities.add = ['NET_BIND_SERVICE']; }, /listens on 80 without/],
    ['M12 the uid 1000 alternative: emptyDir on /var/lib/nginx, hiding its links', 'scalelite-nginx', (p) => { const n = p['scalelite-nginx']; n.securityContext.runAsUser = 1000; emptyDirAt(n, 'nginx-lib', '/var/lib/nginx'); emptyDirAt(n, 'nginx-run', '/run/nginx'); }, /emptyDir nginx-lib on \/var\/lib\/nginx hides/],
    ['M13 Greenlight without the emptyDir on tmp', 'greenlight', (p) => dropMount(p.greenlight, 'rails-tmp'), /cannot write \/usr\/src\/app\/tmp/],
    ['M14 Greenlight without public/assets', 'greenlight', (p) => dropMount(p.greenlight, 'public-assets'), /writes \/usr\/src\/app\/public\/assets, absent in the image/],
    ['M15 setup without app/assets/builds', 'greenlight-setup', (p) => dropMount(p['greenlight-setup'], 'assets-builds'), /cannot write \/usr\/src\/app\/app\/assets\/builds/],
    ['M16 Greenlight with an emptyDir on all of public', 'greenlight', (p) => { dropMount(p.greenlight, 'public-assets'); emptyDirAt(p.greenlight, 'public', '/usr/src/app/public'); }, /hides \/usr\/src\/app\/public/],
    ['M17 Greenlight without the EFS volume on storage', 'greenlight', (p) => dropMount(p.greenlight, 'greenlight'), /cannot write \/usr\/src\/app\/storage/],
    ['M18 scalelite-api as uid 1001', 'scalelite-api', (p) => { p['scalelite-api'].securityContext.runAsUser = 1001; p['scalelite-api'].securityContext.runAsGroup = 1001; }, /cannot write \/srv\/scalelite\/tmp/],
    ['M19 fixture: Greenlight listens on 443', 'greenlight', (_p, f) => { f.workloads.greenlight.listens = [443]; }, /listens on 443 without/],
    ['M20 fixture: path missing', 'scalelite-nginx', (_p, f) => { f.images['scalelite-nginx'].paths = f.images['scalelite-nginx'].paths.filter((e) => e.path !== '/var/lib/nginx/tmp'); }, /writes \/var\/lib\/nginx\/tmp, absent in the image/],
    ['M21 lock: a new Greenlight digest', 'greenlight', (_p, _f, l) => { l.images.greenlight.ref = l.images.greenlight.ref.replace(/sha256:./, 'sha256:0'); }, /images.lock.json pins/],
    ['M22 fixture: facts of another digest', 'scalelite-nginx', (_p, f, l) => { f.images['scalelite-nginx'].ref = f.images['scalelite-nginx'].ref.replace(/sha256:./, 'sha256:0'); l.images['scalelite-nginx'].ref = f.images['scalelite-nginx'].ref; }, /the pod runs .* the facts are of/],
    ['M23 a workload the fixture does not know', 'scalelite-nginx-2', (p) => { p['scalelite-nginx-2'] = p['scalelite-nginx']; }, /no workload in fixtures/],
  ];
  test.each(MUTANTS)('%s is caught', (_label, name, mutate, expected) => {
    const p = copy(built.eks);
    const facts = copy(FIXTURE) as Facts;
    const lock = copy(LOCK);
    if (p[name]) expect(problems(name, p[name], facts, lock)).toEqual([]);
    mutate(p, facts, lock);
    expect(problems(name, p[name], facts, lock).join('\n')).toMatch(expected);
  });
});

describe('platform eks, service links (landing F5)', () => {
  const env = (FIXTURE as Facts).env!;

  test.each(VARIANTS)('%s: every pod sets enableServiceLinks false, no link variable hides a name a start reads', (variant) => {
    expect(SYNTH[variant].all.length).toBeGreaterThan(Object.keys(SYNTH[variant].frontend).length);
    expect(variantLinkProblems(SYNTH[variant], env)).toEqual([]);
  });

  test('with service links, nginx would get SCALELITE_API_PORT=tcp://... of the Service scalelite-api (the PE1d defect)', () => {
    const v = SYNTH.eks;
    expect(collisions('scalelite-nginx', 'bbb-frontend', v.frontend['scalelite-nginx'], v.services, env, true)).toEqual([{ variable: 'SCALELITE_API_PORT', service: 'scalelite-api', fallback: '3000' }]);
    expect(linkVariables([{ namespace: 'bbb-frontend', name: 'scalelite-api', ports: [{ name: 'http', port: 3000, protocol: 'TCP' }] }]).size).toBe(8);
  });

  // Each mutant changes one fact of the synthesized objects or the fixture; the rules must report it.
  const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x));
  const pod = (v: Synth, name: string) => v.all.find((w) => w.name === name)!.pod;
  const service = (name: string, port: number): Service => ({ namespace: 'bbb-frontend', name, ports: [{ name: 'http', port, protocol: 'TCP' }] });
  const MUTANTS: [string, (v: Synth, e: Env) => void, RegExp][] = [
    ['L01 nginx without enableServiceLinks (the PE1d defect)', (v) => { delete pod(v, 'scalelite-nginx').enableServiceLinks; }, /scalelite-nginx: Kubernetes sets SCALELITE_API_PORT \(Service scalelite-api\), which its start reads \(default 3000\)/],
    ['L02 nginx with enableServiceLinks true', (v) => { pod(v, 'scalelite-nginx').enableServiceLinks = true; }, /bbb-frontend\/scalelite-nginx: enableServiceLinks must be false/],
    ['L03 the setup Job without it', (v) => { delete pod(v, 'greenlight-setup').enableServiceLinks; }, /bbb-frontend\/greenlight-setup: enableServiceLinks must be false/],
    ['L04 Greenlight without it', (v) => { delete pod(v, 'greenlight').enableServiceLinks; }, /bbb-frontend\/greenlight: enableServiceLinks must be false/],
    ['L05 scalelite-api without it', (v) => { delete pod(v, 'scalelite-api').enableServiceLinks; }, /bbb-frontend\/scalelite-api: enableServiceLinks must be false/],
    ['L06 the poller without it', (v) => { delete pod(v, 'scalelite-poller').enableServiceLinks; }, /scalelite-poller: enableServiceLinks must be false/],
    ['L07 the importer without it', (v) => { delete pod(v, 'scalelite-recording-importer').enableServiceLinks; }, /scalelite-recording-importer: enableServiceLinks must be false/],
    ['L08 coturn without it', (v) => { delete pod(v, 'coturn').enableServiceLinks; }, /bbb-turn\/coturn: enableServiceLinks must be false/],
    ['L09 a slot without it', (v) => { delete pod(v, 'slot-g1-1').enableServiceLinks; }, /bbb-media\/slot-g1-1: enableServiceLinks must be false/],
    ['L10 nginx sets SCALELITE_API_PORT=3000 itself but keeps the links (option b of PE1d)', (v) => { const p = pod(v, 'scalelite-nginx'); delete p.enableServiceLinks; p.containers[0].env.push({ name: 'SCALELITE_API_PORT', value: '3000' }); }, /scalelite-nginx: enableServiceLinks must be false/],
    ['L11 fixture: SCALELITE_API_PORT no longer read by nginx', (_v, e) => { delete e.workloads['scalelite-nginx'].start.SCALELITE_API_PORT; }, /env.collisions lists \[scalelite-nginx SCALELITE_API_PORT scalelite-api\]/],
    ['L12 fixture: no env for nginx', (_v, e) => { delete e.workloads['scalelite-nginx']; }, /scalelite-nginx: no workload in the env/],
    ['L13 fixture: no collision listed', (_v, e) => { e.collisions = []; }, /would hide \[scalelite-nginx SCALELITE_API_PORT scalelite-api\]/],
    ['L14 fixture: Greenlight app names missing', (_v, e) => { delete e.apps.greenlight; }, /env app greenlight: no names/],
    ['L15 a new Service rails-log-remote in bbb-frontend (Greenlight reads RAILS_LOG_REMOTE_PORT)', (v) => { v.services.push(service('rails-log-remote', 514)); }, /would hide \[.*greenlight RAILS_LOG_REMOTE_PORT rails-log-remote/],
    ['L16 that Service and Greenlight without enableServiceLinks', (v) => { v.services.push(service('rails-log-remote', 514)); delete pod(v, 'greenlight').enableServiceLinks; }, /greenlight: Kubernetes sets RAILS_LOG_REMOTE_PORT \(Service rails-log-remote\)/],
    ['L17 a Service smtp, Greenlight without its own SMTP_PORT and without enableServiceLinks', (v) => { v.services.push(service('smtp', 587)); const p = pod(v, 'greenlight'); delete p.enableServiceLinks; p.containers[0].env = p.containers[0].env.filter((x: any) => x.name !== 'SMTP_PORT'); }, /greenlight: Kubernetes sets SMTP_PORT \(Service smtp\)/],
    ['L18 fixture: a start reads KUBERNETES_SERVICE_HOST, which kubelet always sets', (_v, e) => { e.workloads.greenlight.start.KUBERNETES_SERVICE_HOST = null; }, /greenlight: Kubernetes sets KUBERNETES_SERVICE_HOST \(Service kubernetes\)/],
    ['L19 a Frontend workload the fixture env does not know', (v) => { const w = copy(v.all.find((x) => x.name === 'scalelite-api')!); w.name = 'scalelite-api-2'; v.all.push(w); }, /scalelite-api-2: no workload in the env/],
    ['L20 fixture env for a workload that has no pod', (_v, e) => { e.workloads['scalelite-nginx-2'] = e.workloads['scalelite-nginx']; }, /scalelite-nginx-2: in the env of fixtures\/frontend-images.json, but no Frontend pod/],
  ];
  test.each(MUTANTS)('%s is caught', (_label, mutate, expected) => {
    const v = copy(SYNTH.eks);
    const e = copy(env);
    expect(variantLinkProblems(v, e)).toEqual([]);
    mutate(v, e);
    expect(variantLinkProblems(v, e).join('\n')).toMatch(expected);
  });
});
