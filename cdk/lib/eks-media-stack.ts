import { CfnResource, CustomResource, Duration, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as eks from 'aws-cdk-lib/aws-eks';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';
import { HEALTH_CHECK_PATH, rulePriority, SlotSecret, slotNames } from './bbb-slot-generation';
import { checkovSkip, nagAcknowledge, NODE24_RUNTIME, UNTAGGED_IN_TEMPLATE } from './checks';
import { Config, PROJECT_TAG } from './config';
import { DataStack } from './data-stack';
import { automationBuild, checkContract, DefaultPresentation, DeployHelper } from './deploy-helpers';
import { EksClusterStack } from './eks-cluster-stack';
import { KUBE_GROUPS, KUBE_TIMEOUT, VPC_ACTIONS } from './eks-scaler-stack';
import { checkEnvironment } from './scaler-stack';
import { podPrincipal } from './frontend-eks';
import { FrontendStack } from './frontend-stack';
import { MEDIA_NAMESPACE, slotManifests } from './k8s-slots';
import { NetworkStack, PORTS } from './network-stack';
import { RegistryStack } from './registry-stack';
import { EksTurnService } from './turn-service';

/** The tag Auto Mode's load balancer controller needs on a target group it fills (TargetGroupBinding; EKS User Guide). */
export const EKS_CLUSTER_NAME_TAG = 'eks:eks-cluster-name';

export interface EksMediaStackProps extends StackProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly data: DataStack;
  readonly registry: RegistryStack;
  readonly cluster: EksClusterStack;
  /** The two HTTPS listeners the slots' host rules go on (BbbHostEntry), as on ECS. */
  readonly frontend: FrontendStack;
}

/** The applier call's limit: the helper runs at most 15 minutes, CloudFormation waits one more. */
export const SLOT_APPLY_TIMEOUT = Duration.minutes(16);

/**
 * The Media layer of platform eks (eks-design.md 2.1, 4.1, 6.2; landings E06, E06b): the stage's copy of the default
 * presentation (DefaultPresentation of deploy-helpers.ts, as on ECS), and per generation (bbb.generation and
 * bbb.retiring, in the order of their numbers, each under its construct id Generation-gN as on ECS):
 * - per slot two target groups (type ip, HTTPS 8443, health as on ECS, with the tag eks:eks-cluster-name) and the host
 *   rule gN-k.bbb.<domain> on each of the Frontend's HTTPS listeners, with the priorities and ids of the ECS slots;
 * - a role for Pod Identity, associated with the generation's service account bbb-<g>-slot in bbb-media, that reads
 *   exactly the secrets the ECS execution roles of its slots read (the seven of SlotSecret), kms:Decrypt of the stage
 *   key only through Secrets Manager and only for those secrets;
 * - one call of the Cluster layer's applier with the generation's slot objects (k8s-slots.ts), after the association
 *   and the stored default.pdf. One call per generation: a generation that does not change keeps the same properties,
 *   so CloudFormation never calls the applier again for it, and the replica the scaler set stays (generations.lock.json
 *   eksSha256 freezes what the call applies).
 * And TURN (landing E08) when turn.hosts is above 0: EksTurnService under the construct id Turn, as the ECS Media
 * stack creates TurnService. And the generation guard (landing E06c, EksGenerationGuard below) under the construct id
 * GenerationGuard, after every applier call. No office conversion or recording worker yet (landing E09).
 */
export class EksMediaStack extends Stack {
  readonly turn?: EksTurnService;
  /** The generation guard (landing E06c). */
  readonly guard: EksGenerationGuard;
  /** Per slot gN-k its two target groups. */
  readonly targetGroups: Record<string, { public: elbv2.ApplicationTargetGroup; internal: elbv2.ApplicationTargetGroup }> = {};
  /** Per generation the applier call with its slots. */
  readonly appliers: Record<string, CustomResource> = {};

