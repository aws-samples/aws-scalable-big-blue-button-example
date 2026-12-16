import * as fs from 'node:fs';
import * as path from 'node:path';
import { Annotations, CustomResource, Duration, Stack, Tags } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as eks from 'aws-cdk-lib/aws-eks';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { fillCloudConfig, userData, withHostMetrics } from './bbb-host';
import { ECS_AMI, PUBLIC_IPV4_FROM_METADATA } from './bbb-slot-generation';
import { checkovSkip, nagAcknowledge, UNTAGGED_IN_TEMPLATE } from './checks';
import { ClusterStack, LOG_MODE } from './cluster-stack';
import { Config, hostMetricsOn, PROJECT_TAG } from './config';
import { DataStack } from './data-stack';
import { automationBuild, checkContract } from './deploy-helpers';
import { EksClusterStack } from './eks-cluster-stack';
import { TLS_POLICY } from './frontend-stack';
import { fill, K8S_DIR } from './k8s-manifests';
import { NetworkStack, PORTS } from './network-stack';
import { RegistryStack } from './registry-stack';
import { REPO_ROOT } from './upstream-image';

/**
 * The TURN hosts' cloud-config (shared with the Terraform version): the ECS agent's file, and at every boot the host's
 * own source ports 32768-49151, below every relay port (turn.relayPorts.from is 49152 or above).
 */
export const TURN_CLOUD_CONFIG = path.join(REPO_ROOT, 'assets', 'turn', 'cloud-config.yaml');
/** The instance attribute the TURN daemon service places on (ECS_INSTANCE_ATTRIBUTES in the cloud-config). */
export const TURN_ATTRIBUTE = { name: 'bbb-role', value: 'turn' } as const;
/** Root volume of a TURN host: the ECS AMI's own size; coturn keeps nothing on disk. */
export const TURN_ROOT_VOLUME_GIB = 30;
/**
 * How long a TURN host that leaves (scale-in, instance refresh, health replacement) keeps its relayed calls: the NLB
 * sends it no new flow and the Auto Scaling group terminates it only after this delay (AWS's default). A TURN
 * allocation cannot move to another host: a call still on the host after the delay loses its relay, and the browser
 * reconnects through another host. Not measured how long that takes (landings/RC2B.md, B3).
 */
export const TURN_DRAIN_SECONDS = 300;
/**
 * Seconds from boot until the Auto Scaling group counts a TURN host's ELB health check (boot, ECS agent, coturn pull
 * and start, two healthy checks of 10 s), and the instance refresh's wait after a new host is in service before it
 * removes an old one. Estimates, not measured (landings/RC2B.md, B2 and B4).
 */
export const TURN_HEALTH_GRACE_SECONDS = 300;
export const TURN_REFRESH_WARMUP_SECONDS = 180;

/**
 * minimumHealthyPercent of the coturn daemon service: ECS keeps ceil(hosts * percent / 100) coturn tasks running
 * during a deployment (DeploymentConfiguration, rounded up), so this percent keeps hosts - 1 and restarts coturn on one
 * host at a time. With one host it is 0: a new coturn revision restarts the only coturn, and every relayed call reconnects.
 */
export const turnMinHealthyPercent = (hosts: number): number => (hosts >= 2 ? Math.floor((100 * (hosts - 1)) / hosts) : 0);

/** The name browsers use for TURN: <turn.label>.<domain>, an alias of the NLB with its own ACM certificate. */
export const turnName = (config: Config): string => `${config.turn.label}.${config.domain}`;

/** "a.b.c.d/n" -> "first-last", the range form of coturn's --denied-peer-ip. */
export function cidrRange(cidr: string): string {
  const [address, bits] = cidr.split('/');
  const first = address.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0);
  const last = first + 2 ** (32 - Number(bits)) - 1;
  const dotted = (n: number) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');
  return `${dotted(first)}-${dotted(last)}`;
}

