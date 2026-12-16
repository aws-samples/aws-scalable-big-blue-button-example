import * as fs from 'node:fs';
import * as path from 'node:path';
import { Config } from './config';
import { REPO_ROOT } from './upstream-image';

/**
 * The Kubernetes objects of platform eks (landing E04): the templates of assets/k8s/, filled at synth time from the
 * configuration and the stack's own values, and from nothing else; terraform/modules/cluster/k8s.tf fills the same
 * files the same way, and tools/parity-check.mjs compares the filled lists of both.
 *
 * A template is a JSON list of manifests. A placeholder is a whole JSON string "${name}" and becomes the JSON of the
 * value (a string, number, list or object), so a template stays valid JSON and a value cannot leave its field. A
 * "${" anywhere else, or a name without a value, stops synth. The applier (automation/src/k8s-apply.ts) checks the
 * filled list again: kinds, DNS-1123 names and the content guard.
 */

export const K8S_DIR = path.join(REPO_ROOT, 'assets', 'k8s');
const PLACEHOLDER = /"\$\{([A-Za-z]+)\}"/g;

/** `template` with each placeholder replaced by the JSON of its value, parsed. */
export function fill(template: string, values: Readonly<Record<string, unknown>>, file = 'template'): unknown[] {
  if (template.replace(PLACEHOLDER, '').includes('${')) throw new Error(`assets/k8s/${file}: a placeholder must be a whole JSON string "\${name}"`);
  const text = template.replace(PLACEHOLDER, (_, name: string) => {
    if (!Object.hasOwn(values, name)) throw new Error(`assets/k8s/${file}: no value for the placeholder \${${name}}`);
    return JSON.stringify(values[name]);
  });
  return JSON.parse(text) as unknown[];
}

const read = (file: string) => fs.readFileSync(path.join(K8S_DIR, file), 'utf8');

/** The stack's own values the templates take; tokens of CloudFormation are fine (resolved into the custom resource). */
export interface K8sRefs {
  /** The node role's name (NodeClass spec.role). */
  readonly nodeRole: string;
  readonly publicSubnets: readonly string[];
  /** The security groups of the BigBlueButton hosts and of Greenlight and Scalelite (network-stack.ts bbbHost, tasks). */
  readonly mediaGroup: string;
  readonly frontendGroup: string;
  readonly stageKeyArn: string;
}

/** The root volume of a media node, as an ECS slot host's (bbb-slot-generation.ts ROOT_VOLUME_GIB). */
export const MEDIA_VOLUME_GIB = 130;

/**
 * Landing F15 (stage proof PE2e, finding F1): snatPolicy of the NodeClass bbb-media. With Auto Mode's default Random
 * the slot node rewrote the source port of the packets the SFU (host network) sent to the TURN node's public address,
 * so a part of the relay paths failed (TURN-1). Disabled only with TURN hosts: then the Network layer has the Secrets
 * Manager interface endpoint, which the one pod of a slot node outside the host network that leaves the VPC (the
 * Secrets Store provider) needs once its packets leave from its private address. Random is the value the API stores
 * when the field is absent, so a stage without TURN sees no change.
 */
export const mediaSnatPolicy = (config: Config): 'Disabled' | 'Random' => (config.turn.hosts > 0 ? 'Disabled' : 'Random');

/**
 * The manifests the Cluster layer applies: the ConfigMap that turns on the Network Policy Controller of Auto Mode
 * (kube-system/amazon-vpc-cni; without it no NetworkPolicy takes effect), namespaces, the NodeClasses bbb-media and bbb-frontend, one NodePool bbb-<g>
 * per generation (bbb.generation and bbb.retiring), the NodePool frontend, the RBAC of the scaler and the generation
 * guard, the admission policy for the host network and the NetworkPolicies of bbb-frontend, in that order.
 */
export function k8sManifests(config: Config, refs: K8sRefs): unknown[] {
  const eks = config.eks!;
  const common = {
    nodeRole: refs.nodeRole,
    publicSubnetTerms: refs.publicSubnets.map((id) => ({ id })),
    mediaGroupTerms: [{ id: refs.mediaGroup }],
    frontendGroupTerms: [{ id: refs.frontendGroup }],
    stageKeyArn: refs.stageKeyArn,
    mediaVolumeSize: `${MEDIA_VOLUME_GIB}Gi`,
    expireAfter: `${eks.nodeMaxAgeHours}h`,
    // Landing F16 (stage proof PE2f, finding F3; F15 item 5, option C): the pod's grace (eks.forcedDrainHours) plus
    // eks.forcedDrainHours. Karpenter deletes a pod so that its grace ends at the node's deadline; with the node's grace
    // equal to the pod's it deleted the pod at the expiry (PE2e-F4), its targets left the groups and the meeting broke.
    // Now the pod stays eks.forcedDrainHours longer, and the scaler drains it through Scalelite (observe-eks.ts).
    terminationGracePeriod: `${2 * eks.forcedDrainHours}h`,
    frontendInstanceTypes: eks.frontendInstanceTypes,
    mediaSnatPolicy: mediaSnatPolicy(config),
  };
  const generations = [config.bbb.generation, ...(config.bbb.retiring ?? []).map((r) => r.generation)];
  return [
    ...fill(read('network-policy-controller.json'), common, 'network-policy-controller.json'),
    ...fill(read('namespaces.json'), common, 'namespaces.json'),
    ...fill(read('nodeclasses.json'), common, 'nodeclasses.json'),
    ...generations.flatMap((generation) => fill(read('nodepool-media.json'), { ...common, generation, pool: `bbb-${generation}`, mediaInstanceTypes: [config.bbb.instanceType], mediaNodeLimit: String(config.bbb.maxHosts + 1) }, 'nodepool-media.json')),
    ...fill(read('nodepool-frontend.json'), common, 'nodepool-frontend.json'),
    ...['rbac.json', 'admission.json', 'networkpolicies.json'].flatMap((f) => fill(read(f), common, f)),
  ];
}
