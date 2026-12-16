import { isDeepStrictEqual } from 'node:util';
import { isDnsName, K8sError, k8sClient } from './k8s.ts';
import type { ApplyOptions, Credentials, K8sClient, K8sObject, Ref, Transport } from './k8s.ts';
import { replaceJob, waitForJob } from './greenlight-setup-eks.ts';
import { MEDIA_NAMESPACE, SLOT_SELECTOR } from './kube.ts';
import { errorText, text } from './lifecycle.ts';
import type { Request, Result } from './lifecycle.ts';

/**
 * The applier of the EKS line (design S2 section 10): the custom resource (CDK) and the Lambda invocation (Terraform)
 * hand it the filled manifests of assets/k8s/, and it applies them with server-side apply through src/k8s.ts.
 *
 * - Only the kinds of KINDS, each at its one apiVersion, with a DNS-1123 name and namespace. Everything else is refused
 *   before the first call, so a bad list changes nothing. REFUSED names the kinds a manifest list is most likely to carry
 *   by mistake, with the reason.
 * - KINDS guards against typos, not against content: an object of an allowed kind can still hand out the cluster.
 *   contentProblems() and check() refuse the dangerous cases, also before the first call: a binding to cluster-admin or to a
 *   system: group or user, a role whose name does not start with ROLE_PREFIX, a role with a wildcard or the verb
 *   escalate, bind or impersonate, an aggregated ClusterRole,
 *   a pod template with hostPID, hostIPC, a hostPath volume, a privileged container or a capability other than
 *   NET_ADMIN and NET_BIND_SERVICE, host network or NET_ADMIN outside HOST_NETWORK_NAMESPACES, a role that names a
 *   resource of RESOURCES_REFUSED, a binding whose roleRef is no Role or ClusterRole of the same list, a
 *   PersistentVolume with hostPath or local, and any object in a
 *   namespace of SYSTEM_NAMESPACES (or a Namespace of that name) unless it is exactly an object of SYSTEM_ALLOWED.
 *   Landing E04d: an environment variable of secretName() without a secretKeyRef, a Service of another type than
 *   ClusterIP or with externalIPs, a TargetGroupBinding without a TARGET_GROUP_ARN or of another account or region than
 *   the list's other bindings or the cluster, a pod template without automountServiceAccountToken: false, with
 *   ephemeralContainers, allowPrivilegeEscalation: true or seccompProfile Unconfined, and a pod template that breaks
 *   HOST_NODE_POOLS. Pod Security restricted (bbb-frontend) also refuses escalation and Unconfined at admission;
 *   bbb-media and bbb-turn are privileged, there this guard is the only check.
 *   Landing E04e: a pod template in bbb-media or bbb-turn that selects another node pool than hostPlacement() names
 *   (a slot of gN: bbb-gN; coturn: turn) or tolerates more than that pool's taint, a toleration outside those two
 *   namespaces, nodeName, nodeAffinity on karpenter.sh/nodepool, a projected serviceAccountToken volume, seccompProfile
 *   Localhost and the seccomp annotations, a container outside bbb-media and bbb-turn not under RuntimeDefault, a
 *   TargetGroupBinding with spec.networking, a URL with a password, envFrom of a ConfigMap and a secret flag with a
 *   literal value in command or args. An unset seccompProfile stays allowed in bbb-media and bbb-turn only, where the
 *   slots and coturn leave it unset as on ECS. An unset allowPrivilegeEscalation stays allowed everywhere: coturn needs
 *   it for its file capability, and Pod Security restricted refuses it in bbb-frontend at admission.
 *   Landing E11: a TargetGroupBinding whose target group is not one of the call's own (property TargetGroups, which the
 *   stack fills with the ARNs of its target groups), seLinuxOptions, AppArmor Unconfined or Localhost and the AppArmor
 *   annotations, a secret flag with a literal value in the exec command of a probe or a lifecycle hook, a URL with a
 *   secret query parameter (JDBC ?password=), and a URL with a password in the data of a ConfigMap.
 * - Order: by the phase of KINDS, in list order within a phase: namespaces first, then cluster-wide definitions,
 *   then what lives in a namespace, the workloads, and last the bindings that point at Services. An object of
 *   SYSTEM_ALLOWED goes before every phase: no NetworkPolicy takes effect without it.
 * - Report: created, changed or unchanged per object (a GET before the apply: no object, 201 or a new resourceVersion),
 *   as `<Kind> <namespace>/<name>: <result>`. No field value is logged or returned; errors carry the server's message
 *   without its quoted strings (src/k8s.ts redact).
 */

export interface KindRule {
  readonly apiVersion: string;
  readonly plural: string;
  readonly namespaced: boolean;
  /** Applied after every lower phase. */
  readonly phase: 0 | 1 | 2 | 3 | 4;
  /** Which part of the EKS design needs the kind. */
  readonly reason: string;
}

export const KINDS: Readonly<Record<string, KindRule>> = {
  Namespace: { apiVersion: 'v1', plural: 'namespaces', namespaced: false, phase: 0, reason: 'bbb-media, bbb-turn and the frontend namespace with their Pod Security labels (design 8)' },
  ClusterRole: { apiVersion: 'rbac.authorization.k8s.io/v1', plural: 'clusterroles', namespaced: false, phase: 1, reason: 'the scaler and the generation guard read nodes and pods across namespaces (design 2.1, 4.2)' },
  ClusterRoleBinding: { apiVersion: 'rbac.authorization.k8s.io/v1', plural: 'clusterrolebindings', namespaced: false, phase: 2, reason: 'binds the ClusterRoles to the access-entry groups of the functions (design 2.1)' },
  NodeClass: { apiVersion: 'eks.amazonaws.com/v1', plural: 'nodeclasses', namespaced: false, phase: 1, reason: 'bbb-media, bbb-frontend and turn: subnets, groups, public IPv4, volume and key (design 2.2)' },
  NodePool: { apiVersion: 'karpenter.sh/v1', plural: 'nodepools', namespaced: false, phase: 2, reason: 'bbb-gN per generation, frontend and turn, after their NodeClass (design 2.2, 4.3)' },
  IngressClassParams: { apiVersion: 'eks.amazonaws.com/v1', plural: 'ingressclassparams', namespaced: false, phase: 1, reason: 'Auto Mode load balancer settings (design 6)' },
  PriorityClass: { apiVersion: 'scheduling.k8s.io/v1', plural: 'priorityclasses', namespaced: false, phase: 1, reason: 'the low priority of the spare placeholder pods (design 4.5)' },
  ValidatingAdmissionPolicy: { apiVersion: 'admissionregistration.k8s.io/v1', plural: 'validatingadmissionpolicies', namespaced: false, phase: 1, reason: 'host network and NET_ADMIN only in bbb-media and bbb-turn (design 8)' },
  ValidatingAdmissionPolicyBinding: { apiVersion: 'admissionregistration.k8s.io/v1', plural: 'validatingadmissionpolicybindings', namespaced: false, phase: 2, reason: 'puts that policy into force, after the policy (design 8)' },
  PersistentVolume: { apiVersion: 'v1', plural: 'persistentvolumes', namespaced: false, phase: 1, reason: 'the static EFS volumes of the frontend (design 14, E05)' },
  ServiceAccount: { apiVersion: 'v1', plural: 'serviceaccounts', namespaced: true, phase: 2, reason: 'one identity per workload for Pod Identity and RBAC (design 8)' },
  Role: { apiVersion: 'rbac.authorization.k8s.io/v1', plural: 'roles', namespaced: true, phase: 2, reason: 'the scaler scales deployments and annotates its ConfigMap in its namespaces only (design 4.2)' },
  RoleBinding: { apiVersion: 'rbac.authorization.k8s.io/v1', plural: 'rolebindings', namespaced: true, phase: 2, reason: 'binds those Roles (design 4.2)' },
  ConfigMap: { apiVersion: 'v1', plural: 'configmaps', namespaced: true, phase: 2, reason: 'host files of assets/bbb-host and the scaler marks bbb-scaler (design 4.2, 14 E06); never a secret' },
  SecretProviderClass: { apiVersion: 'secrets-store.csi.x-k8s.io/v1', plural: 'secretproviderclasses', namespaced: true, phase: 2, reason: 'secrets come from Secrets Manager through the CSI driver, never as a manifest value (design 14 E05)' },
  PersistentVolumeClaim: { apiVersion: 'v1', plural: 'persistentvolumeclaims', namespaced: true, phase: 2, reason: 'claims of the static EFS volumes (design 14 E05)' },
  NetworkPolicy: { apiVersion: 'networking.k8s.io/v1', plural: 'networkpolicies', namespaced: true, phase: 2, reason: 'default deny and the allowed flows per namespace (design 2.2, 8)' },
  Service: { apiVersion: 'v1', plural: 'services', namespaced: true, phase: 2, reason: 'the targets of the TargetGroupBindings (design 6.2)' },
  PodDisruptionBudget: { apiVersion: 'policy/v1', plural: 'poddisruptionbudgets', namespaced: true, phase: 2, reason: 'maxUnavailable 0 against drain and eviction of a slot (design 4.3)' },
  Deployment: { apiVersion: 'apps/v1', plural: 'deployments', namespaced: true, phase: 3, reason: 'Greenlight, Scalelite, coturn and one per slot with 0 or 1 replica (design 4.1, 5, 7)' },
  StatefulSet: { apiVersion: 'apps/v1', plural: 'statefulsets', namespaced: true, phase: 3, reason: 'a workload that needs a stable identity and volume (named in the E03 brief)' },
  Job: { apiVersion: 'batch/v1', plural: 'jobs', namespaced: true, phase: 3, reason: 'greenlight-setup (design 2.1, 14 E05)' },
  TargetGroupBinding: { apiVersion: 'eks.amazonaws.com/v1', plural: 'targetgroupbindings', namespaced: true, phase: 4, reason: 'fills the target groups of the stack from a Service, after the Service (design 6.2; spike P-6)' },
};

