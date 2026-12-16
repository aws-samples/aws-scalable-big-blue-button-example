# The Network layer, the counterpart of the CDK stack Bbb-<stage>-Network (cdk/lib/network-stack.ts):
# a VPC in two named Availability Zones, per zone one public subnet (no public IPv4 by default) and one isolated
# subnet without a route out, no NAT gateway, one S3 gateway endpoint (with platform eks and TURN hosts also a Secrets
# Manager interface endpoint), and the security groups with their rules.
# Every value comes from the configuration or from the constants of network-stack.ts below; tools/parity-check.mjs
# compares the plan with the synthesized CDK template.

locals {
  # AVAILABILITY_ZONES of network-stack.ts: named, never looked up (no data source), as eu-central-1 is the only region.
  availability_zones = ["eu-central-1a", "eu-central-1b"]

  # PORTS of network-stack.ts.
  ports = {
    http           = 80
    https          = 443
    scaleliteNginx = 80
    app            = 3000
    bbbHost        = 8443
    mediaFrom      = 16384
    mediaTo        = 32768
    turn           = 3478
    postgres       = 5432
    valkey         = 6379
    nfs            = 2049
    smtp           = 587
    collabora      = 9980
  }

  cidrs     = var.config.allowedIngressCidrs
  recording = var.recording_services
  # recordingOffHost() of cdk/lib/config.ts (landing S1-06c): the recording worker and the hand-off files function.
  off_host = try(var.config.recording.offHost, false)
  turn     = var.config.turn.hosts > 0
  # collaboraOn() of cdk/lib/config.ts (landing S1-04): Collabora's load balancer and tasks.
  collabora = try(var.config.collabora.enabled, false)
  relay     = var.config.turn.relayPorts
  # OWN_HOSTS_MAX_ENTRIES of cdk/lib/config.ts when turn.ownHostsMaxEntries is absent (landing S1-05b).
  own_hosts_max_entries = try(var.config.turn.ownHostsMaxEntries, 32)
  # With 0.0.0.0/0 the rules per network already admit the hosts; the list then only bounds the TURN egress.
  narrowed = !contains(local.cidrs, "0.0.0.0/0")

  # The subnets as the CDK Vpc lays them out with cidrMask 24: the public ones first, then the isolated ones, in zone
  # order (10.20.0.0/24 and 10.20.1.0/24 public, 10.20.2.0/24 and 10.20.3.0/24 isolated for 10.20.0.0/16).
  newbits = 24 - tonumber(split("/", var.config.vpcCidr)[1])

  # The security groups and their descriptions (the GroupDescription of each CDK group; a new one replaces the group).
  groups = merge(
    {
      alb         = "Application Load Balancer"
      internalAlb = "Internal Application Load Balancer, reachable only from tasks and the probe"
      # The probe group's description predates its 8443 rule; it stays, as in network-stack.ts.
      probe      = "Scaler probe function: HTTPS to the internal ALB only"
      tasks      = "Greenlight and Scalelite tasks"
      bbbHost    = "BigBlueButton hosts"
      database   = "Aurora PostgreSQL"
      cache      = "Valkey"
      fileSystem = "EFS mount targets"
    },
    local.recording ? { recordingFiles = "Recording files function: NFS to EFS only" } : {},
    local.off_host ? {
      recordingWorker = "Recording worker tasks: HTTPS to ECR and CloudWatch Logs, NFS to EFS"
      handoffFiles    = "Hand-off files function: NFS to EFS only"
    } : {},
    local.collabora ? {
      collaboraLoadBalancer = "Collabora load balancer: HTTPS only from the BigBlueButton hosts"
      collabora             = "Collabora tasks: reached only from their load balancer"
    } : {},
    local.turn ? { turnLoadBalancer = "TURN Network Load Balancer", turnHost = "TURN hosts" } : {},
    local.eks ? {
      eksControlPlane = "EKS control plane: private Kubernetes API endpoint"
      eksApplier      = "Applier function: HTTPS to the Kubernetes API and to S3 only"
    } : {},
    local.secrets_endpoint ? { secretsManagerEndpoint = "Secrets Manager endpoint: HTTPS only from the Auto Mode nodes" } : {},
  )
  # Platform eks with TURN hosts (landing F13, PE2d-F3): the Secrets Manager interface endpoint of network-stack.ts.
  secrets_endpoint = local.eks && local.turn
  # Platform eks (landing E02): the control plane's own group, reached only from the groups of the Auto Mode nodes.
  eks = try(var.config.platform, "ecs") == "eks"
  # The kubelet of a Kubernetes node (KUBELET_PORT of network-stack.ts).
  kubelet = 10250
  # The webhook server of the CloudWatch operator (OPERATOR_WEBHOOK_PORT of network-stack.ts, landing F3).
  operator_webhook = 9443
  eks_nodes = local.eks ? merge(
    { bbbHost = "BigBlueButton", tasks = "Greenlight and Scalelite" },
    local.turn ? { turnHost = "TURN" } : {},
  ) : {}

  # The only rules that reach outside the VPC, one per entry of allowedIngressCidrs.
  cidr_ingress = concat(
    flatten([for c in local.cidrs : [
      { group = "alb", protocol = "tcp", from = local.ports.https, to = local.ports.https, cidr = c, description = "HTTPS from allowedIngressCidrs ${c}" },
      { group = "alb", protocol = "tcp", from = local.ports.http, to = local.ports.http, cidr = c, description = "HTTP from allowedIngressCidrs ${c}, only redirected to HTTPS" },
      { group = "bbbHost", protocol = "udp", from = local.ports.mediaFrom, to = local.ports.mediaTo, cidr = c, description = "WebRTC media from allowedIngressCidrs ${c}" },
    ]]),
    flatten([for c in(local.turn ? local.cidrs : []) : [
      { group = "turnLoadBalancer", protocol = "tcp", from = local.ports.https, to = local.ports.https, cidr = c, description = "TURN over TLS from allowedIngressCidrs ${c}" },
      { group = "turnLoadBalancer", protocol = "udp", from = local.ports.turn, to = local.ports.turn, cidr = c, description = "TURN over UDP from allowedIngressCidrs ${c}" },
      { group = "turnHost", protocol = "udp", from = local.relay.from, to = local.relay.to, cidr = c, description = "TURN relay ports from allowedIngressCidrs ${c}" },
    ]]),
  )

  # Group to group (CDK connections.allowTo): an egress rule on the source and an ingress rule on the target, both
  # with the same description. Only security groups are sources here, no address.
  links = concat(
    [
      { from = "alb", to = "tasks", protocol = "tcp", port = local.ports.app, description = "ALB to Greenlight and the Scalelite API" },
      { from = "alb", to = "tasks", protocol = "tcp", port = local.ports.scaleliteNginx, description = "ALB to Scalelite nginx (recording playback)" },
      { from = "alb", to = "bbbHost", protocol = "tcp", port = local.ports.bbbHost, description = "ALB to Caddy on the BigBlueButton hosts" },
      # The private path: through the internal ALB, never the public one.
      { from = "tasks", to = "internalAlb", protocol = "tcp", port = local.ports.https, description = "Greenlight and the Scalelite poller to the internal ALB" },
      { from = "probe", to = "internalAlb", protocol = "tcp", port = local.ports.https, description = "Scaler probe to the internal ALB" },
      # The hosts' calls to Greenlight under its public name (landing RC2A): only the Greenlight paths of modules/frontend.
      { from = "bbbHost", to = "internalAlb", protocol = "tcp", port = local.ports.https, description = "BigBlueButton hosts to the internal ALB (Greenlight callbacks)" },
      { from = "internalAlb", to = "tasks", protocol = "tcp", port = local.ports.scaleliteNginx, description = "Internal ALB to Scalelite nginx" },
      { from = "internalAlb", to = "tasks", protocol = "tcp", port = local.ports.app, description = "Internal ALB to Greenlight (callbacks)" },
      { from = "internalAlb", to = "bbbHost", protocol = "tcp", port = local.ports.bbbHost, description = "Internal ALB to Caddy on the BigBlueButton hosts" },
      # The probe's one exception: a host in Terminating:Wait, at its private address.
      { from = "probe", to = "bbbHost", protocol = "tcp", port = local.ports.bbbHost, description = "Scaler probe to Caddy on a BigBlueButton host in Terminating:Wait" },
      # Task to task (ECS Service Connect): Scalelite nginx to the API.
      { from = "tasks", to = "tasks", protocol = "tcp", port = local.ports.app, description = "Scalelite nginx to the Scalelite API (Service Connect)" },
      { from = "tasks", to = "database", protocol = "tcp", port = local.ports.postgres, description = "Tasks to Aurora PostgreSQL" },
      { from = "tasks", to = "cache", protocol = "tcp", port = local.ports.valkey, description = "Tasks to Valkey" },
      { from = "tasks", to = "fileSystem", protocol = "tcp", port = local.ports.nfs, description = "Tasks to EFS (recordings)" },
      { from = "bbbHost", to = "fileSystem", protocol = "tcp", port = local.ports.nfs, description = "BigBlueButton hosts to EFS (recording spool)" },
    ],
    # The recording files function's only rule, NFS to the mount targets.
    local.recording ? [{ from = "recordingFiles", to = "fileSystem", protocol = "tcp", port = local.ports.nfs, description = "Recording files function to EFS (unpublished recordings)" }] : [],
    local.off_host ? [
      { from = "recordingWorker", to = "fileSystem", protocol = "tcp", port = local.ports.nfs, description = "Recording worker to EFS (hand-off and spool)" },
      { from = "handoffFiles", to = "fileSystem", protocol = "tcp", port = local.ports.nfs, description = "Hand-off files function to EFS (hand-off)" },
    ] : [],
    # The office conversion: only the BigBlueButton hosts to its load balancer, only the load balancer to the tasks.
    local.collabora ? [
      { from = "bbbHost", to = "collaboraLoadBalancer", protocol = "tcp", port = local.ports.https, description = "BigBlueButton hosts to the Collabora load balancer (office conversion)" },
      { from = "collaboraLoadBalancer", to = "collabora", protocol = "tcp", port = local.ports.collabora, description = "Collabora load balancer to Collabora" },
    ] : [],
    local.turn ? [
      { from = "turnLoadBalancer", to = "turnHost", protocol = "tcp", port = local.ports.turn, description = "TURN load balancer to coturn: TLS ends at the NLB, TCP to coturn, and the health check" },
      { from = "turnLoadBalancer", to = "turnHost", protocol = "udp", port = local.ports.turn, description = "TURN load balancer to coturn: TURN over UDP" },
    ] : [],
    # Platform eks: the nodes to the private Kubernetes API, the control plane to their kubelets (logs, exec).
    flatten([for g, who in local.eks_nodes : [
      { from = g, to = "eksControlPlane", protocol = "tcp", port = local.ports.https, description = "${who} nodes to the Kubernetes API" },
      { from = "eksControlPlane", to = g, protocol = "tcp", port = local.kubelet, description = "EKS control plane to the kubelet of the ${who} nodes" },
    ]]),
    # Landing F3: the API server to the admission webhooks of the CloudWatch operator, which runs on the frontend nodes
    # only (cdk/test/fixtures/addon-webhooks.json).
    local.eks ? [{ from = "eksControlPlane", to = "tasks", protocol = "tcp", port = local.operator_webhook, description = "EKS control plane to the admission webhooks of the CloudWatch operator on the Greenlight and Scalelite nodes" }] : [],
    # The applier function (landing E04) to the private Kubernetes API.
    local.eks ? [{ from = "eksApplier", to = "eksControlPlane", protocol = "tcp", port = local.ports.https, description = "Applier function to the Kubernetes API" }] : [],
    # Landing F13: every Auto Mode node group to the Secrets Manager endpoint, whose private DNS name serves the whole VPC.
    [for g, who in(local.secrets_endpoint ? local.eks_nodes : {}) : { from = g, to = "secretsManagerEndpoint", protocol = "tcp", port = local.ports.https, description = "${who} nodes to the Secrets Manager endpoint" }],
  )

  # Out of the VPC: without a NAT gateway the tasks and hosts reach ECR, AWS APIs and the public ALB name over HTTPS.
  # "All UDP" is 0-65535, as CloudFormation writes it. The data groups (database, cache, fileSystem) get none.
  world_egress = concat(
    [
      { group = "tasks", protocol = "tcp", from = local.ports.https, to = local.ports.https, description = "HTTPS to AWS APIs, image registries and the ALB" },
      # SES publishes no prefix list for its SMTP endpoints; STARTTLS on 587 only, never plain port 25.
      { group = "tasks", protocol = "tcp", from = local.ports.smtp, to = local.ports.smtp, description = "SMTP with STARTTLS to Amazon SES (Greenlight mail)" },
      { group = "bbbHost", protocol = "tcp", from = local.ports.https, to = local.ports.https, description = "HTTPS to AWS APIs, image registries and the ALB" },
      # ICE connectivity checks and STUN go to whatever port a participant's browser offers.
      { group = "bbbHost", protocol = "udp", from = 0, to = 65535, description = "WebRTC media and STUN to participants" },
    ],
    local.turn ? [
      { group = "turnHost", protocol = "tcp", from = local.ports.https, to = local.ports.https, description = "HTTPS to AWS APIs and image registries" },
    ] : [],
    local.off_host ? [
      { group = "recordingWorker", protocol = "tcp", from = local.ports.https, to = local.ports.https, description = "HTTPS to ECR and CloudWatch Logs (no NAT gateway)" },
    ] : [],
    local.collabora ? [
      { group = "collabora", protocol = "tcp", from = local.ports.https, to = local.ports.https, description = "HTTPS to ECR and CloudWatch Logs (no NAT gateway)" },
    ] : [],
    # The applier function in the isolated subnets: its answer to CloudFormation in CDK; the subnets have no route out
    # but the S3 gateway endpoint, so this reaches S3 and the VPC's own addresses only (network-stack.ts).
    local.eks ? [
      { group = "eksApplier", protocol = "tcp", from = local.ports.https, to = local.ports.https, description = "HTTPS to the S3 gateway endpoint (the answer to CloudFormation); the isolated subnets have no other route out" },
    ] : [],
  )

  # The rules that name the prefix list of own hosts (landing S1-05b), only with TURN hosts. The TURN hosts' only UDP
  # way out: relayed media to the own BigBlueButton hosts' media ports, so coturn is no open relay into the internet
  # (answers to the participants leave as answers; the Amazon DNS server is not filtered). With a narrowed
  # allowedIngressCidrs the relay passes through the list in both directions.
  own_hosts_egress = local.turn ? [
    { group = "turnHost", protocol = "udp", from = local.ports.mediaFrom, to = local.ports.mediaTo, description = "Relayed media to the own BigBlueButton hosts (prefix list bbb-${var.config.stage}-own-hosts)" },
  ] : []
  own_hosts_ingress = local.turn && local.narrowed ? [
    { group = "turnHost", protocol = "udp", from = local.relay.from, to = local.relay.to, description = "TURN relay ports from the own hosts (prefix list bbb-${var.config.stage}-own-hosts)" },
    { group = "bbbHost", protocol = "udp", from = local.ports.mediaFrom, to = local.ports.mediaTo, description = "Relayed WebRTC media from the TURN hosts (prefix list bbb-${var.config.stage}-own-hosts)" },
  ] : []
}