  constructor(scope: Construct, id: string, props: EksMediaStackProps) {
    super(scope, id, { ...props, suppressTemplateIndentation: true });
    const { config, network, data, registry, cluster, frontend } = props;
    this.turn = config.turn.hosts > 0 ? new EksTurnService(this, 'Turn', { config, network, data, registry, cluster }) : undefined;
    // The stage key by ARN, as the ECS Media stack, so that no grant reaches the Data stack.
    const key = kms.Key.fromKeyArn(this, 'Key', data.key.keyArn);
    const defaultPresentation = new DefaultPresentation(this, 'DefaultPresentation', { config, cluster, key });
    const presentation = defaultPresentation.secret;
    const secretArns: Record<SlotSecret, string> = {
      bbb: data.secrets.bbbSharedSecret.secretArn,
      postgres: data.secrets.bbbPostgresPassword.secretArn,
      hasura: data.secrets.hasuraAdminSecret.secretArn,
      livekit: data.secrets.livekitApiSecret.secretArn,
      livekitKeys: data.livekitKeys.secretArn,
      turn: data.secrets.turnSharedSecret.secretArn,
      defaultPresentation: presentation.secretArn,
    };
    const entries = [{ generation: config.bbb.generation, recording: config.bbb.recording }, ...(config.bbb.retiring ?? [])]
      .sort((a, b) => Number(a.generation.slice(1)) - Number(b.generation.slice(1)));
    for (const entry of entries) {
      const scope = new Construct(this, `Generation-${entry.generation}`);
      Tags.of(scope).add('bbb:generation', entry.generation, { excludeResourceTypes: UNTAGGED_IN_TEMPLATE });
      const generationNumber = Number(entry.generation.slice(1));
      for (const [index, slot] of slotNames(config, entry.generation).entries()) {
        const slotScope = new Construct(scope, slot);
        Tags.of(slotScope).add('bbb:slot', slot, { excludeResourceTypes: UNTAGGED_IN_TEMPLATE });
        const group = (id: string) => {
          const tg = new elbv2.ApplicationTargetGroup(slotScope, id, {
            vpc: network.vpc,
            targetType: elbv2.TargetType.IP,
            protocol: elbv2.ApplicationProtocol.HTTPS,
            port: PORTS.bbbHost,
            deregistrationDelay: Duration.seconds(30),
            healthCheck: {
              path: HEALTH_CHECK_PATH, protocol: elbv2.Protocol.HTTPS, healthyHttpCodes: '200', interval: Duration.seconds(15), timeout: Duration.seconds(5),
              healthyThresholdCount: 2, unhealthyThresholdCount: 3,
            },
          });
          Tags.of(tg).add(EKS_CLUSTER_NAME_TAG, cluster.clusterName);
          return tg;
        };
        this.targetGroups[slot] = { public: group('TargetGroup'), internal: group('InternalTargetGroup') };
        // The host rules of the ECS slots (bbb-slot-generation.ts): same ids, priorities and host name.
        for (const [prefix, listener, tg] of [['', frontend.bbbHosts.listener, this.targetGroups[slot].public], ['Internal', frontend.bbbHosts.internalListener, this.targetGroups[slot].internal]] as const) {
          new elbv2.ApplicationListenerRule(slotScope, `${prefix}ListenerRule`, {
            listener,
            priority: rulePriority(generationNumber, index + 1),
            conditions: [elbv2.ListenerCondition.hostHeaders([`${slot}.${frontend.bbbHosts.domain}`])],
            targetGroups: [tg],
          });
        }
      }
      // The secrets of the generation's SecretProviderClass, read with the Pod Identity of its service account.
      const arns = Object.values(secretArns);
      const podRole = new iam.Role(scope, 'PodRole', {
        assumedBy: podPrincipal(this.account),
        description: `${config.stage}: BigBlueButton slot pods of ${entry.generation} (Pod Identity), read their secrets`,
      });
      podRole.addToPolicy(new iam.PolicyStatement({ actions: ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'], resources: arns }));
      podRole.addToPolicy(new iam.PolicyStatement({
        actions: ['kms:Decrypt'],
        resources: [key.keyArn],
        conditions: { StringEquals: { 'kms:ViaService': `secretsmanager.${this.region}.amazonaws.com`, 'kms:EncryptionContext:SecretARN': arns } },
      }));
      const association = new eks.CfnPodIdentityAssociation(scope, 'PodIdentity', {
        clusterName: cluster.clusterName, namespace: MEDIA_NAMESPACE, serviceAccount: `bbb-${entry.generation}-slot`, roleArn: podRole.roleArn,
      });
      const manifests = slotManifests(config, entry, {
        image: (key) => registry.image(key, registry.imageSet(entry.generation)),
        targetGroups: (slot) => ({ public: this.targetGroups[slot].public.targetGroupArn, internal: this.targetGroups[slot].internal.targetGroupArn }),
        secretArns,
        fileSystemId: data.fileSystem.fileSystemId,
        accessPoints: { spool: data.accessPoints.spool.accessPointId, handoff: data.accessPoints.handoff?.accessPointId },
        presentation: automationBuild().environment.defaultPresentation,
      });
      const properties = {
        ClusterName: cluster.clusterName,
        Region: this.region,
        Endpoint: cluster.cluster.attrEndpoint,
        CaData: cluster.caData,
        Manifests: this.toJsonString(manifests),
        // Landing E11: the generation's own target groups, the only ones its bindings may fill; and when the generation
        // leaves the configuration (after the guard let it go), the call's delete removes its objects from the cluster.
        TargetGroups: this.toJsonString(slotNames(config, entry.generation).flatMap((slot) => [this.targetGroups[slot].public.targetGroupArn, this.targetGroups[slot].internal.targetGroupArn])),
        OnDelete: 'delete',
      };
      checkContract('k8s-apply', properties, automationBuild().environment.k8sApply);
      this.appliers[entry.generation] = new CustomResource(scope, 'K8sApply', {
        serviceToken: cluster.applierFunction.functionArn,
        resourceType: 'Custom::K8sApply',
        properties,
        serviceTimeout: SLOT_APPLY_TIMEOUT,
      });
      // The pods read their secrets with the association (its role's policy first), and the default slide once stored.
      this.appliers[entry.generation].node.addDependency(association, podRole, defaultPresentation.resource);
    }
    this.guard = new EksGenerationGuard(this, 'GenerationGuard', {
      config, network, cluster, slots: entries.flatMap((e) => slotNames(config, e.generation)), appliers: Object.values(this.appliers),
    });
  }
}

export interface EksGenerationGuardProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly cluster: EksClusterStack;
  /** Every slot gN-k of every generation of the stack. */
  readonly slots: readonly string[];
  /** The applier calls of the generations, which create and delete the slot Deployments. */
  readonly appliers: readonly CustomResource[];
}

/**
 * The generation guard of platform eks (landing E06c; automation src/generation-guard.ts generationGuardEks): one custom
 * resource that lists every slot of every generation. A deploy that removes a slot whose Deployment slot-gN-k still has
 * a replica or a pod fails at this resource's update, and CloudFormation rolls the stack back before its cleanup deletes
 * the generation's applier call; deleting it fails too while a slot runs, unless the whole stack is being deleted.
 * Same construct id as the ECS guard (GenerationGuard of deploy-helpers.ts), so that its logical id stays when a
 * generation comes or goes.
 * - Helper: the deploy helper index.generationGuardEks outside the VPC; it may invoke the guard's own kube function and
 *   read this stack (DescribeStacks, only on a delete while a slot runs), nothing else.
 * - Kube: function index.kube with KUBE_CALLS=guard (read only) in the isolated subnets with the applier's group, as the
 *   scaler's kube function (eks-scaler-stack.ts); its role has its log stream and network interfaces only. Its access
 *   entry gives it the Kubernetes group bbb-generation-guard and no access policy: the Role and ClusterRoleBinding of
 *   assets/k8s/rbac.json let it read the Deployments and pods of bbb-media and the nodes.
 * The guard waits for every applier call: it is deleted before them and changed after them.
 */
export class EksGenerationGuard extends Construct {
  readonly resource: CustomResource;
  readonly kube: lambda.Function;

  constructor(scope: Construct, id: string, props: EksGenerationGuardProps) {
    super(scope, id);
    const { config, network, cluster, slots, appliers } = props;
    const stack = Stack.of(this);
    const eksApplier = network.securityGroups.eksApplier;
    if (!eksApplier) throw new Error('EksGenerationGuard needs platform eks (the applier security group)');
    const environments = automationBuild().environment as unknown as Record<string, Record<string, string>>;

    const kubeRole = new iam.Role(this, 'KubeRole', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'), description: `${PROJECT_TAG} ${config.stage}: generation guard's kube function` });
    const logGroup = cluster.logGroup(this, 'generation-guard-kube');
    kubeRole.addToPolicy(new iam.PolicyStatement({ actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [logGroup.logGroupArn] }));
    cluster.grantLogKey(kubeRole);
    kubeRole.addToPolicy(new iam.PolicyStatement({ actions: VPC_ACTIONS, resources: ['*'] }));
    const kubePolicy = kubeRole.node.findChild('DefaultPolicy');
    checkovSkip(kubePolicy, 'CKV_AWS_111', 'Exactly the network interface actions of the AWS managed policy AWSLambdaVPCAccessExecutionRole, with its resource "*": Lambda creates and deletes the guard\'s kube function\'s interfaces with the function\'s role, in the subnets and the security group the function names.');
    nagAcknowledge(kubeRole, 'AwsSolutions-IAM5[Resource::*]', 'The ENI actions Lambda needs to attach the guard\'s kube function to the VPC (the AWSLambdaVPCAccessExecutionRole set, written out): DescribeNetworkInterfaces has no resource-level permission, and the interfaces exist only after Lambda creates them.');
    const environment = { CLUSTER_NAME: cluster.clusterName, CLUSTER_ENDPOINT: cluster.cluster.attrEndpoint, CLUSTER_CA: cluster.caData, KUBE_CALLS: 'guard' };
    checkEnvironment('kube', environment, environments.kube);
    this.kube = new lambda.Function(this, 'Kube', {
      description: `${PROJECT_TAG} ${config.stage}: generation guard kube (platform eks)`,
      runtime: lambda.Runtime.NODEJS_24_X, architecture: lambda.Architecture.ARM_64, code: lambda.Code.fromAsset(automationBuild().zip), handler: 'index.kube',
      role: kubeRole, logGroup, memorySize: 256, timeout: KUBE_TIMEOUT, reservedConcurrentExecutions: 1,
      vpc: network.vpc, vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [ec2.SecurityGroup.fromSecurityGroupId(this, 'KubeSecurityGroup', eksApplier.securityGroupId, { mutable: false, allowAllOutbound: false })],
      environment,
    });
    checkovSkip(this.kube, 'CKV_AWS_173', 'The environment holds the cluster name, its endpoint and its public CA certificate, no secret.');
    checkovSkip(this.kube, 'CKV_AWS_116', 'Called synchronously by the generation guard, which gets the answer or the error; a dead-letter queue would hold nothing.');
    nagAcknowledge(this.kube, 'AwsSolutions-L1', NODE24_RUNTIME);
    // Its Kubernetes identity: the group bbb-generation-guard and no access policy (the RBAC of assets/k8s/rbac.json decides).
    const access = new eks.CfnAccessEntry(this, 'KubeAccess', { clusterName: cluster.clusterName, principalArn: kubeRole.roleArn, type: 'STANDARD', kubernetesGroups: [KUBE_GROUPS.guard] });
    // Its first call is authorized: the function waits for its role policy and its access entry.
    (this.kube.node.defaultChild as lambda.CfnFunction).addOverride('DependsOn', [stack.getLogicalId(kubePolicy.node.defaultChild as CfnResource), stack.getLogicalId(access)]);

    const helper = new DeployHelper(this, 'Helper', { config, cluster, name: 'generation-guard', handler: 'generationGuardEks' });
    helper.role.addToPolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [this.kube.functionArn] }));
    // Only on a delete while a slot runs: DELETE_IN_PROGRESS tells a teardown of the whole stack from a removal.
    helper.role.addToPolicy(new iam.PolicyStatement({ actions: ['cloudformation:DescribeStacks'], resources: [stack.stackId] }));
    const properties = { Project: PROJECT_TAG, Stage: config.stage, Slots: [...slots], KubeFunction: this.kube.functionName };
    checkContract('generation-guard of platform eks', properties, environments.generationGuardEks);
    this.resource = helper.resource('Guard', 'Custom::GenerationGuard', properties);
    // Deleted before the applier calls that delete the slot Deployments; changed after them.
    this.resource.node.addDependency(...appliers);
  }
}
