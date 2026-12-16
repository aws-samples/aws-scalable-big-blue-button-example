import { Duration, Stack } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import { Construct } from 'constructs';
import { checkovSkip, nagAcknowledge } from './checks';
import { ClusterStack, FARGATE_STRATEGY, LOG_MODE } from './cluster-stack';
import { COLLABORA_TASK, collaboraCount, Config, PROJECT_TAG } from './config';
import { TLS_POLICY } from './frontend-stack';
import { NetworkStack, PORTS } from './network-stack';
import { RegistryStack } from './registry-stack';

/** The DNS label of the conversion service below the domain; config.ts RESERVED_LABELS keeps it from turn.label. */
export const COLLABORA_LABEL = 'collabora';
/** collabora.<domain>: only inside the VPC (a private zone of that name), with its own ACM certificate. */
export const collaboraName = (config: Config): string => `${COLLABORA_LABEL}.${config.domain}`;
/** What bbb-web's conversion calls (COLLABORA_URL of the bbb-web image): Collabora's API below /cool. */
export const collaboraUrl = (config: Config): string => `https://${collaboraName(config)}/cool`;
/** The load balancer's health check: coolwsd answers GET / with 200 "OK" (read from the pinned image, landing S1-04). */
export const COLLABORA_HEALTH_PATH = '/';
/**
 * coolwsd's settings, as the image's --use-env-vars reads them (extra_params is appended to its command line): plain
 * HTTP behind the load balancer that ends TLS, no self-signed certificate of its own (DONT_GEN_SSL_CERT), no admin
 * console, no update check from the task. shortcut: Collabora accepts a conversion only from net.post_allow, whose
 * defaults are 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 and loopback; a vpcCidr outside them is refused by Collabora
 * (cdk/README.md, Office files). Name the VPC there when a stage needs another range.
 */
export const COLLABORA_ENVIRONMENT: Readonly<Record<string, string>> = {
  DONT_GEN_SSL_CERT: '1',
  extra_params: '--o:ssl.enable=false --o:ssl.termination=true --o:admin_console.enable=false --o:fetch_update_check=0',
};

export interface CollaboraServiceProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly registry: RegistryStack;
  readonly cluster: ClusterStack;
}

/**
 * The office conversion (collabora.enabled, landing S1-04; the Media stack builds it only then): collabora/code of
 * images.lock.json by digest as a Fargate service of collabora.desiredCount tasks, behind an internal ALB in the isolated
 * subnets with TLS (ACM certificate of collabora.<domain>, DNS-validated in the public zone) and a private zone of that
 * name in the VPC. Only the BigBlueButton hosts reach the load balancer, only the load balancer reaches the tasks
 * (Network stack). The hosts' bbb-web calls it with its own conversion (bbb-slot-generation.ts OFFICE_CONVERT), which
 * checks the certificate.
 */
export class CollaboraService extends Construct {
  readonly service: ecs.FargateService;
  readonly loadBalancer: elbv2.ApplicationLoadBalancer;