# The stage's own host addresses (landing S1-05b): created empty, the scaler keeps it at the public IPv4 of the running
# BigBlueButton and TURN hosts (automation src/prefix-list.ts). Terraform never writes an entry: entry is a set of the
# resource, and without ignore_changes every apply would remove what the scaler put in. A rule that names the list
# counts with max_entries against the group's rule quota (cdk/README.md, TURN).
resource "aws_ec2_managed_prefix_list" "own_hosts" {
  name           = "bbb-${var.config.stage}-own-hosts"
  address_family = "IPv4"
  max_entries    = local.own_hosts_max_entries

  lifecycle {
    ignore_changes = [entry]
  }
}

resource "aws_vpc" "this" {
  #checkov:skip=CKV2_AWS_11:The flow log is aws_flow_log.this in modules/data (all traffic, into a log group under the stage key), as the CDK app has it in the Data stack; checkov does not follow the VPC id across modules.
  #checkov:skip=CKV2_AWS_12:The default security group keeps AWS's rules (ingress only from itself) as in the CDK stack (restrictDefaultSecurityGroup false); nothing of the stage uses it.
  cidr_block       = var.config.vpcCidr
  instance_tenancy = "default"
  # DNS support and host names: without both, the VPC ignores the private zones of the Frontend layer.
  enable_dns_support   = true
  enable_dns_hostnames = true
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
}

