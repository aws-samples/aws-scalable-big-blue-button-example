import { Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { checkovSkip, nagAcknowledge } from './checks';
import { collaboraOn, Config, ownHostsMaxEntries, platformOf, recordingOffHost, recordingServices } from './config';

/**
 * The two Availability Zones, named rather than looked up: synth makes no lookup, and eu-central-1
 * is the only region the config accepts.
 */
export const AVAILABILITY_ZONES = ['eu-central-1a', 'eu-central-1b'] as const;

/** The ports the security groups open. */
export const PORTS = {
  http: 80,
  https: 443,
  /** Scalelite nginx (recording playback) on Fargate. */
  scaleliteNginx: 80,
  /** Greenlight and the Scalelite API on Fargate. */
  app: 3000,
  /** Caddy on a BigBlueButton host; only the ALB reaches it (TLS ends at the ALB). */
  bbbHost: 8443,
  mediaFrom: 16384,
  mediaTo: 32768,
  /** coturn on a TURN host, TCP and UDP; the NLB forwards TURN over TLS (443) and over UDP (3478) to it. */
  turn: 3478,
  postgres: 5432,
  valkey: 6379,
  nfs: 2049,
  /** SES SMTP with STARTTLS (Greenlight's mail). */
  smtp: 587,
  /** Collabora Online (coolwsd) in its Fargate task; only its load balancer reaches it (TLS ends there). */
  collabora: 9980,
} as const;

/** The security groups later stacks attach to what they create. */
export interface NetworkSecurityGroups {
  /** The internet-facing Application Load Balancer: HTTP and HTTPS from allowedIngressCidrs. */
  readonly alb: ec2.ISecurityGroup;
  /** The internal Application Load Balancer: HTTPS only from the tasks, the probe group and the BigBlueButton hosts. */
  readonly internalAlb: ec2.ISecurityGroup;
  /**
   * The scaler's probe function inside the VPC: HTTPS to the internal ALB, and 8443 to the BigBlueButton
   * hosts for the one exception (a host in Terminating:Wait, out of its target groups); no ingress.
   */
  readonly probe: ec2.ISecurityGroup;
  /** Greenlight and Scalelite tasks on Fargate: reached from both ALBs and, on the API port, from each other. */
  readonly tasks: ec2.ISecurityGroup;
  /** BigBlueButton hosts: TCP 8443 only from both ALBs and the probe, media UDP from allowedIngressCidrs. */
  readonly bbbHost: ec2.ISecurityGroup;
  /** Aurora PostgreSQL: only from the tasks. */
  readonly database: ec2.ISecurityGroup;
  /** Valkey: only from the tasks. */
  readonly cache: ec2.ISecurityGroup;
  /** EFS mount targets: only from the tasks and the BigBlueButton hosts (and, while recordingServices, the recording files function). */
  readonly fileSystem: ec2.ISecurityGroup;
  /**
   * Only while recordingServices (a generation records, or bbb.recordingsDeleted is not set): the recording files function
   * inside the VPC. NFS to the EFS mount targets and nothing else: no way to Scalelite, the hosts, the internet or an AWS API; no ingress.
   */
  readonly recordingFiles?: ec2.ISecurityGroup;
  /**
   * Only with recording.offHost (landing S1-06c): the recording worker tasks on Fargate (HTTPS out for ECR and CloudWatch Logs, no NAT
   * gateway; NFS to the EFS mount targets; no ingress) and the hand-off files function inside the VPC (NFS to the EFS mount targets and nothing else).
   */
  readonly recordingWorker?: ec2.ISecurityGroup;
  readonly handoffFiles?: ec2.ISecurityGroup;
  /**
   * Only with collabora.enabled (landing S1-04): Collabora's internal load balancer (HTTPS only from the BigBlueButton
   * hosts) and its Fargate tasks (Collabora's port only from that load balancer; HTTPS out for ECR and CloudWatch Logs,
   * no NAT gateway).
   */
  readonly collabora?: { readonly loadBalancer: ec2.ISecurityGroup; readonly tasks: ec2.ISecurityGroup };
  /** Only with platform eks: the network interfaces of the EKS control plane, its private API endpoint (landing E02). */
  readonly eksControlPlane?: ec2.ISecurityGroup;
  /** Only with platform eks: the applier function in the isolated subnets, HTTPS to the Kubernetes API and to S3 (landing E04). */
  readonly eksApplier?: ec2.ISecurityGroup;
  /** Only with platform eks and turn.hosts above 0: the Secrets Manager interface endpoint, HTTPS only from the node groups (landing F13). */
  readonly secretsManagerEndpoint?: ec2.ISecurityGroup;
  /** Only with turn.hosts above 0. */
  readonly turn?: {
    /** The TURN Network Load Balancer: TCP 443 (TLS) and UDP 3478 from allowedIngressCidrs. */
    readonly loadBalancer: ec2.ISecurityGroup;
    /** TURN hosts: TCP and UDP 3478 only from the TURN load balancer, the relay ports from allowedIngressCidrs. */
    readonly host: ec2.ISecurityGroup;
  };
}

export interface NetworkStackProps extends StackProps {
  readonly config: Config;
}

/**
 * VPC in two Availability Zones with public subnets (BigBlueButton hosts and Fargate tasks with a
 * public IPv4, no NAT gateway) and isolated subnets for the data stores, the
 * S3 gateway endpoint (with platform eks and TURN hosts also a Secrets Manager interface endpoint), and the security groups. The flow log sits in the Data stack, next to the
 * KMS key that encrypts its log group.
 */
export class NetworkStack extends Stack {
  readonly vpc: ec2.IVpc;
  readonly securityGroups: NetworkSecurityGroups;
  /**
   * The customer-managed prefix list bbb-<stage>-own-hosts (landing S1-05b): no entry in the template; the scaler keeps
   * it at the public IPv4 of the running BigBlueButton and TURN hosts (automation src/prefix-list.ts).
   */
  readonly ownHosts: ec2.CfnPrefixList;

  /** The zones of the VPC; named here so that CDK does not look them up in the account. */
  override get availabilityZones(): string[] {
    return [...AVAILABILITY_ZONES];
  }

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);
    const { config } = props;

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(config.vpcCidr),
      availabilityZones: [...AVAILABILITY_ZONES],
      natGateways: 0,
      enableDnsHostnames: true,
      enableDnsSupport: true,
      // The default security group keeps AWS's rules (ingress only from itself): every resource
      // of the app takes one of the groups below. Restricting it needs a Lambda custom resource
      // whose log group would outlive cdk destroy.
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        // Nothing gets a public IPv4 by default; the launch template and the Fargate services ask for one.
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24, mapPublicIpOnLaunch: false },
        { name: 'data', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
      gatewayEndpoints: { S3: { service: ec2.GatewayVpcEndpointAwsService.S3 } },
    });
    const flowLogReason =
      'The VPC flow log is in the Data stack, because its log group is encrypted with the KMS key that lives there; ' +
      'cdk/test/network-data.test.ts asserts it covers this VPC with all traffic.';
    nagAcknowledge(vpc, 'AwsSolutions-VPC7', flowLogReason);

    // vpcBlockPublicAccessExclusion: in an account whose VPC Block Public Access blocks the internet gateway, the hosts,
    // tasks and nodes in the public subnets reach nothing outside the VPC (no NAT gateway) and no user reaches the load
    // balancers. One exclusion per public subnet lets that traffic pass; never one for the data subnets or the VPC.
    // The other stacks depend on this one, so the exclusions stand before anything pulls an image.
    if (config.vpcBlockPublicAccessExclusion === true) {
      vpc.publicSubnets.forEach((subnet, i) => new ec2.CfnVPCBlockPublicAccessExclusion(this, `BlockPublicAccessExclusion${i + 1}`, {
        subnetId: subnet.subnetId,
        internetGatewayExclusionMode: 'allow-bidirectional',
      }));
    }

    const group = (id: string, description: string) =>
      new ec2.SecurityGroup(this, id, { vpc, description, allowAllOutbound: false });
    const alb = group('AlbSecurityGroup', 'Application Load Balancer');
    const internalAlb = group('InternalAlbSecurityGroup', 'Internal Application Load Balancer, reachable only from tasks and the probe');
    // The probe group's description predates its 8443 rule below; it stays, because a new GroupDescription replaces the group.
    const probe = group('ProbeSecurityGroup', 'Scaler probe function: HTTPS to the internal ALB only');
    const tasks = group('TaskSecurityGroup', 'Greenlight and Scalelite tasks');
    const bbbHost = group('BbbHostSecurityGroup', 'BigBlueButton hosts');
    const database = group('DatabaseSecurityGroup', 'Aurora PostgreSQL');
    const cache = group('CacheSecurityGroup', 'Valkey');
    const fileSystem = group('FileSystemSecurityGroup', 'EFS mount targets');

    // The only rules that reach outside the VPC, one per entry of allowedIngressCidrs.
    for (const cidr of config.allowedIngressCidrs) {
      alb.addIngressRule(ec2.Peer.ipv4(cidr), ec2.Port.tcp(PORTS.https), `HTTPS from allowedIngressCidrs ${cidr}`);
      alb.addIngressRule(ec2.Peer.ipv4(cidr), ec2.Port.tcp(PORTS.http), `HTTP from allowedIngressCidrs ${cidr}, only redirected to HTTPS`);
      bbbHost.addIngressRule(ec2.Peer.ipv4(cidr), ec2.Port.udpRange(PORTS.mediaFrom, PORTS.mediaTo), `WebRTC media from allowedIngressCidrs ${cidr}`);
    }
    if (config.allowedIngressCidrs.includes('0.0.0.0/0')) {
      const open = `allowedIngressCidrs of stage ${config.stage} is 0.0.0.0/0: the conference is customer-facing and open to everyone by the owner's configuration. Only the world-facing ports are open: ALB 80 (redirect) and 443, media UDP ${PORTS.mediaFrom}-${PORTS.mediaTo}.`;
      nagAcknowledge([alb, bbbHost], 'AwsSolutions-EC23', open);
      nagAcknowledge(bbbHost, 'CloudFormation-Validate::W2508', `${open} The range is UDP only; the sensitive port it names (27017) is a TCP port, and nothing on the hosts listens for UDP there.`);
      checkovSkip(alb, 'CKV_AWS_260', `${open} Port 80 only answers with a redirect to HTTPS.`);
    }

    alb.connections.allowTo(tasks, ec2.Port.tcp(PORTS.app), 'ALB to Greenlight and the Scalelite API');
    alb.connections.allowTo(tasks, ec2.Port.tcp(PORTS.scaleliteNginx), 'ALB to Scalelite nginx (recording playback)');
    alb.connections.allowTo(bbbHost, ec2.Port.tcp(PORTS.bbbHost), 'ALB to Caddy on the BigBlueButton hosts');
    // The private path: Greenlight to Scalelite, the Scalelite poller and the scaler's probe to the
    // BigBlueButton hosts' API, all over HTTPS through the internal ALB. Not through the public ALB: with a narrowed
    // allowedIngressCidrs a task's public IPv4 is not on the list. Only security groups are sources here, no address.
    tasks.connections.allowTo(internalAlb, ec2.Port.tcp(PORTS.https), 'Greenlight and the Scalelite poller to the internal ALB');
    probe.connections.allowTo(internalAlb, ec2.Port.tcp(PORTS.https), 'Scaler probe to the internal ALB');
    // The hosts' calls to Greenlight under its public name (landing RC2A, finding D2): the meeting-end callback and the
    // room's presentation. The internal ALB forwards only those Greenlight paths (frontend-stack.ts
    // INTERNAL_GREENLIGHT_PATHS); the internal ALB group keeps its description, because a new GroupDescription
    // replaces the group.
    bbbHost.connections.allowTo(internalAlb, ec2.Port.tcp(PORTS.https), 'BigBlueButton hosts to the internal ALB (Greenlight callbacks)');
    internalAlb.connections.allowTo(tasks, ec2.Port.tcp(PORTS.scaleliteNginx), 'Internal ALB to Scalelite nginx');
    internalAlb.connections.allowTo(tasks, ec2.Port.tcp(PORTS.app), 'Internal ALB to Greenlight (callbacks)');
    internalAlb.connections.allowTo(bbbHost, ec2.Port.tcp(PORTS.bbbHost), 'Internal ALB to Caddy on the BigBlueButton hosts');
    // The probe's one exception: a host in Terminating:Wait is out of both target groups already, so the
    // probe asks its API (getMeetings, getRecordings only, src/probe.ts) at its private address.
    probe.connections.allowTo(bbbHost, ec2.Port.tcp(PORTS.bbbHost), 'Scaler probe to Caddy on a BigBlueButton host in Terminating:Wait');
    // Task to task inside the VPC (ECS Service Connect, Cloud Map name scalelite-api): Scalelite nginx to the API.
    tasks.connections.allowInternally(ec2.Port.tcp(PORTS.app), 'Scalelite nginx to the Scalelite API (Service Connect)');
    tasks.connections.allowTo(database, ec2.Port.tcp(PORTS.postgres), 'Tasks to Aurora PostgreSQL');
    tasks.connections.allowTo(cache, ec2.Port.tcp(PORTS.valkey), 'Tasks to Valkey');
    tasks.connections.allowTo(fileSystem, ec2.Port.tcp(PORTS.nfs), 'Tasks to EFS (recordings)');
    bbbHost.connections.allowTo(fileSystem, ec2.Port.tcp(PORTS.nfs), 'BigBlueButton hosts to EFS (recording spool)');
    // The recording files function removes what Scalelite 1.8.7 leaves of deleted recordings under
    // /recordings/unpublished; its only rule is NFS to the mount targets (isolated subnets, no route out anyway).
    let recordingFiles: ec2.ISecurityGroup | undefined;
    if (recordingServices(config.bbb)) {
      recordingFiles = group('RecordingFilesSecurityGroup', 'Recording files function: NFS to EFS only');
      recordingFiles.connections.allowTo(fileSystem, ec2.Port.tcp(PORTS.nfs), 'Recording files function to EFS (unpublished recordings)');
    }
    // recording.offHost (landing S1-06c): the recording worker reaches EFS (the hand-off and the spool access points) and,
    // without NAT gateway or interface endpoints, ECR and CloudWatch Logs over HTTPS; nothing reaches it. The hand-off
    // files function reaches only EFS.
    let recordingWorker: ec2.ISecurityGroup | undefined;
    let handoffFiles: ec2.ISecurityGroup | undefined;
    if (recordingOffHost(config)) {
      recordingWorker = group('RecordingWorkerSecurityGroup', 'Recording worker tasks: HTTPS to ECR and CloudWatch Logs, NFS to EFS');
      recordingWorker.connections.allowTo(fileSystem, ec2.Port.tcp(PORTS.nfs), 'Recording worker to EFS (hand-off and spool)');
      recordingWorker.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(PORTS.https), 'HTTPS to ECR and CloudWatch Logs (no NAT gateway)');
      handoffFiles = group('HandoffFilesSecurityGroup', 'Hand-off files function: NFS to EFS only');
      handoffFiles.connections.allowTo(fileSystem, ec2.Port.tcp(PORTS.nfs), 'Hand-off files function to EFS (hand-off)');
    }

    // collabora.enabled (landing S1-04): the office conversion. Only the BigBlueButton hosts reach its load balancer, and
    // only the load balancer reaches the tasks; the tasks reach ECR and CloudWatch Logs over HTTPS and nothing else.
    let collabora: NetworkSecurityGroups['collabora'];
    if (collaboraOn(config)) {
      const loadBalancer = group('CollaboraLoadBalancerSecurityGroup', 'Collabora load balancer: HTTPS only from the BigBlueButton hosts');
      const collaboraTasks = group('CollaboraSecurityGroup', 'Collabora tasks: reached only from their load balancer');
      bbbHost.connections.allowTo(loadBalancer, ec2.Port.tcp(PORTS.https), 'BigBlueButton hosts to the Collabora load balancer (office conversion)');
      loadBalancer.connections.allowTo(collaboraTasks, ec2.Port.tcp(PORTS.collabora), 'Collabora load balancer to Collabora');
      collaboraTasks.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(PORTS.https), 'HTTPS to ECR and CloudWatch Logs (no NAT gateway)');
      collabora = { loadBalancer, tasks: collaboraTasks };
    }

    // Without a NAT gateway the tasks and hosts reach ECR, AWS APIs and the public ALB name over HTTPS.
    tasks.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(PORTS.https), 'HTTPS to AWS APIs, image registries and the ALB');
    // SES publishes no prefix list for its SMTP endpoints; STARTTLS on 587 only, never plain port 25.
    tasks.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(PORTS.smtp), 'SMTP with STARTTLS to Amazon SES (Greenlight mail)');
    bbbHost.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(PORTS.https), 'HTTPS to AWS APIs, image registries and the ALB');
    // ICE connectivity checks and STUN go to whatever port a participant's browser offers.
    bbbHost.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.allUdp(), 'WebRTC media and STUN to participants');

    // The stage's own host addresses (landing S1-05b). The hosts send from their public IPv4, and a security group as
    // source matches private addresses only, so a rule names them through this list. Created empty; the scaler fills it
    // every minute and on each EC2 state change (automation src/prefix-list.ts); CloudFormation never writes an entry.
    // A rule that names it counts with MaxEntries against the group's rule quota (cdk/README.md, TURN).
    const ownHosts = new ec2.CfnPrefixList(this, 'OwnHostsPrefixList', {
      prefixListName: `bbb-${config.stage}-own-hosts`,
      addressFamily: 'IPv4',
      maxEntries: ownHostsMaxEntries(config),
    });
    const ownHostsPeer = ec2.Peer.prefixList(ownHosts.attrPrefixListId);
    // With 0.0.0.0/0 the rules per network already admit the hosts; the list then only bounds the TURN egress.
    const narrowed = !config.allowedIngressCidrs.includes('0.0.0.0/0');

    // TURN: the world reaches coturn only through its load balancer, except the relay ports. Their peers are the
    // BigBlueButton hosts, which send from their public IPv4: with a narrowed allowedIngressCidrs both directions of the
    // relay pass through the list of own hosts. cdk/README.md, TURN, says why there is no private TURN name.
    let turn: NetworkSecurityGroups['turn'];
    if (config.turn.hosts > 0) {
      const loadBalancer = group('TurnLoadBalancerSecurityGroup', 'TURN Network Load Balancer');
      const host = group('TurnHostSecurityGroup', 'TURN hosts');
      const relay = ec2.Port.udpRange(config.turn.relayPorts.from, config.turn.relayPorts.to);
      const media = ec2.Port.udpRange(PORTS.mediaFrom, PORTS.mediaTo);
      for (const cidr of config.allowedIngressCidrs) {
        loadBalancer.addIngressRule(ec2.Peer.ipv4(cidr), ec2.Port.tcp(PORTS.https), `TURN over TLS from allowedIngressCidrs ${cidr}`);
        loadBalancer.addIngressRule(ec2.Peer.ipv4(cidr), ec2.Port.udp(PORTS.turn), `TURN over UDP from allowedIngressCidrs ${cidr}`);
        host.addIngressRule(ec2.Peer.ipv4(cidr), relay, `TURN relay ports from allowedIngressCidrs ${cidr}`);
      }
      if (narrowed) {
        host.addIngressRule(ownHostsPeer, relay, `TURN relay ports from the own hosts (prefix list bbb-${config.stage}-own-hosts)`);
        bbbHost.addIngressRule(ownHostsPeer, media, `Relayed WebRTC media from the TURN hosts (prefix list bbb-${config.stage}-own-hosts)`);
      }
      // Data and health checks; the reference also admits what the NLB forwards with the client's own address (UDP).
      loadBalancer.connections.allowTo(host, ec2.Port.tcp(PORTS.turn), 'TURN load balancer to coturn: TLS ends at the NLB, TCP to coturn, and the health check');
      loadBalancer.connections.allowTo(host, ec2.Port.udp(PORTS.turn), 'TURN load balancer to coturn: TURN over UDP');
      host.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(PORTS.https), 'HTTPS to AWS APIs and image registries');
      // Relayed media only to the own BigBlueButton hosts' media ports: with an SFU every allocation's peer is one of
      // them, so coturn is no open relay into the internet whatever a client asks. Answers to the participants go out
      // as answers (security groups are stateful); the Amazon DNS server and the instance metadata are not filtered.
      host.addEgressRule(ownHostsPeer, media, `Relayed media to the own BigBlueButton hosts (prefix list bbb-${config.stage}-own-hosts)`);
      if (config.allowedIngressCidrs.includes('0.0.0.0/0')) {
        nagAcknowledge([loadBalancer, host], 'AwsSolutions-EC23', `allowedIngressCidrs of stage ${config.stage} is 0.0.0.0/0: TURN serves participants on any network by the owner's configuration. Only TURN is open: TLS 443 and UDP ${PORTS.turn} on the load balancer, the UDP relay ports ${config.turn.relayPorts.from}-${config.turn.relayPorts.to} on the hosts.`);
      }
      turn = { loadBalancer, host };
    }

    // Platform eks (landing E02): the EKS control plane's own group. Its API endpoint is private only, so it is reached
    // inside the VPC: HTTPS from the groups the Auto Mode nodes take (media hosts, Greenlight and Scalelite, TURN); the
    // control plane reaches their kubelets on 10250 (logs, exec). EKS adds the cluster security group it creates itself.
    // No address is a source here, only groups.
    let eksControlPlane: ec2.ISecurityGroup | undefined;
    let eksApplier: ec2.ISecurityGroup | undefined;
    if (platformOf(config) === 'eks') {
      eksControlPlane = group('EksControlPlaneSecurityGroup', 'EKS control plane: private Kubernetes API endpoint');
      for (const [nodes, who] of [[bbbHost, 'BigBlueButton'], [tasks, 'Greenlight and Scalelite'], ...(turn ? [[turn.host, 'TURN']] : [])] as [ec2.ISecurityGroup, string][]) {
        nodes.connections.allowTo(eksControlPlane, ec2.Port.tcp(PORTS.https), `${who} nodes to the Kubernetes API`);
        eksControlPlane.connections.allowTo(nodes, ec2.Port.tcp(KUBELET_PORT), `EKS control plane to the kubelet of the ${who} nodes`);
      }
      // Landing F3: the API server calls an add-on's admission webhooks at its pods. The only webhook server of the
      // pinned add-ons is the CloudWatch operator, which tolerates no taint and so runs on the frontend nodes only
      // (cdk/test/fixtures/addon-webhooks.json). Without this rule each pod, namespace and workload write waited the
      // webhook's 10 s before the API server answered.
      eksControlPlane.connections.allowTo(tasks, ec2.Port.tcp(OPERATOR_WEBHOOK_PORT), 'EKS control plane to the admission webhooks of the CloudWatch operator on the Greenlight and Scalelite nodes');
      // The applier function (landing E04) in the isolated subnets: the Kubernetes API, and HTTPS out for its answer to
      // CloudFormation (a presigned S3 URL). The isolated subnets have no route out but the S3 gateway endpoint, so
      // 0.0.0.0/0 on 443 reaches S3 and the VPC's own addresses only; nothing reaches the function.
      eksApplier = group('EksApplierSecurityGroup', 'Applier function: HTTPS to the Kubernetes API and to S3 only');
      eksApplier.connections.allowTo(eksControlPlane, ec2.Port.tcp(PORTS.https), 'Applier function to the Kubernetes API');
      eksApplier.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(PORTS.https), 'HTTPS to the S3 gateway endpoint (the answer to CloudFormation); the isolated subnets have no other route out');
    }

    // Platform eks with TURN hosts (landing F13, stage proof PE2d, finding F3): the NodeClass bbb-turn has snatPolicy
    // Disabled, so a pod of a TURN node outside the host network sends from its private address and reaches nothing
    // outside the VPC. That pod is the provider of the Secrets Store CSI driver, which reads coturn's TURN secret. This
    // interface endpoint gives it Secrets Manager inside the VPC. Its private DNS name serves the whole VPC, so every
    // Auto Mode node group may reach it (the providers of the frontend and slot pods read their secrets through it too);
    // nothing else may. Its policy allows only the two reads the pod roles have, on this account's secrets in this
    // region, by principals of this account (each still needs its own IAM grant).
    let secretsManagerEndpoint: ec2.ISecurityGroup | undefined;
    if (platformOf(config) === 'eks' && turn) {
      secretsManagerEndpoint = group('SecretsManagerEndpointSecurityGroup', 'Secrets Manager endpoint: HTTPS only from the Auto Mode nodes');
      for (const [nodes, who] of [[bbbHost, 'BigBlueButton'], [tasks, 'Greenlight and Scalelite'], [turn.host, 'TURN']] as [ec2.ISecurityGroup, string][]) {
        nodes.connections.allowTo(secretsManagerEndpoint, ec2.Port.tcp(PORTS.https), `${who} nodes to the Secrets Manager endpoint`);
      }
      const endpoint = vpc.addInterfaceEndpoint('SecretsManagerEndpoint', {
        service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
        privateDnsEnabled: true,
        subnets: { subnetType: ec2.SubnetType.PUBLIC },
        securityGroups: [secretsManagerEndpoint],
        // No rule from the VPC's CIDR: only the node groups above reach the endpoint.
        open: false,
      });
      endpoint.addToPolicy(new iam.PolicyStatement({
        principals: [new iam.AccountPrincipal(this.account)],
        actions: ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'],
        resources: [`arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:*`],
      }));
    }

    this.vpc = vpc;
    this.ownHosts = ownHosts;
    this.securityGroups = { alb, internalAlb, probe, tasks, bbbHost, database, cache, fileSystem, recordingFiles, recordingWorker, handoffFiles, collabora, eksControlPlane, eksApplier, secretsManagerEndpoint, turn };
  }
}

/** The kubelet of a Kubernetes node (EKS Auto Mode, landing E02). */
const KUBELET_PORT = 10250;
/** The webhook server of the CloudWatch operator (add-on amazon-cloudwatch-observability, chart manager.ports.containerPort). */
export const OPERATOR_WEBHOOK_PORT = 9443;
