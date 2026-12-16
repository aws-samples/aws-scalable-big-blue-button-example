import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { REPO_ROOT } from './upstream-image';

/**
 * generations.lock.json: the hash of what each BigBlueButton generation runs. A change to a
 * task definition or a daemon service restarts its tasks and ends every meeting on the host, so a generation that has
 * ever been deployed never changes; a new BigBlueButton version or host configuration is a new generation.
 * The hash covers the synthesized task definitions and ECS services tagged with the generation, and the user data of its
 * launch templates (the cloud-config and host files of assets/bbb-host/; a new host configuration is a new
 * generation), synthesized with config/example.json and its variants (cdk/test/generation-freeze.test.ts).
 * shortcut: every generation shares assets/bbb-host/, so the first change of a host file for a new generation turns the
 * freeze test red for the deployed one; host files per generation come with that first change, not before.
 * The images are covered by the Image of each container: a generation runs the host image set generations.lock.json
 * names for it, so a change of another set leaves its hash alone, and pointing it at another set changes it.
 * The rest of a launch template (instance type, AMI), target groups and the security group may change: running
 * instances keep what they started with, and no new host of a generation other than bbb.generation starts.
 */

export interface LockedGeneration {
  /** The host image set of images.lock.json it runs (checked by loadImageLock()). */
  readonly images: string;
  readonly sha256: string;
  /** Platform eks (landing E06): the hash of the generation's slot objects (eksGenerationHash()). */
  readonly eksSha256?: string;
  /** False until the first deploy into an account; after that the hash never changes. */
  readonly deployed: boolean;
  readonly lockedAt: string;
  readonly note?: string;
}

export const GENERATIONS_LOCK = path.join(REPO_ROOT, 'generations.lock.json');

export function loadGenerationsLock(file = GENERATIONS_LOCK): Record<string, LockedGeneration> {
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { generations: Record<string, LockedGeneration> }).generations;
}

/** JSON with the keys of every object sorted, so that the hash does not depend on the order CDK writes them in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const FROZEN_TYPES = ['AWS::ECS::TaskDefinition', 'AWS::ECS::Service'];
const LAUNCH_TEMPLATE = 'AWS::EC2::LaunchTemplate';

type Tag = { Key: string; Value: string };
type Resource = { Type: string; Properties?: { Tags?: Tag[]; LaunchTemplateData?: { UserData?: unknown; TagSpecifications?: { Tags?: Tag[] }[] } } };
const ofGeneration = (tags: Tag[] | undefined, generation: string) => (tags ?? []).some((t) => t.Key === 'bbb:generation' && t.Value === generation);

/**
 * The resources of a generation in a synthesized template: the frozen types that carry its bbb:generation tag, and its
 * launch templates (the generation tag on the instances they launch) reduced to their user data.
 */
export function generationResources(template: { Resources: Record<string, Resource> }, generation: string): [string, Resource][] {
  return Object.entries(template.Resources)
    .flatMap(([id, r]): [string, Resource][] => {
      if (FROZEN_TYPES.includes(r.Type)) return ofGeneration(r.Properties?.Tags, generation) ? [[id, r]] : [];
      if (r.Type !== LAUNCH_TEMPLATE) return [];
      const data = r.Properties?.LaunchTemplateData;
      return (data?.TagSpecifications ?? []).some((s) => ofGeneration(s.Tags, generation))
        ? [[id, { Type: r.Type, Properties: { LaunchTemplateData: { UserData: data?.UserData } } }]] : [];
    })
    .sort(([a], [b]) => a.localeCompare(b));
}

/** SHA-256 over the logical id, type and properties of each resource of the generation. */
export function generationHash(template: Parameters<typeof generationResources>[0], generation: string): string {
  const resources = generationResources(template, generation);
  if (resources.length === 0) throw new Error(`the template has no task definition or service of generation ${generation}`);
  return createHash('sha256').update(canonical(resources.map(([id, r]) => [id, r.Type, r.Properties]))).digest('hex');
}

/**
 * Platform eks (landing E06): what a generation runs is the one applier call of the EKS Media stack under its construct
 * Generation-gN (eks-media-stack.ts), reduced to its Manifests: the slot objects of k8s-slots.ts. The cluster's
 * endpoint and the target groups themselves may change, as the rest of a launch template may on ECS.
 * generations.lock.json keeps this hash as eksSha256 beside the ECS sha256.
 */
export function eksGenerationResources(template: { Resources: Record<string, { Type: string; Properties?: Record<string, unknown> }> }, generation: string): [string, Resource][] {
  return Object.entries(template.Resources)
    .filter(([id, r]) => r.Type === 'Custom::K8sApply' && id.startsWith(`Generation${generation}K8sApply`))
    .map(([id, r]): [string, Resource] => [id, { Type: r.Type, Properties: { Manifests: r.Properties?.Manifests } as Resource['Properties'] }]);
}

export function eksGenerationHash(template: Parameters<typeof eksGenerationResources>[0], generation: string): string {
  const resources = eksGenerationResources(template, generation);
  if (resources.length === 0) throw new Error(`the template has no applier call of generation ${generation}`);
  return createHash('sha256').update(canonical(resources.map(([id, r]) => [id, r.Type, r.Properties]))).digest('hex');
}