# Nothing gets a public IPv4 by default; the launch template and the Fargate services ask for one.
resource "aws_subnet" "public" {
  count                   = length(local.availability_zones)
  vpc_id                  = aws_vpc.this.id
  availability_zone       = local.availability_zones[count.index]
  cidr_block              = cidrsubnet(var.config.vpcCidr, local.newbits, count.index)
  map_public_ip_on_launch = false
}

# vpcBlockPublicAccessExclusion (absent: false), as in network-stack.ts: one VPC Block Public Access exclusion per
# public subnet, so that the subnets reach the internet gateway in an account whose Block Public Access blocks it;
# never one for the isolated subnets or the VPC.
resource "aws_vpc_block_public_access_exclusion" "public" {
  count                           = try(var.config.vpcBlockPublicAccessExclusion, false) ? length(local.availability_zones) : 0
  subnet_id                       = aws_subnet.public[count.index].id
  internet_gateway_exclusion_mode = "allow-bidirectional"
}

resource "aws_subnet" "isolated" {
  count                   = length(local.availability_zones)
  vpc_id                  = aws_vpc.this.id
  availability_zone       = local.availability_zones[count.index]
  cidr_block              = cidrsubnet(var.config.vpcCidr, local.newbits, length(local.availability_zones) + count.index)
  map_public_ip_on_launch = false
}