/**
 * Peers coturn never relays to (RFC 6890 special-purpose ranges): private networks, which hold the VPC and the images'
 * 10.7.7.0/24, loopback, link-local with the instance metadata service 169.254.169.254, shared, documentation,
 * multicast and reserved ranges, and in IPv6 loopback, IPv4-mapped, NAT64, unique-local and link-local. The VPC CIDR
 * comes on top, for a vpcCidr outside the private ranges. Relaying stays open only to public peers such as the
 * BigBlueButton hosts' public IPv4.
 */
export function deniedPeers(config: Config): string[] {
  const ipv4 = [
    '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
    '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4',
    '240.0.0.0/4', config.vpcCidr,
  ];
  const ipv6 = [
    // A single address: coturn 4.18 matches the range "::-::1" against every IPv4 peer.
    '::1',
    '::ffff:0.0.0.0-::ffff:255.255.255.255',
    '64:ff9b::-64:ff9b::ffff:ffff',
    'fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
    'fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
  ];
  return [...new Set(ipv4.map(cidrRange)), ...ipv6];
}

/**
 * The entry point of the coturn container: bash takes the host's public IPv4 from the instance's
 * own metadata (IMDSv2; host network mode, so the hop limit 1 of the launch template is enough), refuses to start without
 * one, and hands over to the image's own entry point with --external-ip in front of coturnArguments(). The image's
 * default, $(detect-external-ip), asks OpenDNS or Google and lets coturn start without the address when that fails
 * (measured with 4.19.1): browsers then get a private relay address and no media. busybox nc sends the
 * token PUT (busybox wget only GETs and POSTs); nothing here is secret. The Terraform version writes the same lines.
 */
export const COTURN_START = [
  ...PUBLIC_IPV4_FROM_METADATA,
  'if [[ ! $ip =~ ^[0-9]{1,3}(\\.[0-9]{1,3}){3}$ ]]; then echo "coturn: no public IPv4 from the instance metadata (IMDSv2), not starting" >&2; exit 1; fi',
  'exec docker-entrypoint.sh "--external-ip=$ip" "$@"',
].join('\n');
/** The container's entry point: COTURN_START, $0 coturn, then the command (coturnArguments) as "$@". */
export const COTURN_ENTRY_POINT = ['/bin/bash', '-c', COTURN_START, 'coturn'];

/**
 * coturn's arguments, a list without a shell, after the --external-ip of COTURN_START. The image's entry point evaluates
 * each argument once on its own (docker-entrypoint.sh of coturn/coturn 4.19.1): that is how the secret
 * comes from the ECS secret TURN_SECRET without its value in the task definition. No other argument holds a $, a
 * quote, a space or a shell character (cdk/test/turn.test.ts). The TURN REST API credentials bbb-web hands out are
 * checked against the same secret.
 */
export function coturnArguments(config: Config): string[] {
  return [
    '--log-file=stdout',
    `--listening-port=${PORTS.turn}`,
    `--min-port=${config.turn.relayPorts.from}`,
    `--max-port=${config.turn.relayPorts.to}`,
    '--use-auth-secret',
    '--static-auth-secret=$TURN_SECRET',
    `--realm=${turnName(config)}`,
    '--fingerprint',
    // TLS ends at the NLB; coturn has no certificate and opens no TLS listener. DTLS, the CLI and the web admin are off
    // by default in 4.18 and 4.19.1 (its --no-dtls is unknown and --no-cli deprecated: both measured).
    '--no-tls',
    // Browsers relay over UDP only (RFC 6062 TCP relay is not used by WebRTC).
    '--no-tcp-relay',
    '--no-multicast-peers',
    ...deniedPeers(config).map((r) => `--denied-peer-ip=${r}`),
  ];
}

export interface TurnServiceProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly data: DataStack;
  readonly registry: RegistryStack;
  readonly cluster: ClusterStack;
}

/**
 * TURN for participants whose network blocks UDP or direct media: an
 * internet-facing Network Load Balancer at <turn.label>.<domain> with TURN over TLS on 443 (ACM certificate, TLS 1.2 or
 * 1.3) and TURN over UDP on 3478, both to coturn on 3478; turn.hosts EC2 hosts in the one ECS cluster, each with a public
 * IPv4 for the relay ports, and one coturn daemon task per host in host network mode. A changed launch template replaces
 * the hosts one at a time, each new host healthy before an old one drains; a new coturn revision restarts one host at a time.
 * The TLS choice sits in turnLoadBalancer() alone; the fallback (a Let's Encrypt certificate only for
 * TURN, if a proof run disproves TLS at the NLB) would replace its certificate and the TLS listener, not the hosts.
 */