/** Kinds a list may carry by mistake; refused like every other kind outside KINDS, with this reason. */
export const REFUSED: Readonly<Record<string, string>> = {
  Secret: 'a secret value never sits in a manifest; use a SecretProviderClass (Secrets Manager)',
  CustomResourceDefinition: 'Auto Mode and the add-ons bring their CRDs; this applier never installs one',
  Pod: 'pods come from Deployments, StatefulSets and Jobs',
};

export type ApplyResult = 'created' | 'changed' | 'unchanged';
export interface ApplyReport { readonly kind: string; readonly namespace?: string; readonly name: string; readonly result: ApplyResult }

export class ApplyError extends Error {
  /** What was applied before the failure, in order. */
  readonly done: readonly ApplyReport[];
  constructor(message: string, done: readonly ApplyReport[], cause?: unknown) {
    super(message, { cause });
    this.name = 'ApplyError';
    this.done = done;
  }
}

const label = (m: { kind: string; namespace?: string; name: string }) => `${m.kind} ${m.namespace === undefined ? '' : `${m.namespace}/`}${m.name}`;

/** Namespaces of Kubernetes and EKS: nothing goes there, and no Namespace of that name, unless SYSTEM_ALLOWED lists it. */
export const SYSTEM_NAMESPACES: readonly string[] = ['default', 'kube-system', 'kube-public', 'kube-node-lease'];
/**
 * The objects the applier may write into a namespace of SYSTEM_NAMESPACES, by `<Kind> <namespace>/<name>`, each exactly
 * as given here: no other field, label or data key. The ConfigMap turns on the Network Policy Controller of EKS Auto
 * Mode; without it no NetworkPolicy takes effect (EKS User Guide, Use Network Policies with EKS Auto Mode, Step 1, read
 * 2026-12-03). Landing F2: nothing else goes into kube-system. A NetworkPolicy there would restrict the pods of the
 * add-ons it selects, and no NodeClass sets `networkPolicy: DefaultDeny` (stage pe1, PE1b finding F2).
 */
export const SYSTEM_ALLOWED: Readonly<Record<string, object>> = {
  'ConfigMap kube-system/amazon-vpc-cni': { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'amazon-vpc-cni', namespace: 'kube-system' }, data: { 'enable-network-policy-controller': 'true' } },
};
/** The only namespaces whose pods may use the host network and NET_ADMIN (design 8: the BigBlueButton slots, coturn). */
export const HOST_NETWORK_NAMESPACES: readonly string[] = ['bbb-media', 'bbb-turn'];
/** The capabilities a container may add; NET_ADMIN only in HOST_NETWORK_NAMESPACES (init-lo of a slot, spike P-2). */
const CAPABILITIES = ['NET_ADMIN', 'NET_BIND_SERVICE'];
const ROLE_VERBS_REFUSED = ['*', 'escalate', 'bind', 'impersonate'];
/** Every Role and ClusterRole of the list starts with it, as all of assets/k8s do. */
const ROLE_PREFIX = 'bbb-';
/**
 * Resources a role may not name: each hands out more than the role says. Secret values; a token of any service account
 * (kube-system's included); a shell, the streams or the ports of a pod; the kubelet API of a node. RBAC compares exactly,
 * the comparison here ignores case.
 */
const RESOURCES_REFUSED = ['secrets', 'serviceaccounts/token', 'pods/exec', 'pods/attach', 'pods/portforward', 'nodes/proxy'];
const WORKLOADS = ['Deployment', 'StatefulSet', 'Job'];
/** A BigBlueButton generation as the schema names it (g1 to g499); the guard takes g1 to g999. */
const GENERATION = /^g[1-9][0-9]{0,2}$/;
/**
 * The node pools of the host-network namespaces (design 2.2, 3.2, 7) by name: bbb-gN in bbb-media (every name that
 * starts with bbb-g), turn in bbb-turn. No pod template outside the namespace selects one of them (nodeSelector
 * karpenter.sh/nodepool).
 */
const HOST_NODE_POOLS: Readonly<Record<string, RegExp>> = { 'bbb-media': /^bbb-g/, 'bbb-turn': /^turn$/ };
/**
 * Where a pod template of a host-network namespace runs: the one node pool it must select and the one toleration it may
 * carry, the taint of that pool (assets/k8s/nodepool-media.json: bbb-generation=gN; turn-nodes.json of landing E08:
 * bbb-role=turn). In bbb-media the generation is the pod template's label bbb-generation, which every slot carries
 * (cdk/lib/k8s-slots.ts, terraform/modules/media/k8s-slots): a slot of g1 selects bbb-g1 and tolerates only
 * bbb-generation=g1:NoSchedule. Outside bbb-media and bbb-turn a pod template carries no toleration at all.
 * shortcut: the guard reads the generation from that label only. A list that names another generation in the label, the
 * pool and the toleration alike makes a slot of that generation; which generations the stack builds is set by the
 * configuration and generations.lock.json, not by this guard. nodeAffinity on other node labels is not read: it narrows
 * nodeSelector and cannot pass a taint.
 */
