import * as fs from 'node:fs';
import * as path from 'node:path';
import { CfnDynamicReference, CfnDynamicReferenceService, CfnResource, CustomResource, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as eks from 'aws-cdk-lib/aws-eks';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import Ajv2020 from 'ajv/dist/2020';
import { Construct } from 'constructs';
import { checkovSkip, nagAcknowledge, NODE24_RUNTIME } from './checks';
import { Config, PROJECT_TAG } from './config';
import { DataStack, logKeyStatement } from './data-stack';
import { automationBuild } from './deploy-helpers';
import { k8sManifests, K8sRefs } from './k8s-manifests';
import { NetworkStack } from './network-stack';
import { REPO_ROOT } from './upstream-image';

/** The properties of the k8s-apply helper (automation src/k8s-apply.ts K8S_APPLY_PROPERTIES). */
const K8S_APPLY_PROPERTIES = { ClusterName: '', Region: '', Endpoint: '', CaData: '', Manifests: '', TargetGroups: '', OnDelete: '' } as const;

/** The add-ons of eks.lock.json, by their EKS add-on name; terraform/modules/config local.eks_addon_names is the same list. */
export const EKS_ADDONS = ['aws-efs-csi-driver', 'aws-secrets-store-csi-driver-provider', 'amazon-cloudwatch-observability'] as const;
export type EksAddon = (typeof EKS_ADDONS)[number];
export interface LockedAddon { readonly version: string; readonly kubernetesVersions: readonly string[] }

/** The control plane log types, all five (EKS User Guide, "Send control plane logs to CloudWatch Logs"). */
export const CONTROL_PLANE_LOGS = ['api', 'audit', 'authenticator', 'controllerManager', 'scheduler'];
/** The access policies of the access entries (EKS User Guide, "Review access policy permissions"). */
export const ACCESS_POLICY = {
  autoNode: 'arn:aws:eks::aws:cluster-access-policy/AmazonEKSAutoNodePolicy',
  clusterAdmin: 'arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy',
} as const;
/** The managed policies of the node role: Auto Mode's minimal node policy (eks-auth:AssumeRoleForPodIdentity only) and ECR pulls. */
export const EKS_NODE_POLICIES = ['AmazonEKSWorkerNodeMinimalPolicy', 'AmazonEC2ContainerRegistryPullOnly'];

export class EksLockError extends Error {}

/**
 * Reads eks.lock.json and checks it against eks.lock.schema.json and EKS_ADDONS; `kubernetesVersion`: every add-on must
 * be pinned for it. Throws one EksLockError with every problem, in the words of terraform/modules/config local.eks_lock_errors.
 */
export function loadEksLock(kubernetesVersion: string, root = REPO_ROOT): Record<EksAddon, LockedAddon> {
  const read = (file: string): unknown => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    } catch (e) {
      throw new EksLockError(`${file} cannot be read: ${(e as Error).message}`);
    }
  };
  const validate = new Ajv2020({ allErrors: true, strict: true }).compile(read('eks.lock.schema.json') as object);
  const lock = read('eks.lock.json') as { addons: Record<string, LockedAddon> };
  const errors = validate(lock) ? [] : (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`);
  if (errors.length === 0) {
    const names = Object.keys(lock.addons);
    const missing = EKS_ADDONS.filter((n) => !names.includes(n));
    const unknown = names.filter((n) => !(EKS_ADDONS as readonly string[]).includes(n));
    if (missing.length) errors.push(`missing add-ons: ${missing.join(', ')}`);
    if (unknown.length) errors.push(`add-ons not in EKS_ADDONS (cdk/lib/eks-cluster-stack.ts): ${unknown.join(', ')}`);
    for (const [name, addon] of Object.entries(lock.addons)) {
      if (!addon.kubernetesVersions.includes(kubernetesVersion)) {
        errors.push(`add-on ${name} ${addon.version} is not pinned for Kubernetes ${kubernetesVersion} (eks.kubernetesVersion); kubernetesVersions: ${addon.kubernetesVersions.join(', ')}`);
      }
    }
  }
  if (errors.length) throw new EksLockError(`eks.lock.json is invalid:\n  - ${errors.join('\n  - ')}`);
  return lock.addons as Record<EksAddon, LockedAddon>;
}

export interface EksClusterStackProps extends StackProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly data: DataStack;
}

/**
 * The Cluster layer of platform eks (eks-design.md 2.1, landing E02): one EKS cluster with Auto Mode, its three parts
 * on (compute, block storage, load balancing) and none of its built-in node pools, so that nothing runs before the node
 * pools of landing E04. The Kubernetes API has a private endpoint only, its control plane logs go to a log group made
 * here with the stage's retention and key, and the stage key encrypts the Kubernetes API data (encryptionConfig). No
 * person has access unless eks.adminRoleArn names one; the applier role (landings E03, E04) has access, the scaler gets
 * its own entry with its role (landing E07). Landing E04: the applier function applies the namespaces, NodeClasses,
 * NodePools, RBAC, admission policy and NetworkPolicies of assets/k8s/ (k8sApplier).
 * The add-ons of eks.lock.json are not installed here (landing E04, finding 1 of the E02 verifier): they come with the
 * landings that use them, with their Pod Identity where they need one (EFS CSI driver and Secrets Store provider with
 * the Frontend, E05; CloudWatch Observability with the alarms, E09). The lock is still read, so a configuration with a
 * Kubernetes version the pins do not cover is refused now.
 */
export class EksClusterStack extends Stack {
  readonly cluster: eks.CfnCluster;
  readonly clusterName: string;
  /** The role of the nodes of every NodeClass (landing E04): pulls images, nothing else. */
  readonly nodeRole: iam.Role;
  /**
   * The role the applier function (landings E03, E04) runs with: administrator of the cluster's Kubernetes API; in AWS
   * only its log stream, the stage key through CloudWatch Logs, and its network interfaces.
   */
  readonly applierRole: iam.Role;
  /** The custom resource that applies the manifests of assets/k8s/ (landing E04). */
  readonly applier: CustomResource;
  /** The applier function: the Frontend layer (landing E05) and the Media layer (landing E06) apply their objects with it. */
  readonly applierFunction: lambda.Function;
  /**
   * The cluster's CA data (Fn::GetAtt CertificateAuthorityData) for the other layers: an ssm dynamic reference to the
   * parameter /bbb/<stage>/eks/certificate-authority this stack writes, which CloudFormation resolves when it deploys the
   * reading stack (before it calls a custom resource). Never a stack export: an export's value has at most 1024
   * characters and the CA data has 1560 (stage pe1, finding F1). The parameter has no version in the reference, so a
   * reading stack takes the newest value at its next deploy; the CA does not change while the cluster exists, and a new
   * cluster changes the exported endpoint, which CloudFormation refuses while a layer imports it.
   */
  readonly caData: string;
  private readonly config: Config;
  private readonly logKey: kms.IKey;
  private readonly logWriters = new Set<iam.IPrincipal>();

  constructor(scope: Construct, id: string, props: EksClusterStackProps) {
    super(scope, id, props);
    const { config, network, data } = props;
    if (!config.eks || !data.eksClusterRole || !network.securityGroups.eksControlPlane) throw new Error('EksClusterStack needs platform eks');
    loadEksLock(config.eks.kubernetesVersion);
    this.clusterName = `bbb-${config.stage}`;
    this.config = config;
    this.logKey = kms.Key.fromKeyArn(this, 'Key', data.key.keyArn);

    // EKS writes the control plane logs here; made up front so that it has a retention and the stage key.
    const logGroup = new logs.LogGroup(this, 'ControlPlaneLogGroup', {
      logGroupName: `/aws/eks/${this.clusterName}/cluster`,
      retention: config.logRetentionDays as logs.RetentionDays,
      encryptionKey: data.key,
      removalPolicy: config.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });

    this.cluster = new eks.CfnCluster(this, 'Cluster', {
      name: this.clusterName,
      version: config.eks.kubernetesVersion,
      roleArn: data.eksClusterRole.roleArn,
      // The control plane's network interfaces in the isolated subnets; no public endpoint, no address list.
      resourcesVpcConfig: {
        subnetIds: network.vpc.isolatedSubnets.map((s) => s.subnetId),
        securityGroupIds: [network.securityGroups.eksControlPlane.securityGroupId],
        endpointPrivateAccess: true,
        endpointPublicAccess: false,
      },
      // Access entries only, and none for whoever deploys: the entries below are the whole list.
      accessConfig: { authenticationMode: 'API', bootstrapClusterCreatorAdminPermissions: false },
      // Auto Mode runs networking, DNS and kube-proxy itself; no self-managed copies of them.
      bootstrapSelfManagedAddons: false,
      computeConfig: { enabled: true, nodePools: [] },
      kubernetesNetworkConfig: { elasticLoadBalancing: { enabled: true } },
      storageConfig: { blockStorage: { enabled: true } },
      // The stage key encrypts all Kubernetes API data, not only secrets; resources has no effect since Kubernetes 1.28
      // but must be ["secrets"] when set, and checkov CKV_AWS_58 and the Terraform provider ask for it.
      encryptionConfig: [{ provider: { keyArn: data.key.keyArn }, resources: ['secrets'] }],
      logging: { clusterLogging: { enabledTypes: CONTROL_PLANE_LOGS.map((type) => ({ type })) } },
      // At the end of standard support EKS upgrades the cluster instead of charging extended support (0.60 instead of
      // 0.10 USD per hour, eks-design.md 9.4).
      upgradePolicy: { supportType: 'STANDARD' },
    });
    this.cluster.node.addDependency(logGroup);
    // Standard tier: up to 4096 characters. A String, not a SecureString: the CA certificate is public, not a secret.
    const caParameterName = `/bbb/${config.stage}/eks/certificate-authority`;
    new ssm.StringParameter(this, 'CaDataParameter', {
      parameterName: caParameterName,
      stringValue: this.cluster.attrCertificateAuthorityData,
      description: `${PROJECT_TAG} ${config.stage}: CA data of the EKS cluster (base64 of the PEM), read by the other layers`,
      tier: ssm.ParameterTier.STANDARD,
    });
    this.caData = new CfnDynamicReference(CfnDynamicReferenceService.SSM, caParameterName).toString();
    nagAcknowledge(this.cluster, 'CloudFormation-Validate::W9009', 'EncryptionConfig Resources is deprecated and has no effect: EKS encrypts all Kubernetes API data with the key (EKS User Guide, "Default envelope encryption for all Kubernetes API Data"); ["secrets"] is the one value EKS still accepts, and checkov CKV_AWS_58 asks for it.');

    this.nodeRole = new iam.Role(this, 'EksNodeRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: `${PROJECT_TAG} ${config.stage}: EKS Auto Mode nodes (Pod Identity and image pulls only)`,
      managedPolicies: EKS_NODE_POLICIES.map((p) => iam.ManagedPolicy.fromAwsManagedPolicyName(p)),
    });
    for (const p of EKS_NODE_POLICIES) nagAcknowledge(this.nodeRole, `AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/${p}]`, `The Auto Mode node role of the EKS User Guide ("Amazon EKS Auto Mode node IAM role"): ${EKS_NODE_POLICIES.join(' and ')}. The add-ons' images come from registries of AWS whose accounts are not listed, so the pulls are not narrowed to this stage's repositories.`);
    this.applierRole = new iam.Role(this, 'EksApplierRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': this.account } } }),
      description: `${PROJECT_TAG} ${config.stage}: applies the Kubernetes objects of the stage (cluster administrator, no AWS right)`,
    });

    const entry = (id: string, principalArn: string, type: string, policyArn: string) => {
      const e = new eks.CfnAccessEntry(this, id, {
        clusterName: this.clusterName,
        principalArn,
        type,
        accessPolicies: [{ policyArn, accessScope: { type: 'cluster' } }],
      });
      e.addResourceDependency(this.cluster);
      return e;
    };
    const nodeAccess = entry('NodeAccess', this.nodeRole.roleArn, 'EC2', ACCESS_POLICY.autoNode);
    const applierAccess = entry('ApplierAccess', this.applierRole.roleArn, 'STANDARD', ACCESS_POLICY.clusterAdmin);
    if (config.eks.adminRoleArn) entry('AdminAccess', config.eks.adminRoleArn, 'STANDARD', ACCESS_POLICY.clusterAdmin);
    [this.applier, this.applierFunction] = this.k8sApplier(config, network, data, [nodeAccess, applierAccess]);
  }

  /** As ClusterStack.logGroup (landing E05: the deploy helpers of the Frontend layer): /bbb/<stage>/<name>, stage key. */
  logGroup(scope: Construct, name: string): logs.LogGroup {
    return new logs.LogGroup(scope, `LogGroup-${name}`, {
      logGroupName: `/bbb/${this.config.stage}/${name}`,
      retention: this.config.logRetentionDays as logs.RetentionDays,
      encryptionKey: this.logKey,
      removalPolicy: this.config.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });
  }

  /** As ClusterStack.grantLogKey: the stage key for a writer of logGroup(), only through CloudWatch Logs. */
  grantLogKey(principal: iam.IPrincipal): void {
    if (this.logWriters.has(principal)) return;
    this.logWriters.add(principal);
    principal.addToPrincipalPolicy(logKeyStatement(this.logKey.keyArn, this.region));
  }

  /**
   * Landing E04: the applier function (automation src/k8s-apply.ts, handler index.k8sApply) and its one custom
   * resource, which applies the manifests of assets/k8s/ (k8s-manifests.ts) filled at synth time.
   * - In the isolated subnets with the group eksApplier: the Kubernetes API has a private endpoint only.
   * - Its role: its log stream, the stage key only through CloudWatch Logs, and the network interfaces Lambda attaches;
   *   no other AWS right. In the cluster it is administrator (ACCESS_POLICY.clusterAdmin): EKS has no narrower access
   *   policy that may create ClusterRoles, NodeClasses, NodePools and admission policies, so the content guard of the
   *   applier (contentProblems) narrows what it applies.
   * - No resource policy: no service and no other account may invoke it. CloudFormation invokes it as the service token
   *   of the custom resource, with the rights of whoever deploys the stack.
   * - After the access entries of its role (its first call is authorized) and of the node role (the NodeClasses name it).
   */
  private k8sApplier(config: Config, network: NetworkStack, data: DataStack, access: eks.CfnAccessEntry[]): [CustomResource, lambda.Function] {
    const group = network.securityGroups.eksApplier!;
    const logGroup = new logs.LogGroup(this, 'K8sApplyLogGroup', {
      logGroupName: `/bbb/${config.stage}/k8s-apply-helper`,
      retention: config.logRetentionDays as logs.RetentionDays,
      encryptionKey: data.key,
      removalPolicy: config.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });
    const role = this.applierRole;
    role.addToPolicy(new iam.PolicyStatement({ actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [logGroup.logGroupArn] }));
    role.addToPolicy(logKeyStatement(data.key.keyArn, this.region));
    role.addToPolicy(new iam.PolicyStatement({ actions: APPLIER_VPC_ACTIONS, resources: ['*'] }));
    checkovSkip(role.node.findChild('DefaultPolicy'), 'CKV_AWS_111', 'Exactly the network interface actions of the AWS managed policy AWSLambdaVPCAccessExecutionRole, with its resource "*": Lambda creates and deletes the applier function\'s interfaces with the function\'s role, in the subnets and the security group the function names.');
    nagAcknowledge(role, 'AwsSolutions-IAM5[Resource::*]', 'The ENI actions Lambda needs to attach the applier function to the VPC (the AWSLambdaVPCAccessExecutionRole set, written out): DescribeNetworkInterfaces has no resource-level permission, and the interfaces exist only after Lambda creates them.');
    const fn = new lambda.Function(this, 'K8sApplyFunction', {
      description: `${PROJECT_TAG} ${config.stage}: deploy helper k8s-apply`,
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      code: lambda.Code.fromAsset(automationBuild().zip),
      handler: 'index.k8sApply',
      role,
      logGroup,
      timeout: Duration.minutes(15),
      memorySize: 256,
      reservedConcurrentExecutions: 1,
      retryAttempts: 0,
      vpc: network.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [ec2.SecurityGroup.fromSecurityGroupId(this, 'EksApplierSecurityGroup', group.securityGroupId, { mutable: false, allowAllOutbound: false })],
    });
    const cfn = fn.node.defaultChild as lambda.CfnFunction;
    cfn.addOverride('DependsOn', [this.getLogicalId(role.node.findChild('DefaultPolicy').node.defaultChild as CfnResource)]);
    checkovSkip(cfn, 'CKV_AWS_116', 'CloudFormation invokes the helper and receives its answer or its failure; a dead-letter queue would hold events nobody waits for.');
    nagAcknowledge(fn, 'AwsSolutions-L1', NODE24_RUNTIME);
    checkovSkip(cfn, 'CKV_AWS_173', 'The function has no environment variables.');

    const refs: K8sRefs = {
      nodeRole: this.nodeRole.roleName,
      publicSubnets: network.vpc.publicSubnets.map((s) => s.subnetId),
      mediaGroup: network.securityGroups.bbbHost.securityGroupId,
      frontendGroup: network.securityGroups.tasks.securityGroupId,
      stageKeyArn: data.key.keyArn,
    };
    const properties: Record<keyof typeof K8S_APPLY_PROPERTIES, string> = {
      ClusterName: this.clusterName,
      Region: this.region,
      Endpoint: this.cluster.attrEndpoint,
      CaData: this.cluster.attrCertificateAuthorityData,
      Manifests: this.toJsonString(k8sManifests(config, refs)),
      // No TargetGroupBinding in the Cluster layer's list; its objects go with the cluster (landing E11).
      TargetGroups: '[]',
      OnDelete: 'keep',
    };
    const wanted = Object.keys(automationBuild().environment.k8sApply).sort().join(',');
    if (Object.keys(properties).sort().join(',') !== wanted) throw new Error(`k8s-apply: the properties differ from the helper's contract: ${wanted}`);
    const resource = new CustomResource(this, 'K8sApply', {
      serviceToken: fn.functionArn,
      resourceType: 'Custom::K8sApply',
      properties,
      serviceTimeout: Duration.minutes(16),
    });
    resource.node.addDependency(...access);
    return [resource, fn];
  }
}

/** The network interface actions of AWSLambdaVPCAccessExecutionRole (as scaler-stack.ts writes them out). */
export const APPLIER_VPC_ACTIONS = ['ec2:CreateNetworkInterface', 'ec2:DescribeNetworkInterfaces', 'ec2:DescribeSubnets', 'ec2:DeleteNetworkInterface', 'ec2:AssignPrivateIpAddresses', 'ec2:UnassignPrivateIpAddresses'];