export class TurnService extends Construct {
  readonly loadBalancer: elbv2.NetworkLoadBalancer;
  /** Both target groups (TLS listener: tcp, UDP listener: udp): the alarm and dashboard of the Scaler stack. */
  readonly targetGroups: Record<'tcp' | 'udp', elbv2.NetworkTargetGroup>;
  readonly group: autoscaling.CfnAutoScalingGroup;
  readonly service: ecs.Ec2Service;
  readonly name: string;

  constructor(scope: Construct, id: string, props: TurnServiceProps) {
    super(scope, id);
    const { config, network, data, registry, cluster } = props;
    const groups = network.securityGroups.turn;
    if (!groups) throw new Error('TurnService needs the TURN security groups of the Network stack (turn.hosts above 0)');
    this.name = turnName(config);
    Tags.of(this).add('bbb:role', TURN_ATTRIBUTE.value, { excludeResourceTypes: UNTAGGED_IN_TEMPLATE });
    const publicSubnets: ec2.SubnetSelection = { subnetType: ec2.SubnetType.PUBLIC };
    // Imported unchanged: every rule of both groups stays in the Network stack.
    const hostGroup = ec2.SecurityGroup.fromSecurityGroupId(this, 'HostSecurityGroup', groups.host.securityGroupId, { mutable: false, allowAllOutbound: false });

    // The hosts: ECS AMI, IMDSv2 only, encrypted gp3 root, a public IPv4 for the relay ports, our cloud-config.
    const role = cluster.instanceRole(this, 'TURN hosts');
    const profile = new iam.CfnInstanceProfile(this, 'InstanceProfile', { roles: [role.roleName] });
    const template = new ec2.CfnLaunchTemplate(this, 'LaunchTemplate', {
      launchTemplateData: {
        imageId: ECS_AMI,
        instanceType: config.turn.instanceType,
        iamInstanceProfile: { arn: profile.attrArn },
        metadataOptions: { httpEndpoint: 'enabled', httpTokens: 'required', httpPutResponseHopLimit: 1 },
        blockDeviceMappings: [{ deviceName: '/dev/xvda', ebs: { volumeSize: TURN_ROOT_VOLUME_GIB, volumeType: 'gp3', encrypted: true, deleteOnTermination: true } }],
        networkInterfaces: [{ deviceIndex: 0, associatePublicIpAddress: true, groups: [hostGroup.securityGroupId], deleteOnTermination: true }],
        userData: userData(withHostMetrics(fillCloudConfig(TURN_CLOUD_CONFIG, { cluster: cluster.hosts.clusterName }), hostMetricsOn(config))),
        tagSpecifications: ['instance', 'volume'].map((resourceType) => ({
          resourceType,
          tags: [
            { key: 'project', value: PROJECT_TAG },
            { key: 'stage', value: config.stage },
            { key: 'owner', value: config.tags.owner },
            { key: 'bbb:role', value: TURN_ATTRIBUTE.value },
          ],
        })),
      },
    });
    checkovSkip(template, 'CKV_AWS_88', 'coturn relays media on its own public IPv4 (the relay ports); the security group admits TURN only from the NLB and the relay ports only from allowedIngressCidrs.');

    const { loadBalancer, targetGroups: { tcp: tcpTargets, udp: udpTargets } } = turnLoadBalancer(this, config, network, elbv2.TargetType.INSTANCE);

    // turn.hosts hosts in both zones, and room for one more: an instance refresh launches the new host before it
    // removes an old one. The desired capacity is turn.hosts too (landing RC3, finding D12): without it CloudFormation
    // takes the minimum only when it creates the group, and a lower turn.hosts on an update left the old desired
    // capacity, so no host went. Nothing else sets it (no scaling policy, the scaler leaves this group alone), so a
    // deploy changes it only when turn.hosts changes; it never drops below the minimum, which is the same number. A
    // lower value removes hosts the way the ASG scales in: each is deregistered from the NLB and drains for
    // TURN_DRAIN_SECONDS before it terminates. ELB health: a host whose coturn stops answering on 3478 is replaced, after
    // TURN_HEALTH_GRACE_SECONDS from boot.
    const group = new autoscaling.CfnAutoScalingGroup(this, 'AutoScalingGroup', {
      minSize: String(config.turn.hosts),
      maxSize: String(config.turn.hosts + 1),
      desiredCapacity: String(config.turn.hosts),
      launchTemplate: { launchTemplateId: template.ref, version: template.attrLatestVersionNumber },
      vpcZoneIdentifier: network.vpc.selectSubnets(publicSubnets).subnetIds,
      healthCheckType: 'ELB',
      healthCheckGracePeriod: TURN_HEALTH_GRACE_SECONDS,
      targetGroupArns: [tcpTargets.targetGroupArn, udpTargets.targetGroupArn],
      // The alarm media-turn-targets compares the healthy hosts with this (landing RC5, D14); group metrics cost nothing.
      metricsCollection: [{ granularity: '1Minute', metrics: ['GroupDesiredCapacity'] }],
    });
    // A new launch template (instance type, AMI, cloud-config) reaches the running hosts in the deploy: one host at a
    // time, the new one healthy behind the NLB and warmed up before an old one drains (TURN_DRAIN_SECONDS) and goes.
    // CloudFormation waits for the refresh and rolls the stack back if it fails.
    group.cfnOptions.updatePolicy = {
      autoScalingInstanceRefresh: {
        strategy: 'Rolling',
        preferences: { minHealthyPercentage: 100, maxHealthyPercentage: 100, instanceWarmup: TURN_REFRESH_WARMUP_SECONDS, skipMatching: true },
      },
    };
    // shortcut: the pinned cfn-lint 1.46.0 does not know the AutoScalingInstanceRefresh policy (E3016; cfn-lint 1.60.1
    // does, read 2026-11-18); cdk/test/turn.test.ts checks this UpdatePolicy instead. Drop the ignore with the cfn-lint update.
    group.addMetadata('cfn-lint', { config: { ignore_checks: ['E3016'] } });
    nagAcknowledge(group, 'AwsSolutions-AS3', 'The group keeps a fixed number of TURN hosts; a replaced host needs no action from anyone, and the alarm media-turn-targets reports missing hosts.');

    this.service = this.daemon(config, data, registry, cluster);
    this.loadBalancer = loadBalancer;
    this.targetGroups = { tcp: tcpTargets, udp: udpTargets };
    this.group = group;
  }