  constructor(scope: Construct, id: string, props: CollaboraServiceProps) {
    super(scope, id);
    const { config, network, registry, cluster } = props;
    const stack = Stack.of(this);
    const groups = network.securityGroups.collabora;
    if (!groups) throw new Error('collabora.enabled: the Network stack has no Collabora groups');
    const name = collaboraName(config);
    const imported = (groupId: string, which: string) => ec2.SecurityGroup.fromSecurityGroupId(this, which, groupId, { mutable: false, allowAllOutbound: false });

    // Collabora calls no AWS API: a task role without any right.
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDefinition', {
      family: `bbb-${config.stage}-collabora`,
      cpu: COLLABORA_TASK.cpu,
      memoryLimitMiB: COLLABORA_TASK.memoryMiB,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      executionRole: cluster.executionRole(this, 'ExecutionRole', registry, ['collabora']),
      taskRole: new iam.Role(this, 'TaskRole', {
        assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': stack.account } } }),
        description: `${PROJECT_TAG} ${config.stage}: collabora task role`,
      }),
    });
    const logGroup = cluster.logGroup(this, 'collabora');
    taskDefinition.addContainer('collabora', {
      containerName: 'collabora',
      image: ecs.ContainerImage.fromRegistry(registry.image('collabora')),
      essential: true,
      environment: { ...COLLABORA_ENVIRONMENT },
      portMappings: [{ containerPort: PORTS.collabora, protocol: ecs.Protocol.TCP }],
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'collabora', ...LOG_MODE }),
      linuxParameters: new ecs.LinuxParameters(this, 'LinuxParameters', { initProcessEnabled: true }),
    });
    nagAcknowledge(taskDefinition, 'AwsSolutions-ECS2', 'Only configuration that is not secret is set as environment (coolwsd\'s settings); Collabora reads no secret.');

    this.service = new ecs.FargateService(this, 'Service', {
      cluster: cluster.cluster,
      taskDefinition,
      desiredCount: collaboraCount(config),
      capacityProviderStrategies: FARGATE_STRATEGY,
      platformVersion: ecs.FargatePlatformVersion.VERSION1_4,
      // Public subnets and a public IPv4: no NAT gateway. The group admits only the Collabora load balancer.
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      assignPublicIp: true,
      securityGroups: [imported(groups.tasks.securityGroupId, 'TaskSecurityGroup')],
      // The image has no shell: ECS Exec would reach nothing.
      enableExecuteCommand: false,
      circuitBreaker: { enable: true, rollback: true },
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      healthCheckGracePeriod: Duration.seconds(120),
      propagateTags: ecs.PropagatedTagSource.SERVICE,
      enableECSManagedTags: true,
    });

    // Internal scheme in the isolated subnets, HTTPS only, as the internal ALB of the Frontend stack.
    this.loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'LoadBalancer', {
      vpc: network.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      internetFacing: false,
      securityGroup: imported(groups.loadBalancer.securityGroupId, 'LoadBalancerSecurityGroup'),
      ipAddressType: elbv2.IpAddressType.IPV4,
      dropInvalidHeaderFields: true,
      http2Enabled: true,
      idleTimeout: Duration.seconds(60),
    });
    const noLogs = 'Internal and reached only by the BigBlueButton hosts\' office conversion: an access log would hold the hosts\' addresses and one path, /cool/convert-to/pdf.';
    nagAcknowledge(this.loadBalancer, 'AwsSolutions-ELB2', noLogs);
    checkovSkip(this.loadBalancer, 'CKV_AWS_91', noLogs);

    const zone = route53.PublicHostedZone.fromPublicHostedZoneAttributes(this, 'Zone', { hostedZoneId: config.hostedZoneId, zoneName: config.domain });
    const certificate = new acm.Certificate(this, 'Certificate', { domainName: name, validation: acm.CertificateValidation.fromDns(zone) });
    this.loadBalancer.addListener('Https', {
      protocol: elbv2.ApplicationProtocol.HTTPS,
      port: PORTS.https,
      open: false,
      certificates: [elbv2.ListenerCertificate.fromCertificateManager(certificate)],
      sslPolicy: TLS_POLICY,
      defaultAction: elbv2.ListenerAction.forward([new elbv2.ApplicationTargetGroup(this, 'TargetGroup', {
        vpc: network.vpc,
        targetType: elbv2.TargetType.IP,
        protocol: elbv2.ApplicationProtocol.HTTP,
        port: PORTS.collabora,
        targets: [this.service.loadBalancerTarget({ containerName: 'collabora', containerPort: PORTS.collabora })],
        deregistrationDelay: Duration.seconds(30),
        healthCheck: {
          path: COLLABORA_HEALTH_PATH,
          protocol: elbv2.Protocol.HTTP,
          healthyHttpCodes: '200',
          interval: Duration.seconds(30),
          timeout: Duration.seconds(10),
          healthyThresholdCount: 2,
          unhealthyThresholdCount: 3,
        },
      })]),
    });

    // Split horizon as in the Frontend stack: the name exists only inside the VPC; outside only the certificate's
    // validation record is public.
    const privateZone = new route53.PrivateHostedZone(this, 'PrivateZone', {
      zoneName: name,
      vpc: network.vpc,
      comment: `${PROJECT_TAG}: ${name} inside the VPC, to the Collabora load balancer`,
    });
    new route53.ARecord(this, 'PrivateRecord', {
      zone: privateZone,
      recordName: `${name}.`,
      target: route53.RecordTarget.fromAlias(new targets.LoadBalancerTarget(this.loadBalancer)),
    });
  }
}