function hostPlacement(ns: unknown, generation: unknown): { pool: string; toleration: object } | undefined {
  if (ns === 'bbb-turn') return { pool: 'turn', toleration: { key: 'bbb-role', operator: 'Equal', value: 'turn', effect: 'NoSchedule' } };
  if (ns === 'bbb-media' && typeof generation === 'string' && GENERATION.test(generation)) {
    return { pool: `bbb-${generation}`, toleration: { key: 'bbb-generation', operator: 'Equal', value: generation, effect: 'NoSchedule' } };
  }
  return undefined;
}
/** The node label the pools are chosen by; nodeAffinity must not name it, nodeSelector is the one place. */
const POOL_LABEL = 'karpenter.sh/nodepool';
/** Pod annotations of the seccomp alpha API, which older kubelets read in place of seccompProfile (E04d verifier E06). */
const SECCOMP_ANNOTATIONS = ['seccomp.security.alpha.kubernetes.io/', 'container.seccomp.security.alpha.kubernetes.io/'];
/** The AppArmor beta annotation, which kubelets before appArmorProfile read (E04e verifier E17). */
const APPARMOR_ANNOTATION = 'container.apparmor.security.beta.kubernetes.io/';
/** The probes and lifecycle hooks of a container whose exec command runs in it like its command (E04e verifier S16f, S16g). */
const EXEC_FIELDS = ['livenessProbe', 'readinessProbe', 'startupProbe', 'lifecycle.postStart', 'lifecycle.preStop'];
/**
 * Names that look like a secret but hold none, each exactly; the generated objects set them as `value`. A LiveKit API
 * key is the public name of the key pair (its secret is BBBRECORDER_LIVEKIT_APISECRET); the two versions count the
 * rotations of the database and SMTP secrets so that a rotation restarts the pods.
 */
const LITERAL_NAMES: readonly string[] = ['BBBRECORDER_LIVEKIT_APIKEY', 'DATABASE_CREDENTIALS_VERSION', 'SMTP_CREDENTIALS_VERSION'];
/** Digits and signs read as the letters they stand for (S3CRET, P4SSWORD, $ECRET). */
const LOOKALIKES: Readonly<Record<string, string>> = { 0: 'O', 1: 'I', 3: 'E', 4: 'A', 5: 'S', 7: 'T', $: 'S', '@': 'A' };
const plain = (s: string) => s.replace(/[0-9$@]/g, (c) => LOOKALIKES[c] ?? c);
/**
 * The words of a name as secretName() reads them, upper case. With `digitEndsWord` a digit before a capital ends a word
 * (db2Pass: DB2, PASS); without it the digit stays a letter of its word (CR3DS: CR3DS, read as CREDS).
 */
const words = (name: string, digitEndsWord = true) => name.replace(digitEndsWord ? /([a-z0-9])([A-Z])/g : /([a-z])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toUpperCase().split(/[^A-Z0-9$@]+/);
/**
 * Environment variables whose name says secret: their value comes only from a secretKeyRef (the Secrets Store CSI
 * driver mirrors Secrets Manager), never as `value` or from a ConfigMap of the list. A name matches, unless it is one of
 * LITERAL_NAMES, when it contains SECRET, PASSWORD, PASSWD, PASSPHRASE, TOKEN or CREDENTIAL, or has a word that is PWD
 * or PASS, CRED or CREDS or ends in KEY or KEYS (APIKEY, MONKEY), any case. Words split at every sign, at a
 * lower-upper case change and before the last capital of an acronym (APIKey: API, Key); a digit before a capital is
 * read both ways, as the end of a word (db2Pass) and as a letter inside it (CR3DS); a word is read without its
 * trailing digits (SIGNING_KEY1) and as a whole (PA55); digits and signs that look like letters count as those letters
 * (S3CRET).
 * shortcut: a denylist of names; a secret under a name without these words (JWT, PSK, SALT, DSN, COOKIE), inside a
 * shell script of command or args, or in ConfigMap data still passes; an allowlist of literal names per workload is the
 * upgrade, before platform eks leaves preview.
 */
export function secretName(name: string): boolean {
  if (LITERAL_NAMES.includes(name)) return false;
  if (/SECRET|PASSWORD|PASSWD|PASSPHRASE|TOKEN|CREDENTIAL/.test(plain(name.toUpperCase()))) return true;
  return [...words(name), ...words(name, false)].flatMap((w) => [plain(w.replace(/[0-9]+$/, '')), plain(w)]).some((w) => ['PWD', 'PASS', 'CRED', 'CREDS'].includes(w) || /KEYS?$/.test(w));
}
/**
 * A flag that names a file and has a path as its value (--tls-key-file=/etc/tls/key.pem): the flag's last word is FILE,
 * PATH or DIR and the value an absolute path. The file holds the secret, the flag does not (E04e verifier S16h).
 */
const fileReference = (name: string, value: string) => ['FILE', 'PATH', 'DIR'].includes(words(name).filter(Boolean).at(-1) ?? '') && /^\/\S*$/.test(value);
/** A shell or Kubernetes reference to a variable ($NAME, ${NAME}, $(NAME)): the value of a secret flag, never the secret itself. */
const VARIABLE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\}|\([A-Za-z_][A-Za-z0-9_]*\))$/;
/** A URL with a password in its user part (DATABASE_URL=postgres://user:password@host); group 1 is the password. */
const URL_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^/?#@\s:]*:([^/?#@\s]*)@/gi;
/**
 * A user and a password before a host, without a scheme (admin:pw@db.example.com:5432/bbb, E11b verifier B02); group 1
 * is the user, group 2 the password. It starts the value or follows a space, a quote, `=`, a comma, a semicolon or a
 * bracket, so the user part of a URL with a scheme (after `//`) is URL_PASSWORD's. The user may be empty
 * (:pw@cache:6379, landing T15). An image digest (redis:7@sha256:...) is no host.
 */