  /** coturn: one daemon task per TURN host, host network mode, the image's entry point with our argument list. */
  private daemon(config: Config, data: DataStack, registry: RegistryStack, cluster: ClusterStack): ecs.Ec2Service {
    const stack = Stack.of(this);
    // The secret and key by ARN, as in the slot generation; cluster.ecsSecret gives the execution role kms:Decrypt.
    const key = kms.Key.fromKeyArn(this, 'Key', data.key.keyArn);
    const secret = secretsmanager.Secret.fromSecretAttributes(this, 'TurnSecret', { secretCompleteArn: data.secrets.turnSharedSecret.secretArn, encryptionKey: key });
    const taskDefinition = new ecs.Ec2TaskDefinition(this, 'TaskDefinition', {
      family: `bbb-${config.stage}-turn`,
      networkMode: ecs.NetworkMode.HOST,
      executionRole: cluster.executionRole(this, 'ExecutionRole', registry, ['coturn']),
      // coturn calls no AWS API: a task role without any right.
      taskRole: new iam.Role(this, 'TaskRole', {
        assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': stack.account } } }),
        description: `${PROJECT_TAG} ${config.stage}: coturn tasks (no rights)`,
      }),
    });
    if (config.debugAccess) {
      nagAcknowledge(taskDefinition.taskRole, 'AwsSolutions-IAM5[Resource::*]',
        `debugAccess is true for stage ${config.stage}: ECS Exec needs the ssmmessages channel actions, which have no resource-level permission.`);
    }
    const linuxParameters = new ecs.LinuxParameters(this, 'LinuxParameters', { initProcessEnabled: true });
    // The image runs as nobody; turnserver carries the file capability to bind low ports, which an exec fails without.
    linuxParameters.dropCapabilities(ecs.Capability.ALL);
    linuxParameters.addCapabilities(ecs.Capability.NET_BIND_SERVICE);
    linuxParameters.addTmpfs({ containerPath: '/var/lib/coturn', size: 64 });
    taskDefinition.addContainer('coturn', {
      containerName: 'coturn',
      image: ecs.ContainerImage.fromRegistry(registry.image('coturn')),
      memoryReservationMiB: 256,
      essential: true,
      enableRestartPolicy: true,
      restartAttemptPeriod: Duration.seconds(60),
      entryPoint: COTURN_ENTRY_POINT,
      command: coturnArguments(config),
      secrets: { TURN_SECRET: cluster.ecsSecret(secret) },
      readonlyRootFilesystem: true,
      linuxParameters,
      logging: ecs.LogDrivers.awsLogs({ logGroup: cluster.logGroup(this, 'turn'), streamPrefix: 'coturn', ...LOG_MODE }),
    });
    const service = new ecs.Ec2Service(this, 'Service', {
      cluster: cluster.cluster,
      taskDefinition,
      daemon: true,
      minHealthyPercent: turnMinHealthyPercent(config.turn.hosts),
      maxHealthyPercent: 100,
      placementConstraints: [ecs.PlacementConstraint.memberOf(`attribute:${TURN_ATTRIBUTE.name} == ${TURN_ATTRIBUTE.value}`)],
      enableExecuteCommand: config.debugAccess,
      propagateTags: ecs.PropagatedTagSource.SERVICE,
      enableECSManagedTags: true,
    });
    // One task per host: a new revision restarts coturn host by host (turnMinHealthyPercent), each restart ends the
    // relayed calls on that host.
    Annotations.of(service).acknowledgeWarning('@aws-cdk/aws-ecs:shouldUseCircuitBreaker',
      'A daemon service: one coturn task per TURN host, replaced in place.');
    return service;
  }
}