# One route table per subnet, as the CDK Vpc builds them. Only the public ones route out, to the internet gateway.
resource "aws_route_table" "public" {
  count  = length(local.availability_zones)
  vpc_id = aws_vpc.this.id
}

resource "aws_route" "public_default" {
  count                  = length(local.availability_zones)
  route_table_id         = aws_route_table.public[count.index].id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.this.id
}

resource "aws_route_table_association" "public" {
  count          = length(local.availability_zones)
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public[count.index].id
}

resource "aws_route_table" "isolated" {
  count  = length(local.availability_zones)
  vpc_id = aws_vpc.this.id
}

resource "aws_route_table_association" "isolated" {
  count          = length(local.availability_zones)
  subnet_id      = aws_subnet.isolated[count.index].id
  route_table_id = aws_route_table.isolated[count.index].id
}

# The S3 gateway endpoint in every route table (no NAT gateway).
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.this.id
  service_name      = "com.amazonaws.${var.config.region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = concat(aws_route_table.public[*].id, aws_route_table.isolated[*].id)
}

# Platform eks with TURN hosts (landing F13, stage proof PE2d, finding F3), as in network-stack.ts: the NodeClass bbb-turn
# has snatPolicy Disabled, so the Secrets Store provider pod of a TURN node (not in the host network) reaches Secrets
# Manager only inside the VPC. The private DNS name serves the whole VPC, so every Auto Mode node group may reach the
# endpoint (local.links) and nothing else may; the policy allows the two reads of the pod roles on this account's
# secrets in this region, by principals of this account.
resource "aws_vpc_endpoint" "secrets_manager" {
  count               = local.secrets_endpoint ? 1 : 0
  vpc_id              = aws_vpc.this.id
  service_name        = "com.amazonaws.${var.config.region}.secretsmanager"
  vpc_endpoint_type   = "Interface"
  private_dns_enabled = true
  subnet_ids          = aws_subnet.public[*].id
  security_group_ids  = [aws_security_group.this["secretsManagerEndpoint"].id]
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { AWS = "arn:aws:iam::${var.config.account}:root" }
      Action    = ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"]
      Resource  = "arn:aws:secretsmanager:${var.config.region}:${var.config.account}:secret:*"
    }]
  })
}