const BARE_PASSWORD = /(?<![^\s"'`=,;()<>[\]{}])([^\s"'`=,;()<>[\]{}/?#@:]*):([^\s/?#@]*)@(?!sha(?:256|384|512):)[A-Za-z0-9[]/g;
/**
 * URIs of the form scheme:user@host whose part before the @ is a user, not a password (mailto:support@example.com).
 * A second `:` after the scheme is a password (sip:alice:pw@pbx, landing T15): the exception holds only without one.
 */
const USER_AT_HOST_SCHEMES = /^(?:mailto|sips?|xmpp|im|pres)$/i;
/**
 * The query and fragment of a URL (jdbc:postgresql://db/bbb?user=u&password=p, https://a/cb#access_token=t); group 1
 * is what follows the first `?`, `#` or `;`. A JDBC URL may name its database without `//` (jdbc:postgresql:bbb?password=p,
 * E11b verifier B16), and SQL Server and H2 put their parameters after a `;` (jdbc:sqlserver://db:1433;password=p,
 * jdbc:h2:mem:test;PASSWORD=p, landing T15).
 */
const URL_QUERY = /(?:[a-z][a-z0-9+.-]*:\/\/|jdbc:[a-z0-9+.-]+:)[^?#;\s]*[?#;](\S*)/gi;
/**
 * The length of the port that starts a password, with the comma or semicolon after it, or -1 (see urlPassword). After
 * an IPv6 host (`ipv6`: the user part opens with `[` and holds only hex digits) the password starts inside
 * the brackets, so the rest of the address and `]:` come first (https://[2001:db8::1]:8443,support@example.com,
 * landing T15).
 */
const portLength = (pw: string, ipv6: boolean) => ((ipv6 ? /^(?:[0-9A-Fa-f:.]*\]:)?[0-9]{1,5}[,;]/ : /^[0-9]{1,5}[,;]/).exec(pw)?.[0].length ?? -1);
/**
 * The text before a password whose user part is the start of an IPv6 host in brackets (https://[2001: and, without a
 * scheme, [2001:): the [ opens the user part, after // or where BARE_PASSWORD lets a user start (T15 second
 * verification: https://x[ab: is no IPv6 host).
 */
const IPV6_USER = /(?:^|\/\/|[\s"'`=,;()<>[\]{}])\[[0-9A-Fa-f]*:$/;
/** A query parameter's name as the server reads it: percent-decoded (pass%77ord is password, landing T15); a broken escape stays as written. */
const decodedName = (name: string) => { try { return decodeURIComponent(name); } catch { return name; } };
/**
 * A URL with a literal secret: a password in its user part, with or without a scheme (BARE_PASSWORD), or a query or
 * fragment parameter of secretName() with a value (E04e verifier S15c; E11b verifier B15: a fragment
 * #access_token=...). Every URL of the value is read (E11 verifier: a first URL that passes no longer hides a later
 * one). A port followed by a comma or semicolon is no password: a text lists a URL with a port and an e-mail address
 * (https://help.example.com:8443,support@example.com, E04e verifier S15h). A `?`, `#`, `&` or `;` after the first `?`
 * or `#` starts a parameter too, so a second URL in the query of a first one is read (https://a/?next=1,jdbc:x://db?password=p).
 * shortcut: so a URL whose password starts with one to five digits and a comma or semicolon passes (after an IPv6
 * host in brackets too), and only that URL; what follows the comma or semicolon is read again (T15 verifier:
 * https://[::1]:8443,admin:pw@db and cache:6379,admin:pw@db are refused), and every other URL of the value is read. Query names are percent-decoded,
 * values are not. Without a scheme, a user and password need a separator or the value's start before them; a
 * credential in another form (Oracle jdbc:oracle:thin:user/password@host, libpq password=p outside a URL) is not read.
 * A text like Contact:ops@example.com reads as a user and a password and is refused, except after mailto, sip, sips,
 * xmpp, im and pres without a second `:`.
 */
const urlPassword = (v: string): boolean => {
  // A literal password at `at` in v: a secret unless it is a port, and then the text after its , or ; is read again,
  // since the match ran over it up to the @ (a user and password there would otherwise go unread).
  const secret = (pw: string, at: number) => {
    if (VARIABLE.test(pw)) return false;
    const port = portLength(pw, IPV6_USER.test(v.slice(0, at)));
    return port < 0 || urlPassword(v.slice(at + port));
  };
  // URL_PASSWORD ends at the @, BARE_PASSWORD one character after it.
  if ([...v.matchAll(URL_PASSWORD)].some((m) => secret(m[1], m.index + m[0].length - 1 - m[1].length))) return true;
  if ([...v.matchAll(BARE_PASSWORD)].some((m) => !(USER_AT_HOST_SCHEMES.test(m[1]) && !m[2].includes(':')) && secret(m[2], m.index + m[0].length - 2 - m[2].length))) return true;
  return [...v.matchAll(URL_QUERY)].some((q) => q[1].split(/[&;?#]/).some((p) => {
    const [name, value = ''] = p.split(/=(.*)/s);
    return secretName(decodedName(name)) && value !== '' && !VARIABLE.test(value);
  }));
};
/**
 * The secrets in a command or args list, by index: a URL with a literal password, and a flag of secretName() with a
 * literal value, as `--flag=value` or as `--flag value` (coturn's `--static-auth-secret=$TURN_SECRET` passes, and so
 * does a file flag with a path, fileReference()).
 * shortcut: a value inside a shell script (sh -c) is not read.
 */
function secretArguments(list: unknown): number[] {
  const a = arr(list);
  return a.flatMap((v, i) => {
    if (typeof v !== 'string') return [];
    if (urlPassword(v)) return [i];
    const flag = /^--?([^=\s]+)(?:=([\s\S]*))?$/.exec(v);
    if (flag === null || !secretName(flag[1])) return [];
    const value = flag[2] ?? (typeof a[i + 1] === 'string' && !a[i + 1].startsWith('-') ? a[i + 1] : undefined);
    return value !== undefined && !VARIABLE.test(value) && !fileReference(flag[1], value) ? [i] : [];
  });
}
/**
 * A target group ARN; groups 1 and 2 are its region and account. The guard refuses what is no target group ARN, a list
 * whose bindings name more than one account or region, a region other than the cluster's when the caller names it, and
 * (landing E11) a target group that is not one of the call's own when the caller names those: the helper passes the
 * property TargetGroups, the ARNs of the target groups the calling stack made for exactly this call. So another stack's
 * target group in the same account and region is refused, though AmazonEKSLoadBalancingPolicy allows
 * elasticloadbalancing:RegisterTargets on every targetgroup/*\/* of the account (read 2026-12-03).
 * shortcut: TargetGroups and the list come from the same synth or plan; this catches a mistake in a manifest or the
 * configuration, not a template written to attack the account, the same model as the rest of the guard.
 */
export const TARGET_GROUP_ARN = /^arn:aws(?:-cn|-us-gov)?:elasticloadbalancing:([a-z]{2}(?:-[a-z]+)+-[0-9]+):([0-9]{12}):targetgroup\/[A-Za-z0-9-]{1,32}\/[0-9a-f]+$/;

type Loose = Record<string, any>;
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** What makes an object of an allowed kind too dangerous to apply; empty when nothing does. */
export function contentProblems(o: K8sObject): string[] {
  const problems: string[] = [];
  const ns = o.kind === 'Namespace' ? o.metadata.name : o.metadata.namespace;
  const id = o.kind === 'Namespace' ? `Namespace ${o.metadata.name}` : `${o.kind} ${ns}/${o.metadata.name}`;
  if (typeof ns === 'string' && SYSTEM_NAMESPACES.includes(ns)) {
    if (!Object.hasOwn(SYSTEM_ALLOWED, id)) problems.push(`namespace ${ns} belongs to Kubernetes and EKS; the applier writes nothing there`);
    else if (!isDeepStrictEqual(o, SYSTEM_ALLOWED[id])) problems.push(`${id} must be exactly the object of SYSTEM_ALLOWED`);
  }
  const x = o as Loose;
  if (o.kind === 'ClusterRoleBinding' || o.kind === 'RoleBinding') {
    if (x.roleRef?.name === 'cluster-admin') problems.push('binds cluster-admin');
    for (const s of arr(x.subjects)) {
      if ((s?.kind === 'Group' || s?.kind === 'User') && typeof s.name === 'string' && s.name.startsWith('system:')) problems.push(`binds the ${s.kind} ${s.name}`);
    }
  }
  if (o.kind === 'ClusterRole' || o.kind === 'Role') {
    // Server-side apply with force would take over a built-in role of the same name (E04b verifier P22 to P24);
    // names with a colon (system:*, eks:*) already fail the DNS-1123 check of check().
    if (typeof o.metadata.name !== 'string' || !o.metadata.name.startsWith(ROLE_PREFIX)) problems.push(`name must start with ${ROLE_PREFIX}: a built-in role such as cluster-admin, admin, edit or view is never replaced`);
    if (x.aggregationRule !== undefined) problems.push('is an aggregated ClusterRole');
    arr(x.rules).forEach((r, i) => {
      for (const v of arr(r?.verbs)) if (ROLE_VERBS_REFUSED.includes(v)) problems.push(`rule ${i} has the verb ${v}`);
      for (const field of ['apiGroups', 'resources', 'nonResourceURLs']) {
        if (arr(r?.[field]).some((v) => typeof v === 'string' && v.includes('*'))) problems.push(`rule ${i} has a wildcard in ${field}`);
      }
      for (const v of arr(r?.resources)) if (typeof v === 'string' && RESOURCES_REFUSED.includes(v.toLowerCase())) problems.push(`rule ${i} grants ${v}`);
    });
  }
  // A ConfigMap key reaches a pod as a variable (configMapKeyRef) or a file; neither may carry a password (E04e
  // verifier S15f, S15g). The host files of a generation are text files, read the same way.
  if (o.kind === 'ConfigMap') {
    for (const [k, v] of Object.entries(x.data ?? {})) if (typeof v === 'string' && urlPassword(v)) problems.push(`data ${k} holds a URL with a password`);
  }
  if (o.kind === 'PersistentVolume') {
    if (x.spec?.hostPath !== undefined) problems.push('is a host path (spec.hostPath)');
    if (x.spec?.local !== undefined) problems.push('is a local path of a node (spec.local)');
  }
  if (o.kind === 'Service') {
    // Decision O-7: the target groups of the stacks carry the traffic through TargetGroupBindings; Auto Mode makes no
    // load balancer, and no node port opens on the public nodes.
    const type = x.spec?.type;
    if (type !== undefined && type !== 'ClusterIP') problems.push(`is of type ${type}: only ClusterIP (decision O-7, the stack's target groups carry the traffic)`);
    if (x.spec?.externalIPs !== undefined) problems.push('has externalIPs (CVE-2020-8554: it takes over traffic to those addresses)');
  }
  if (o.kind === 'TargetGroupBinding' && !(typeof x.spec?.targetGroupARN === 'string' && TARGET_GROUP_ARN.test(x.spec.targetGroupARN))) {
    problems.push('spec.targetGroupARN is no target group ARN (arn:aws:elasticloadbalancing:<region>:<account>:targetgroup/<name>/<id>)');
  }
  // The controller would open the security groups named there (eks.amazonaws.com/v1; E04d verifier T01); the stacks set
  // the target groups' ingress themselves.
  if (o.kind === 'TargetGroupBinding' && x.spec?.networking !== undefined) problems.push('has spec.networking: the stacks, not the binding, open the security groups');
  if (WORKLOADS.includes(o.kind)) {
    const pod: Loose = x.spec?.template?.spec ?? {};
    const hostHere = typeof ns === 'string' && HOST_NETWORK_NAMESPACES.includes(ns);
    const only = HOST_NETWORK_NAMESPACES.join(' and ');
    // Unconfined and Localhost (a profile file of the node) are refused everywhere. Unset is the kubelet's default,
    // Unconfined without seccompDefault: the slots and coturn leave it unset in bbb-media and bbb-turn, as on ECS; every
    // other pod template runs each container under RuntimeDefault (the frontend sets it for the pod).
    const seccomp = (sc: Loose) => sc?.seccompProfile?.type;
    const loose = (type: unknown) => ['unconfined', 'localhost'].includes(String(type).toLowerCase());
    if (pod.hostPID === true) problems.push('pod template has hostPID');
    if (pod.hostIPC === true) problems.push('pod template has hostIPC');
    if (pod.hostNetwork === true && !hostHere) problems.push(`pod template has hostNetwork outside ${only}`);
    for (const v of arr(pod.volumes)) {
      if (v?.hostPath !== undefined) problems.push(`pod template mounts a host path (volume ${v.name})`);
      if (arr(v?.projected?.sources).some((s) => s?.serviceAccountToken !== undefined)) problems.push(`pod template mounts a service account token (volume ${v.name}, projected serviceAccountToken)`);
    }
    // No workload of the list reads the Kubernetes API (the scaler and the generation guard are Lambda functions); the
    // pod's value wins over its service account's. The Pod Identity webhook adds its own token volume at admission.
    if (pod.automountServiceAccountToken !== false) problems.push('pod template must set automountServiceAccountToken: false');
    if (pod.ephemeralContainers !== undefined) problems.push('pod template has ephemeralContainers');
    if (loose(seccomp(pod.securityContext))) problems.push(`pod template has seccompProfile ${seccomp(pod.securityContext)}`);
    // Landing E11 (E04e verifier E15 to E17): no pod or container sets an SELinux context (super_t runs unconfined) or
    // leaves AppArmor (Unconfined, or Localhost: a profile file of the node), in bbb-media and bbb-turn neither, where
    // Pod Security is privileged. RuntimeDefault, the node's own default, stays allowed.
    const confinement = (sc: Loose, who: string) => {
      if (sc?.seLinuxOptions !== undefined) problems.push(`${who} sets seLinuxOptions: the node's SELinux context is the one allowed`);
      if (loose(sc?.appArmorProfile?.type)) problems.push(`${who} has appArmorProfile ${sc.appArmorProfile.type}`);
    };
    confinement(pod.securityContext, 'pod template');
    for (const a of Object.keys(x.spec?.template?.metadata?.annotations ?? {})) {
      if (SECCOMP_ANNOTATIONS.some((p) => a.startsWith(p))) problems.push(`pod template has the annotation ${a}: seccompProfile is the one place`);
      if (a.startsWith(APPARMOR_ANNOTATION)) problems.push(`pod template has the annotation ${a}: appArmorProfile is the one place`);
    }
    const selected = pod.nodeSelector?.[POOL_LABEL];
    const own = hostPlacement(ns, x.spec?.template?.metadata?.labels?.['bbb-generation']);
    if (ns === 'bbb-media' && own === undefined) problems.push('pod template in bbb-media must carry the label bbb-generation gN (N 1 to 999)');
    if (ns !== 'bbb-media' && x.spec?.template?.metadata?.labels?.['bbb-generation'] !== undefined) problems.push('pod template outside bbb-media carries the label bbb-generation of a slot');
    if (own !== undefined && selected !== own.pool) problems.push(`pod template in ${ns} must select the node pool ${own.pool} (nodeSelector ${POOL_LABEL})`);
    for (const [space, pools] of Object.entries(HOST_NODE_POOLS)) {
      if (ns !== space && typeof selected === 'string' && pools.test(selected)) problems.push(`pod template selects the node pool ${selected} of ${space}`);
    }
    arr(pod.tolerations).forEach((t, i) => {
      if (own === undefined || !isDeepStrictEqual(t, own.toleration)) problems.push(`pod template toleration ${i} goes beyond what ${ns} needs (${own === undefined ? 'none' : `only the taint of ${own.pool}`})`);
    });
    if (pod.nodeName !== undefined) problems.push('pod template sets nodeName: it skips the scheduler, node pools and taints');
    const affinity: Loose = pod.affinity?.nodeAffinity ?? {};
    const terms = [...arr(affinity.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms), ...arr(affinity.preferredDuringSchedulingIgnoredDuringExecution).map((p) => p?.preference)];
    if (terms.some((t) => [...arr(t?.matchExpressions), ...arr(t?.matchFields)].some((e) => e?.key === POOL_LABEL))) problems.push(`pod template names ${POOL_LABEL} in nodeAffinity: only nodeSelector chooses the node pool`);
    for (const c of [...arr(pod.initContainers), ...arr(pod.containers), ...arr(pod.ephemeralContainers)]) {
      const sc: Loose = c?.securityContext ?? {};
      if (sc.privileged === true) problems.push(`container ${c.name} is privileged`);
      if (sc.allowPrivilegeEscalation === true) problems.push(`container ${c.name} sets allowPrivilegeEscalation: true`);
      confinement(sc, `container ${c.name}`);
      if (loose(seccomp(sc))) problems.push(`container ${c.name} has seccompProfile ${seccomp(sc)}`);
      else if (!hostHere && (seccomp(sc) ?? seccomp(pod.securityContext)) !== 'RuntimeDefault') problems.push(`container ${c.name} must run under seccompProfile RuntimeDefault (its own or the pod's) outside ${only}`);
      for (const cap of arr(sc.capabilities?.add)) {
        if (!CAPABILITIES.includes(cap)) problems.push(`container ${c.name} adds the capability ${cap}`);
        else if (cap === 'NET_ADMIN' && !hostHere) problems.push(`container ${c.name} adds NET_ADMIN outside ${only}`);
      }
      for (const e of arr(c?.env)) {
        if (typeof e?.name !== 'string') continue;
        // Kubernetes takes printable ASCII only; a lookalike letter (Greek E in SECRET) would slip past secretName().
        if (/[^ -~]/.test(e.name)) problems.push(`container ${c.name} sets a variable whose name is not printable ASCII`);
        else if (secretName(e.name) && e.valueFrom?.secretKeyRef === undefined) problems.push(`container ${c.name} sets ${e.name} without a secretKeyRef`);
        else if (typeof e.value === 'string' && urlPassword(e.value)) problems.push(`container ${c.name} sets ${e.name} to a URL with a password`);
      }
      // envFrom with a ConfigMap turns every key into a variable whose name no rule here reads.
      for (const f of arr(c?.envFrom)) if (f?.configMapRef !== undefined) problems.push(`container ${c.name} takes variables from a ConfigMap (envFrom configMapRef)`);
      for (const field of ['command', 'args']) {
        for (const i of secretArguments(c?.[field])) problems.push(`container ${c.name} has a secret as a literal in ${field} ${i}`);
      }
      for (const field of EXEC_FIELDS) {
        const hook = field.split('.').reduce((h: Loose | undefined, k) => h?.[k], c);
        for (const i of secretArguments(hook?.exec?.command)) problems.push(`container ${c.name} has a secret as a literal in ${field}.exec.command ${i}`);
      }
    }
  }
  return problems;
}

/**
 * Each manifest as an object of KINDS with its name and, for a namespaced kind, its namespace; the problems otherwise.
 * `region`: the cluster's; every TargetGroupBinding must name a target group there (the helper passes it).
 * `targetGroups`: the call's own target groups; every TargetGroupBinding must name one of them (the helper passes them).
 */
export function check(manifests: readonly unknown[], { region, targetGroups }: { region?: string; targetGroups?: readonly string[] } = {}): { ok: { object: K8sObject; rule: KindRule }[]; problems: string[] } {
  const ok: { object: K8sObject; rule: KindRule }[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  // The target groups of one list belong to one stack: one account, one region (TARGET_GROUP_ARN).
  const places = new Set<string>();
  // A binding must name a role of this same list: a built-in role (admin, edit, system:controller:*, eks:*) carries
  // rights this check never sees, some of them escalate or bind.
  const roles = new Set(manifests.flatMap((m) => {
    const o = m as Loose;
    return (o?.kind === 'ClusterRole' || o?.kind === 'Role') && typeof o.metadata?.name === 'string' ? [`${o.kind} ${o.kind === 'Role' ? `${o.metadata.namespace}/` : ''}${o.metadata.name}`] : [];
  }));
  manifests.forEach((m, i) => {
    const o = m as K8sObject;
    const kind = typeof o?.kind === 'string' ? o.kind : undefined;
    const name = typeof o?.metadata?.name === 'string' ? o.metadata.name : undefined;
    if (kind === undefined || name === undefined) {
      problems.push(`manifest ${i}: not an object with kind and metadata.name`);
      return;
    }
    const at = `manifest ${i} (${kind} ${name})`;
    const rule = Object.hasOwn(KINDS, kind) ? KINDS[kind] : undefined;
    if (rule === undefined) {
      problems.push(`${at}: kind ${kind} is not allowed${Object.hasOwn(REFUSED, kind) ? `: ${REFUSED[kind]}` : ''}`);
      return;
    }
    if (o.apiVersion !== rule.apiVersion) problems.push(`${at}: apiVersion must be ${rule.apiVersion}`);
    const ns = o.metadata.namespace;
    if (rule.namespaced && typeof ns !== 'string') problems.push(`${at}: needs metadata.namespace`);
    if (!rule.namespaced && ns !== undefined) problems.push(`${at}: is cluster-wide and takes no metadata.namespace`);
    if (!isDnsName(name)) problems.push(`${at}: metadata.name is not a DNS-1123 name`);
    if (typeof ns === 'string' && !isDnsName(ns)) problems.push(`${at}: metadata.namespace is not a DNS-1123 name`);
    for (const p of contentProblems(o)) problems.push(`${at}: ${p}`);
    if (kind === 'ClusterRoleBinding' || kind === 'RoleBinding') {
      const ref: Loose = (o as Loose).roleRef ?? {};
      const want = ref.kind === 'ClusterRole' ? `ClusterRole ${ref.name}` : ref.kind === 'Role' && kind === 'RoleBinding' ? `Role ${ns}/${ref.name}` : undefined;
      if (want === undefined || !roles.has(want)) problems.push(`${at}: roleRef ${ref.kind} ${ref.name} is no role of this list`);
    }
    const arn = kind === 'TargetGroupBinding' ? TARGET_GROUP_ARN.exec(String((o as Loose).spec?.targetGroupARN)) : null;
    if (arn !== null) {
      const place = `account ${arn[2]} in ${arn[1]}`;
      if (places.size > 0 && !places.has(place)) problems.push(`${at}: target group of ${place}, another than the list's ${[...places][0]}`);
      else if (region !== undefined && arn[1] !== region) problems.push(`${at}: target group in ${arn[1]}, not in the cluster's region ${region}`);
      places.add(place);
      if (targetGroups !== undefined && !targetGroups.includes(arn[0])) problems.push(`${at}: target group is not one of this call's own (property TargetGroups)`);
    }
    const key = `${kind}/${ns ?? ''}/${name}`;
    if (seen.has(key)) problems.push(`${at}: appears twice`);
    seen.add(key);
    ok.push({ object: o, rule });
  });
  return { ok, problems };
}

/** The cluster's region and the call's own target groups, which check() holds every TargetGroupBinding to. */
export interface GuardOptions { readonly region?: string; readonly targetGroups?: readonly string[] }
type Checked = { object: K8sObject; rule: KindRule };
const phase = ({ object: o, rule }: Checked) => (Object.hasOwn(SYSTEM_ALLOWED, `${o.kind} ${o.metadata.namespace}/${o.metadata.name}`) ? -1 : rule.phase);
const idOf = ({ object, rule }: Checked) => ({ kind: object.kind, ...(rule.namespaced ? { namespace: object.metadata.namespace } : {}), name: object.metadata.name });
const refOf = (m: Checked): Ref & { name: string } => ({ apiVersion: m.rule.apiVersion, plural: m.rule.plural, ...idOf(m) });

const [SLOT_LABEL_KEY, SLOT_LABEL_VALUE] = SLOT_SELECTOR.split('=');
/** A slot Deployment: the scaler sets its spec.replicas (src/kube.ts scale), the manifest only its value at creation. */
const scalerOwnsReplicas = (o: K8sObject) => o.kind === 'Deployment' && o.metadata.namespace === MEDIA_NAMESPACE && o.metadata.labels?.[SLOT_LABEL_KEY] === SLOT_LABEL_VALUE;

/**
 * Landing F11 (stage pe2, PE2b finding F5): what the applier sends for `object` when the cluster holds `live`. A slot
 * Deployment that exists keeps its spec.replicas: the field goes out only with the live value, otherwise it stays out
 * of the apply. With force, the manifest's replicas 0 took the field back from the scaler and ended the running
 * meetings of every slot whose generation's list changed. Sent with the live value, the field keeps its value whoever
 * owns it; left out, it stays the scaler's, whose scale took it over. Never left out with the live value: when the
 * applier still owns the field (the scaler never scaled the slot), server-side apply would remove it, and Kubernetes
 * would default it to 1 and start the slot.
 * shortcut: GET and apply are two calls; a scale by the scaler between them (one run a minute, an apply only on a
 * deploy) can still be set back once on a slot whose live value was 0 at the GET, a slot that held no meeting yet.
 * And a slot Deployment with live replicas 1 that is deleted between them is created again by the apply without
 * replicas, which Kubernetes defaults to 1; no path of the product deletes a slot Deployment while it applies the
 * same one (a generation leaves through its own applier call).
 */
export function applied(object: K8sObject, live: K8sObject | undefined): K8sObject {
  if (live === undefined || !scalerOwnsReplicas(object)) return object;
  const spec = object.spec as Record<string, unknown> | undefined;
  if (spec?.replicas === undefined || spec.replicas === (live.spec as Record<string, unknown> | undefined)?.replicas) return object;
  const { replicas: _, ...rest } = spec;
  return { ...object, spec: rest };
}

/** Applies `manifests` in phase order; refuses the whole list before any call when one manifest is refused. */
export async function applyManifests(client: K8sClient, manifests: readonly unknown[], options: ApplyOptions & GuardOptions & { log: (line: string) => void }): Promise<ApplyReport[]> {
  const { ok, problems } = check(manifests, { region: options.region, targetGroups: options.targetGroups });
  if (problems.length > 0) throw new ApplyError(`k8s-apply: ${problems.length} manifest(s) refused, nothing applied:\n${problems.join('\n')}`, []);
  const ordered = ok.map((m, i) => ({ ...m, i })).sort((a, b) => phase(a) - phase(b) || a.i - b.i);
  const done: ApplyReport[] = [];
  for (const m of ordered) {
    const id = idOf(m);
    try {
      const before = await client.get(refOf(m));
      const after = await client.apply(refOf(m), applied(m.object, before), options);
      const result: ApplyResult = before === undefined || after.created ? 'created'
        : after.object.metadata.resourceVersion === before.metadata.resourceVersion ? 'unchanged' : 'changed';
      done.push({ ...id, result });
      options.log(`k8s-apply: ${label(id)}: ${result}`);
    } catch (e) {
      throw new ApplyError(`k8s-apply: ${label(id)}: ${(e as Error).message}`, done, e);
    }
  }
  return done;
}

export type RemoveResult = 'deleted' | 'already-deleting' | 'absent' | 'kept';
export interface RemoveReport { readonly kind: string; readonly namespace?: string; readonly name: string; readonly result: RemoveResult }

/**
 * Landing E11: deletes the objects of `manifests` in the reverse order of the apply (the bindings first, then the
 * workloads, then what they use), after the same check as the apply. A refused list deletes nothing: the apply refused it
 * as a whole too, so this list never put an object in the cluster (unless the guard became stricter since; then its
 * objects stay, as before E11). Landing E12a: that case is logged at error level (`error`, in the Lambda log the level
 * ERROR) and the delete still reports success, so a stack delete, a rollback or a Terraform destroy is not blocked by
 * objects the guard no longer takes. A Namespace stays (deleting it would take every object in it, those
 * of other calls too), and so does an object of SYSTEM_ALLOWED. What a deleted object owns (a Deployment's ReplicaSets
 * and pods) goes in the background, each pod with its own grace; the helper does not wait for it.
 * shortcut: no wait until the objects are gone (a TargetGroupBinding's finalizer, a PersistentVolumeClaim in use); E10
 * measures whether a binding whose target group the stack deletes right after is left behind.
 */
export async function removeManifests(client: K8sClient, manifests: readonly unknown[], options: GuardOptions & { log: (line: string) => void; error: (line: string) => void }): Promise<RemoveReport[]> {
  const { ok, problems } = check(manifests, options);
  if (problems.length > 0) {
    options.error(`k8s-apply: delete: ${problems.length} manifest(s) refused, nothing deleted; objects the list applied before stay in the cluster:\n${problems.join('\n')}`);
    return [];
  }
  const ordered = ok.map((m, i) => ({ ...m, i })).sort((a, b) => phase(b) - phase(a) || b.i - a.i);
  const done: RemoveReport[] = [];
  for (const m of ordered) {
    const id = idOf(m);
    const keep = m.object.kind === 'Namespace' || phase(m) === -1;
    try {
      const result: RemoveResult = keep ? 'kept' : await client.remove(refOf(m), 0, 'Background');
      done.push({ ...id, result });
      options.log(`k8s-apply: ${label(id)}: ${keep ? 'stays in the cluster' : result}`);
    } catch (e) {
      throw new ApplyError(`k8s-apply: ${label(id)}: ${(e as Error).message}`, [], e);
    }
  }
  return done;
}

/** The namespaces whose Deployments the helper waits for after the apply: the frontend's (Scalelite, Greenlight). */
export const WAIT_NAMESPACES: readonly string[] = ['bbb-frontend'];
/** The longest wait for one Deployment to become available, never past the request's deadline. */
export const AVAILABLE_MS = 600_000;
export const AVAILABLE_POLL_MS = 10_000;

/**
 * Landing E11 (E05 verifier): waits until each Deployment of `manifests` in WAIT_NAMESPACES has rolled out and is
 * available, as `kubectl rollout status` reads it, plus its condition Available: the controller saw the applied
 * generation, every replica runs the new template, no old replica is left and every new one is available. Fails at
 * once when the Deployment reports ProgressDeadlineExceeded or is gone, and after AVAILABLE_MS or at the deadline. The
 * slots (bbb-media, 0 replicas until the scaler sets one) and coturn (bbb-turn) are not waited for.
 */
export async function waitForDeployments(client: K8sClient, manifests: readonly K8sObject[], deps: { sleep: (ms: number) => Promise<unknown>; now: () => number; log: (line: string) => void; deadline: number }): Promise<void> {
  const rule = KINDS.Deployment;
  for (const d of manifests.filter((m) => m.kind === 'Deployment' && WAIT_NAMESPACES.includes(String(m.metadata.namespace)))) {
    const id = { kind: 'Deployment', namespace: d.metadata.namespace, name: d.metadata.name };
    const until = Math.min(deps.deadline, deps.now() + AVAILABLE_MS);
    for (;;) {
      const current = (await client.get({ apiVersion: rule.apiVersion, plural: rule.plural, ...id })) as Loose | undefined;
      if (current === undefined) throw new Error(`k8s-apply: ${label(id)} disappeared while it rolled out`);
      const s: Loose = current.status ?? {};
      const conditions = arr(s.conditions);
      if (conditions.some((c) => c?.type === 'Progressing' && c?.reason === 'ProgressDeadlineExceeded')) {
        throw new Error(`k8s-apply: ${label(id)} did not roll out (ProgressDeadlineExceeded); the reason is in its pods' events`);
      }
      const updated = Number(s.updatedReplicas ?? 0);
      const rolledOut = Number(s.observedGeneration ?? 0) >= Number(current.metadata?.generation ?? 1)
        && updated >= Number(current.spec?.replicas ?? 1) && Number(s.replicas ?? 0) <= updated && Number(s.availableReplicas ?? 0) >= updated
        && conditions.some((c) => c?.type === 'Available' && c?.status === 'True');
      if (rolledOut) {
        deps.log(`k8s-apply: ${label(id)}: available`);
        break;
      }
      if (deps.now() + AVAILABLE_POLL_MS > until) throw new Error(`k8s-apply: ${label(id)} was not available within ${AVAILABLE_MS / 1000} s or the deadline`);
      await deps.sleep(AVAILABLE_POLL_MS);
    }
  }
}

/**
 * Deploy helper k8s-apply (landing E04): the Cluster layer's custom resource (CDK) and aws_lambda_invocation (Terraform)
 * hand it the manifests of assets/k8s/, filled at synth or plan time from the configuration and the layer's own values
 * (cdk/lib/k8s-manifests.ts, terraform/modules/cluster/k8s.tf) and from nothing else.
 * - Create and update: the whole list with server-side apply, field manager FIELD_MANAGER and force: the applier owns
 *   these objects, so a field someone changed by hand goes back to the configuration's value, except spec.replicas of
 *   a slot Deployment that exists, which is the scaler's (applied(), landing F11). An object that left the
 *   list stays in the cluster and is named in the log: deleting a NodePool ends the nodes on it, before the Media
 *   layer's generation guard could refuse it.
 * - A Job (the Frontend layer's greenlight-setup, landing E05): before the apply its previous run goes, after it the
 *   helper waits until the Job is Complete and fails when it Failed (src/greenlight-setup-eks.ts).
 * - After the apply (landing E11) the helper waits until the Deployments of WAIT_NAMESPACES are available
 *   (waitForDeployments).
 * - Delete with OnDelete keep: no call. The objects go with the cluster, which the Cluster layer deletes after the
 *   other layers. With OnDelete delete (landing E11; the call of one generation, which the Media layer removes when the
 *   generation leaves the configuration, after its generation guard let it go; landing E12a: the TURN call, removed with
 *   turn.hosts 0): the objects of the list go (removeManifests). A call made before E11 has no OnDelete and keeps.
 * - The function runs in the VPC, because the API endpoint is private. Right after the cluster turns ACTIVE the endpoint
 *   may not answer yet and the access entry may not be in force: a network error, a timeout and a 401 or 403 repeat the
 *   whole apply or delete, with waits doubling from FIRST_RETRY_MS up to RETRY_CAP_MS, for at most RETRY_MS after the
 *   first failure and never past the deadline. Server-side apply is idempotent and a delete of an object already gone
 *   counts as done, so a repeat changes nothing twice. A refused list and every other answer of the server fail the
 *   request at once.
 * Properties: K8S_APPLY_PROPERTIES.
 */
export const K8S_APPLY_PROPERTIES = {
  ClusterName: 'the EKS cluster name, which the bearer of each request names (src/k8s.ts)',
  Region: 'the region of the cluster and of its regional STS endpoint',
  Endpoint: 'the private API endpoint of the cluster, https://<id>.<suffix>.<region>.eks.amazonaws.com',
  CaData: 'the certificate authority of the cluster, base64 of its PEM',
  Manifests: 'the filled manifests of assets/k8s/ as one JSON list in a string (CloudFormation passes every property of a custom resource as a string)',
  TargetGroups: 'the ARNs of the target groups the calling stack made for the bindings of this call, as one JSON list in a string ([] for none); every TargetGroupBinding of Manifests names one of them',
  OnDelete: 'keep: a delete makes no call, the objects go with the cluster; delete: a delete removes the objects of Manifests (one generation of the Media layer, and TURN)',
} as const;
export const FIELD_MANAGER = 'bbb-applier';
export const PHYSICAL_ID = 'k8s-apply';
export const RETRY_MS = 600_000;
/**
 * Landing F3: the applier's limit per request, above k8s.ts TIMEOUT_MS. An admission webhook may hold a write for its
 * timeoutSeconds before the API server answers (the pinned add-ons: 10 s, cdk/test/fixtures/addon-webhooks.json;
 * Kubernetes allows up to 30 s), and mutating webhooks run one after another. With 10 s the client gave up on every
 * write a working but slow webhook held, and the retries met the same webhook again. The scaler and the guard keep
 * TIMEOUT_MS: their function has 30 s in all (cdk/lib/eks-scaler-stack.ts KUBE_TIMEOUT).
 */
export const REQUEST_MS = 30_000;
export const FIRST_RETRY_MS = 5_000;
export const RETRY_CAP_MS = 60_000;

export interface K8sApplyDeps {
  /** The function's own role: the Lambda environment's credentials. */
  readonly credentials: () => Promise<Credentials>;
  /** Tests pass node:http against the fake API server; absent: node:https. */
  readonly transport?: Transport;
  readonly sleep: (ms: number) => Promise<unknown>;
  readonly now: () => number;
  readonly log: (line: string) => void;
  /** A line at error level (console.error: Lambda's text log format marks it ERROR); landing E12a, a refused delete. */
  readonly error: (line: string) => void;
}

/** A failure that a later attempt may not have: no answer at all, or the access entry not yet in force. A refused list has no cause. */
function transient(e: unknown): boolean {
  if (!(e instanceof ApplyError) || !(e.cause instanceof Error)) return false;
  return e.cause instanceof K8sError ? e.cause.status === 401 || e.cause.status === 403 : true;
}

function manifestList(properties: Record<string, unknown>): unknown[] {
  let list: unknown;
  try {
    list = JSON.parse(text(properties, 'Manifests'));
  } catch (e) {
    throw new Error(`property Manifests is no JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(list) || list.length === 0) throw new Error('property Manifests must be a non-empty JSON list');
  return list;
}

function targetGroupList(properties: Record<string, unknown>): string[] {
  let list: unknown;
  try {
    list = JSON.parse(text(properties, 'TargetGroups'));
  } catch (e) {
    throw new Error(`property TargetGroups is no JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(list) || !list.every((a) => typeof a === 'string' && TARGET_GROUP_ARN.test(a))) throw new Error('property TargetGroups must be a JSON list of target group ARNs');
  return list;
}

function onDelete(properties: Record<string, unknown>): 'keep' | 'delete' {
  const value = text(properties, 'OnDelete');
  if (value !== 'keep' && value !== 'delete') throw new Error(`property OnDelete must be keep or delete, not ${JSON.stringify(value)}`);
  return value;
}

export async function k8sApplyHelper(request: Request, deps: K8sApplyDeps): Promise<Result> {
  const p = request.properties;
  if (request.action === 'delete' && (p.OnDelete === undefined || onDelete(p) === 'keep')) {
    deps.log('k8s-apply: delete: no call, the objects go with the cluster');
    return { physicalId: request.physicalId ?? PHYSICAL_ID };
  }
  const cluster = { name: text(p, 'ClusterName'), region: text(p, 'Region'), endpoint: text(p, 'Endpoint'), caData: text(p, 'CaData') };
  const manifests = manifestList(p);
  const guard: GuardOptions = { region: cluster.region, targetGroups: targetGroupList(p) };
  if (request.action !== 'delete') onDelete(p);
  const client = k8sClient({ cluster, credentials: deps.credentials, transport: deps.transport, timeoutMs: REQUEST_MS });
  const waits = { sleep: deps.sleep, now: deps.now, log: deps.log, deadline: request.deadline };
  const attempt = async (): Promise<Result> => {
    if (request.action === 'delete') {
      const done = await removeManifests(client, manifests, { ...guard, log: deps.log, error: deps.error });
      return { physicalId: request.physicalId ?? PHYSICAL_ID, data: { Deleted: String(done.filter((d) => d.result === 'deleted').length) } };
    }
    const jobs = check(manifests, guard).problems.length === 0 ? (manifests as K8sObject[]).filter((m) => m.kind === 'Job') : [];
    for (const job of jobs) await replaceJob(client, job, waits);
    const done = await applyManifests(client, manifests, { fieldManager: FIELD_MANAGER, force: true, log: deps.log, ...guard });
    for (const job of jobs) await waitForJob(client, job, waits);
    await waitForDeployments(client, manifests as K8sObject[], waits);
    if (request.action === 'update' && request.oldProperties !== undefined) {
      const now = new Set(done.map(label));
      const before = check(manifestList(request.oldProperties)).ok.map((m) => label(idOf(m)));
      for (const gone of before.filter((l) => !now.has(l))) deps.log(`k8s-apply: ${gone}: left the list and stays in the cluster`);
    }
    return { physicalId: PHYSICAL_ID, data: { Applied: String(done.length) } };
  };
  let first: number | undefined;
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (e) {
      if (!transient(e)) throw e;
      const now = deps.now();
      first ??= now;
      const wait = Math.min(RETRY_CAP_MS, FIRST_RETRY_MS * 2 ** (n - 1));
      if (now + wait > Math.min(first + RETRY_MS, request.deadline)) throw e;
      deps.log(`k8s-apply: attempt ${n} failed (${errorText(e).split('\n')[0]}); next attempt in ${wait / 1000} s`);
      await deps.sleep(wait);
    }
  }
}