/**
 * What TURN on both platforms shares (in scope `scope`, construct ids as they were in TurnService): the internet-facing
 * NLB in the public subnets with the TURN load balancer group only (its rules stay in the Network stack: TLS 443 and
 * UDP 3478 from allowedIngressCidrs), cross-zone so that a single host serves both zones; TLS 443 with the ACM
 * certificate of the TURN name and UDP 3478, both to coturn on 3478; the alias record. Only the target type differs:
 * instance (ECS hosts) or ip (platform eks, the node address of a host-network pod).
 */
export function turnLoadBalancer(scope: Construct, config: Config, network: NetworkStack, targetType: elbv2.TargetType): {
  loadBalancer: elbv2.NetworkLoadBalancer; targetGroups: Record<'tcp' | 'udp', elbv2.NetworkTargetGroup>;
} {
  const groups = network.securityGroups.turn!;
  const publicSubnets: ec2.SubnetSelection = { subnetType: ec2.SubnetType.PUBLIC };
  // The public zone of the config, without a lookup, as in the Frontend stack.
  const zone = route53.PublicHostedZone.fromPublicHostedZoneAttributes(scope, 'Zone', { hostedZoneId: config.hostedZoneId, zoneName: config.domain });
  const lbGroup = ec2.SecurityGroup.fromSecurityGroupId(scope, 'LoadBalancerSecurityGroup', groups.loadBalancer.securityGroupId, { mutable: false, allowAllOutbound: false });
  const loadBalancer = new elbv2.NetworkLoadBalancer(scope, 'LoadBalancer', {
    vpc: network.vpc,
    vpcSubnets: publicSubnets,
    internetFacing: true,
    ipAddressType: elbv2.IpAddressType.IPV4,
    securityGroups: [lbGroup],
    crossZoneEnabled: true,
    deletionProtection: config.retainData,
  });
  const logs = `TURN connection logs hold the IP address of every participant who relays, and BIG plan 5 keeps no unnecessary personal data; coturn logs to CloudWatch with ${config.logRetentionDays} days.`;
  nagAcknowledge(loadBalancer, 'AwsSolutions-ELB2', logs);
  checkovSkip(loadBalancer, 'CKV_AWS_91', logs);
  const targetGroup = (id: string, protocol: elbv2.Protocol) => new elbv2.NetworkTargetGroup(scope, id, {
    vpc: network.vpc,
    targetType,
    protocol,
    port: PORTS.turn,
    deregistrationDelay: Duration.seconds(TURN_DRAIN_SECONDS),
    // coturn answers TCP on its listening port; a UDP target group takes a TCP check as well.
    healthCheck: { protocol: elbv2.Protocol.TCP, port: String(PORTS.turn), interval: Duration.seconds(10), healthyThresholdCount: 2, unhealthyThresholdCount: 2 },
  });
  const tcp = targetGroup('TcpTargets', elbv2.Protocol.TCP);
  const udp = targetGroup('UdpTargets', elbv2.Protocol.UDP);
  loadBalancer.addListener('Tls', {
    port: PORTS.https,
    protocol: elbv2.Protocol.TLS,
    // The TLS certificate of the TURN name at the NLB: ACM, DNS-validated in the zone of the config.
    certificates: [elbv2.ListenerCertificate.fromCertificateManager(new acm.Certificate(scope, 'Certificate', { domainName: turnName(config), validation: acm.CertificateValidation.fromDns(zone) }))],
    sslPolicy: TLS_POLICY,
    defaultTargetGroups: [tcp],
  });
  loadBalancer.addListener('Udp', { port: PORTS.turn, protocol: elbv2.Protocol.UDP, defaultTargetGroups: [udp] });
  new route53.ARecord(scope, 'Record', {
    zone,
    recordName: `${turnName(config)}.`,
    target: route53.RecordTarget.fromAlias(new targets.LoadBalancerTarget(loadBalancer)),
  });
  return { loadBalancer, targetGroups: { tcp, udp } };
}

