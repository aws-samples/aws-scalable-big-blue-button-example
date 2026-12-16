import { App, Stack, Tags, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { UNTAGGED_IN_TEMPLATE } from './checks';
import { ClusterStack } from './cluster-stack';
import { Config, ConfigError, notBuiltYet, platformOf, PROJECT_TAG } from './config';
import { DataStack } from './data-stack';
import { FrontendStack } from './frontend-stack';
import { MediaStack } from './media-stack';
import { NetworkStack } from './network-stack';
import { RegistryStack } from './registry-stack';
import { ScalerStack } from './scaler-stack';
import { ImageLock } from './upstream-image';

/** The stacks in deploy order and what each will hold. */
export const LAYERS = {
  Network: 'VPC, subnets, security groups, S3 gateway endpoint',
  Data: 'KMS, Aurora PostgreSQL, Valkey, EFS, Greenlight bucket, secrets',
  Registry: 'Amazon ECR repositories and pull-through cache rules for the upstream images',
  Cluster: 'ECS cluster, Fargate capacity providers, Cloud Map namespace',
  Frontend: 'Public and internal ALB, ACM, Route 53 records and private zones, Scalelite, Greenlight, SES',
  Media: 'BigBlueButton slot generations (hosts, their tasks, target groups and ALB rules) and TURN behind its NLB',
  Scaler: 'The scaler and its probe (Lambda), their schedule and lifecycle rule, notification topic, alarms and the stage\'s dashboard',
} as const;
export type Layer = keyof typeof LAYERS;

/**
 * Which stacks a stack takes values from; the deploy order follows it. Frontend runs its Fargate services on the
 * Cluster stack's cluster and namespace; Media puts each slot behind both Frontend HTTPS listeners (TLS at the ALBs).
 */
export const DEPENDS_ON: Record<Layer, readonly Layer[]> = {
  Network: [],
  Data: ['Network'],
  Registry: ['Network'],
  Cluster: ['Network', 'Data'],
  Frontend: ['Network', 'Data', 'Registry', 'Cluster'],
  Media: ['Network', 'Data', 'Registry', 'Cluster', 'Frontend'],
  Scaler: ['Network', 'Data', 'Cluster', 'Frontend', 'Media'],
};

export function stackName(config: Config, layer: Layer): string {
  return `Bbb-${config.stage}-${layer}`;
}

/**
 * Adds the seven stacks of one stage to `app`, tags everything, and runs cdk-nag's AwsSolutionsChecks as a validation
 * plugin: synth stops on any unacknowledged finding. `imageLock`: images.lock.json with the image set of each generation,
 * read from the repository unless a test gives its own (another generation, a second set).
 */
export function buildApp(app: App, config: Config, options: { imageLock?: ImageLock } = {}): Record<Layer, Stack> {
  if (platformOf(config) === 'eks') return buildEksPreview(app, config, options) as Record<Layer, Stack>; // refused without the preview switch
  const env = { account: config.account, region: config.region };
  const tags = { project: PROJECT_TAG, stage: config.stage, owner: config.tags.owner };
  const common = (layer: Layer) => ({ env, tags, description: `${PROJECT_TAG} ${config.stage}: ${LAYERS[layer]}` });
  // Stack tags: CloudFormation copies them to every resource it creates (flag explicitStackTags).
  const network = new NetworkStack(app, stackName(config, 'Network'), { ...common('Network'), config });
  const data = new DataStack(app, stackName(config, 'Data'), { ...common('Data'), config, network });
  const registry = new RegistryStack(app, stackName(config, 'Registry'), { ...common('Registry'), config, lock: options.imageLock });
  const cluster = new ClusterStack(app, stackName(config, 'Cluster'), { ...common('Cluster'), config, network, data });
  const frontend = new FrontendStack(app, stackName(config, 'Frontend'), { ...common('Frontend'), config, network, data, registry, cluster });
  const media = new MediaStack(app, stackName(config, 'Media'), { ...common('Media'), config, network, data, registry, cluster, frontend });
  const scaler = new ScalerStack(app, stackName(config, 'Scaler'), { ...common('Scaler'), config, network, data, cluster, frontend, media });
  const stacks: Record<Layer, Stack> = { Network: network, Data: data, Registry: registry, Cluster: cluster, Frontend: frontend, Media: media, Scaler: scaler };
  // Explicit as well where the layers pass values to each other, which creates the same dependency.
  for (const layer of Object.keys(LAYERS) as Layer[]) {
    for (const dependency of DEPENDS_ON[layer]) stacks[layer].addStackDependency(stacks[dependency]);
  }
  // The same tags in the templates, so that what a resource launches itself
  // (an Auto Scaling group's instances, with PropagateAtLaunch) carries them too.
  // Not on the types of UNTAGGED_IN_TEMPLATE (cdk/lib/checks.ts).
  for (const [key, value] of Object.entries(tags)) Tags.of(app).add(key, value, { excludeResourceTypes: UNTAGGED_IN_TEMPLATE });
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  return stacks;
}

// Imported here and not at the top, so that the lines of buildApp() stay where they were: cdk.out of platform ecs
// records them in its stack traces and stays byte for byte as before landing E02 (landings/E02.md).
import { EksClusterStack } from './eks-cluster-stack';
import { EksMediaStack } from './eks-media-stack';
import { EksScalerStack } from './eks-scaler-stack';

/** The CDK context eksPreview (`-c eksPreview=true`): the preview of platform eks (notBuiltYet). */
export function eksPreview(app: App): boolean {
  const value = app.node.tryGetContext('eksPreview');
  return value === true || value === 'true';
}

/** What the Media stack holds with platform eks (landings E06, E06b). */
export const EKS_MEDIA_LAYER = 'BigBlueButton slot generations on EKS Auto Mode (their target groups, ALB rules, Pod Identity and Kubernetes objects) and the default presentation';

/** What the Cluster stack holds with platform eks. */
export const EKS_CLUSTER_LAYER = 'EKS cluster with Auto Mode (private API endpoint), its node role, access entries and the Kubernetes objects of assets/k8s (no add-on)';
/** What the Frontend stack holds with platform eks (landing E05). */
export const EKS_FRONTEND_LAYER = 'Public and internal ALB, ACM, Route 53 records and private zones, SES; Scalelite and Greenlight as Kubernetes workloads on EKS Auto Mode with their bindings, the EFS CSI, Secrets Store and CloudWatch Observability add-ons, the container log groups and Pod Identity';

/**
 * Platform eks (buildApp() hands it here): without the preview switch the refusal of notBuiltYet(), no stack at all.
 * With it (landing E02), the Network, Data and Cluster stacks, since landing E05 Registry and Frontend, and since
 * landings E06 and E06b Media (the slots behind the Frontend listeners), since landing E07 Scaler (the scaler and its
 * kube function; since landing E09 with the other alarms and the dashboard), tagged and checked by cdk-nag as buildApp() does.
 */
/** What the Scaler stack holds with platform eks (landings E07 and E09). */
export const EKS_SCALER_LAYER = 'The scaler, its probe and its kube function (Lambda), their schedule, notification topic, alarms and the stage\'s dashboard';

export function buildEksPreview(app: App, config: Config, options: { imageLock?: ImageLock } = {}): Record<Layer, Stack> {
  const refusal = notBuiltYet(config, eksPreview(app));
  if (refusal) throw new ConfigError(refusal);
  const env = { account: config.account, region: config.region };
  const tags = { project: PROJECT_TAG, stage: config.stage, owner: config.tags.owner };
  const description = (what: string) => `${PROJECT_TAG} ${config.stage}: ${what}`;
  const network = new NetworkStack(app, stackName(config, 'Network'), { env, tags, description: description(LAYERS.Network), config });
  const data = new DataStack(app, stackName(config, 'Data'), { env, tags, description: description(LAYERS.Data), config, network });
  const registry = new RegistryStack(app, stackName(config, 'Registry'), { env, tags, description: description(LAYERS.Registry), config, lock: options.imageLock });
  const cluster = new EksClusterStack(app, stackName(config, 'Cluster'), { env, tags, description: description(EKS_CLUSTER_LAYER), config, network, data });
  const frontend = new FrontendStack(app, stackName(config, 'Frontend'), { env, tags, description: description(EKS_FRONTEND_LAYER), config, network, data, registry, cluster });
  const media = new EksMediaStack(app, stackName(config, 'Media'), { env, tags, description: description(EKS_MEDIA_LAYER), config, network, data, registry, cluster, frontend });
  const scaler = new EksScalerStack(app, stackName(config, 'Scaler'), { env, tags, description: description(EKS_SCALER_LAYER), config, network, data, cluster, frontend, media });
  const stacks = { Network: network, Data: data, Registry: registry, Cluster: cluster, Frontend: frontend, Media: media, Scaler: scaler };
  for (const layer of ['Data', 'Registry', 'Cluster', 'Frontend', 'Media', 'Scaler'] as const) {
    for (const dependency of DEPENDS_ON[layer]) stacks[layer].addStackDependency(stacks[dependency as keyof typeof stacks]);
  }
  for (const [key, value] of Object.entries(tags)) Tags.of(app).add(key, value, { excludeResourceTypes: UNTAGGED_IN_TEMPLATE });
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  return stacks;
}