# No group allows all outbound traffic. Terraform removes the rule AWS adds to a new group, so a group without an egress
# rule below has no way out; the CDK template writes the same as its placeholder rule "Disallow all traffic".
# The default security group of the VPC keeps AWS's rules, as in the CDK stack (restrictDefaultSecurityGroup false);
# nothing of the stage uses it.
resource "aws_security_group" "this" {
  #checkov:skip=CKV2_AWS_5:Each group is attached in the layer that creates its resource (Data here, Frontend, Media and Scaler later); the network layer alone has nothing to attach them to.
  for_each    = local.groups
  vpc_id      = aws_vpc.this.id
  name_prefix = "bbb-${var.config.stage}-${each.key}-"
  description = each.value

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "cidr" {
  for_each          = { for r in local.cidr_ingress : "${r.group} ${r.protocol} ${r.from}-${r.to} ${r.cidr}" => r }
  security_group_id = aws_security_group.this[each.value.group].id
  ip_protocol       = each.value.protocol
  from_port         = each.value.from
  to_port           = each.value.to
  cidr_ipv4         = each.value.cidr
  description       = each.value.description
}

resource "aws_vpc_security_group_ingress_rule" "link" {
  for_each                     = { for l in local.links : "${l.to} ${l.protocol} ${l.port} from ${l.from}" => l }
  security_group_id            = aws_security_group.this[each.value.to].id
  referenced_security_group_id = aws_security_group.this[each.value.from].id
  ip_protocol                  = each.value.protocol
  from_port                    = each.value.port
  to_port                      = each.value.port
  description                  = each.value.description
}

resource "aws_vpc_security_group_egress_rule" "link" {
  for_each                     = { for l in local.links : "${l.from} ${l.protocol} ${l.port} to ${l.to}" => l }
  security_group_id            = aws_security_group.this[each.value.from].id
  referenced_security_group_id = aws_security_group.this[each.value.to].id
  ip_protocol                  = each.value.protocol
  from_port                    = each.value.port
  to_port                      = each.value.port
  description                  = each.value.description
}

resource "aws_vpc_security_group_egress_rule" "world" {
  for_each          = { for r in local.world_egress : "${r.group} ${r.protocol} ${r.from}-${r.to}" => r }
  security_group_id = aws_security_group.this[each.value.group].id
  ip_protocol       = each.value.protocol
  from_port         = each.value.from
  to_port           = each.value.to
  cidr_ipv4         = "0.0.0.0/0"
  description       = each.value.description
}

resource "aws_vpc_security_group_ingress_rule" "own_hosts" {
  for_each          = { for r in local.own_hosts_ingress : "${r.group} ${r.protocol} ${r.from}-${r.to}" => r }
  security_group_id = aws_security_group.this[each.value.group].id
  ip_protocol       = each.value.protocol
  from_port         = each.value.from
  to_port           = each.value.to
  prefix_list_id    = aws_ec2_managed_prefix_list.own_hosts.id
  description       = each.value.description
}

resource "aws_vpc_security_group_egress_rule" "own_hosts" {
  for_each          = { for r in local.own_hosts_egress : "${r.group} ${r.protocol} ${r.from}-${r.to}" => r }
  security_group_id = aws_security_group.this[each.value.group].id
  ip_protocol       = each.value.protocol
  from_port         = each.value.from
  to_port           = each.value.to
  prefix_list_id    = aws_ec2_managed_prefix_list.own_hosts.id
  description       = each.value.description
}