// ---- platform eks (landing E08, eks-design.md 7)

/** The namespace of coturn on platform eks (assets/k8s/namespaces.json: Pod Security privileged, host network allowed). */
export const TURN_NAMESPACE = 'bbb-turn';
/** coturn's service account: Pod Identity gives it the TURN secret (EksTurnService). */
export const TURN_SERVICE_ACCOUNT = 'coturn';
/** The tag Auto Mode's load balancer controller needs on a target group a TargetGroupBinding fills (EKS User Guide, Auto Mode NLB). */
export const EKS_CLUSTER_NAME_TAG = 'eks:eks-cluster-name';
/** A coturn pod's grace: its preStop sleep of TURN_DRAIN_SECONDS, while the NLB drains its address, and 30 s for coturn to stop. */
export const TURN_POD_GRACE_SECONDS = TURN_DRAIN_SECONDS + 30;

/** The stack's own values the TURN objects take (CloudFormation tokens in the stack, fixed strings in tests and in parity-check). */
export interface TurnK8sRefs {
  /** The node role's name (NodeClass spec.role), EksClusterStack.nodeRole. */
  readonly nodeRole: string;
  readonly publicSubnets: readonly string[];
  /** The TURN host security group of the Network stack (turn.host). */
  readonly hostGroup: string;
  readonly stageKeyArn: string;
  readonly region: string;
  /** The TURN shared secret (DataStack secrets.turnSharedSecret), by ARN; its value never enters a manifest. */
  readonly secretArn: string;
  /** The coturn image by digest (RegistryStack.image('coturn')). */
  readonly image: string;
  readonly targetGroups: { readonly tcp: string; readonly udp: string };
}

/**
 * The Kubernetes objects of TURN on platform eks (eks-design.md 2.2 and 7, O-6): assets/k8s/turn-nodes.json (NodeClass
 * bbb-turn: public subnets, the TURN host group, public IPv4, snatPolicy Disabled (landing F13: the node keeps the
 * source port coturn relays from; the Secrets Store provider then reads the TURN secret through the Network layer's
 * Secrets Manager endpoint), the stage key on a 30 GiB root volume; NodePool turn with
 * static capacity, replicas turn.hosts and room for one more, turn.instanceType on demand in both zones, tainted for
 * coturn alone, no replacement for drift, expiry after eks.nodeMaxAgeHours) and assets/k8s/turn-coturn.json (coturn in
 * bbb-turn: service account, the TURN secret through the Secrets Store CSI driver, Service, PodDisruptionBudget, a
 * Deployment of turn.hosts host-network pods, one per node, and the bindings of both target groups). coturn runs as on
 * ECS: the same entry point (COTURN_ENTRY_POINT) and arguments (coturnArguments()), read-only root, all capabilities
 * dropped but NET_BIND_SERVICE, a 64 MiB memory volume at /var/lib/coturn, 256 MiB requested; the environment variable
 * TURN_SECRET comes from the Kubernetes Secret the CSI driver mirrors. Kubernetes expands only $(NAME) of a defined
 * variable and $$ in command and args; neither occurs (cdk/test/turn-eks.test.ts), so the container gets the ECS strings.
 * No allowPrivilegeEscalation: false, since it sets no_new_privs and turnserver needs its file capability (see daemon()).
 */
export function turnManifests(config: Config, refs: TurnK8sRefs): unknown[] {
  const values = {
    nodeRole: refs.nodeRole,
    publicSubnetTerms: refs.publicSubnets.map((id) => ({ id })),
    turnGroupTerms: [{ id: refs.hostGroup }],
    turnVolumeSize: `${TURN_ROOT_VOLUME_GIB}Gi`,
    stageKeyArn: refs.stageKeyArn,
    turnHosts: config.turn.hosts,
    turnInstanceTypes: [config.turn.instanceType],
    turnNodeLimit: String(config.turn.hosts + 1),
    expireAfter: `${config.eks!.nodeMaxAgeHours}h`,
    region: refs.region,
    // Keys in code point order, as Terraform's jsonencode writes them: both lines give the same string.
    secretObjects: JSON.stringify([{ objectAlias: 'turn', objectName: refs.secretArn, objectType: 'secretsmanager' }]),
    turnPort: PORTS.turn,
    graceSeconds: TURN_POD_GRACE_SECONDS,
    drainSeconds: TURN_DRAIN_SECONDS,
    image: refs.image,
    command: COTURN_ENTRY_POINT,
    args: coturnArguments(config),
    tcpTargetGroup: refs.targetGroups.tcp,
    udpTargetGroup: refs.targetGroups.udp,
  };
  return ['turn-nodes.json', 'turn-coturn.json'].flatMap((f) => fill(fs.readFileSync(path.join(K8S_DIR, f), 'utf8'), values, f));
}

export interface EksTurnServiceProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly data: DataStack;
  readonly registry: RegistryStack;
  readonly cluster: EksClusterStack;
}

/**
 * TURN on platform eks (eks-design.md 7, landing E08): the NLB, its listeners, certificate and name as on ECS
 * (turnLoadBalancer()), with target groups of type ip that carry the tag eks:eks-cluster-name and keep the client's
 * address on TCP as the instance target groups of ECS do; an IAM role for Pod Identity that reads exactly the TURN secret
 * (what the ECS execution role of coturn reads of it), associated with the service account coturn in bbb-turn; and one
 * call of the Cluster layer's applier with turnManifests(). No Elastic IP: each node takes a public IPv4 at launch
 * (NodeClass associatePublicIPAddress), as an ECS TURN host does. The security groups are the Network stack's, unchanged.
 * The Media layer of platform eks (cdk/lib/eks-media-stack.ts) creates it as Turn when turn.hosts is above 0.
 */
export class EksTurnService extends Construct {
  readonly loadBalancer: elbv2.NetworkLoadBalancer;
  readonly targetGroups: Record<'tcp' | 'udp', elbv2.NetworkTargetGroup>;
  readonly applier: CustomResource;
  readonly name: string;

  constructor(scope: Construct, id: string, props: EksTurnServiceProps) {
    super(scope, id);
    const { config, network, data, registry, cluster } = props;
    const groups = network.securityGroups.turn;
    if (!groups) throw new Error('EksTurnService needs the TURN security groups of the Network stack (turn.hosts above 0)');
    const stack = Stack.of(this);
    this.name = turnName(config);
    Tags.of(this).add('bbb:role', TURN_ATTRIBUTE.value, { excludeResourceTypes: UNTAGGED_IN_TEMPLATE });
    const { loadBalancer, targetGroups } = turnLoadBalancer(this, config, network, elbv2.TargetType.IP);
    for (const tg of Object.values(targetGroups)) Tags.of(tg).add(EKS_CLUSTER_NAME_TAG, cluster.clusterName);
    // An ip target group keeps the client's address on UDP always and on TCP only with this attribute; ECS's instance
    // target groups keep it on both by default, so coturn sees the participant's address, not the NLB's, on both.
    targetGroups.tcp.setAttribute('preserve_client_ip.enabled', 'true');

    const secretArn = data.secrets.turnSharedSecret.secretArn;
    const role = new iam.Role(this, 'PodRole', {
      assumedBy: new iam.SessionTagsPrincipal(new iam.ServicePrincipal('pods.eks.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': stack.account } } })),
      description: `${PROJECT_TAG} ${config.stage}: coturn pods (Pod Identity), reads the TURN secret`,
    });
    role.addToPolicy(new iam.PolicyStatement({ actions: ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'], resources: [secretArn] }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['kms:Decrypt'],
      resources: [data.key.keyArn],
      conditions: { StringEquals: { 'kms:ViaService': `secretsmanager.${stack.region}.amazonaws.com`, 'kms:EncryptionContext:SecretARN': [secretArn] } },
    }));
    const association = new eks.CfnPodIdentityAssociation(this, 'PodIdentity', {
      clusterName: cluster.clusterName, namespace: TURN_NAMESPACE, serviceAccount: TURN_SERVICE_ACCOUNT, roleArn: role.roleArn,
    });

    const manifests = turnManifests(config, {
      nodeRole: cluster.nodeRole.roleName,
      publicSubnets: network.vpc.publicSubnets.map((s) => s.subnetId),
      hostGroup: groups.host.securityGroupId,
      stageKeyArn: data.key.keyArn,
      region: stack.region,
      secretArn,
      image: registry.image('coturn'),
      targetGroups: { tcp: targetGroups.tcp.targetGroupArn, udp: targetGroups.udp.targetGroupArn },
    });
    const properties = {
      ClusterName: cluster.clusterName,
      Region: stack.region,
      Endpoint: cluster.cluster.attrEndpoint,
      CaData: cluster.caData,
      Manifests: stack.toJsonString(manifests),
      // Landing E11: the two TURN target groups, the only ones its bindings may fill. Landing E12a: when TURN leaves the
      // configuration (turn.hosts 0) or the stack is deleted, the call's delete removes coturn, its bindings, the NodePool
      // turn and the NodeClass bbb-turn (the Namespace bbb-turn is the Cluster layer's), as the call of a removed generation does; CloudFormation
      // deletes it before the target groups and the Pod Identity association it references.
      TargetGroups: stack.toJsonString([targetGroups.tcp.targetGroupArn, targetGroups.udp.targetGroupArn]),
      OnDelete: 'delete',
    };
    checkContract('k8s-apply', properties, automationBuild().environment.k8sApply);
    this.applier = new CustomResource(this, 'K8sApply', {
      serviceToken: cluster.applierFunction.functionArn,
      resourceType: 'Custom::K8sApply',
      properties,
      serviceTimeout: Duration.minutes(16),
    });
    // The CSI driver reads the secret with the pod's identity as soon as a coturn pod starts.
    this.applier.node.addDependency(association, role);
    this.loadBalancer = loadBalancer;
    this.targetGroups = targetGroups;
  }
}
