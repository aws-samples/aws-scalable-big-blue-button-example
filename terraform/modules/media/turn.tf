# TURN (cdk/lib/turn-service.ts): an internet-facing Network Load Balancer at
# <turn.label>.<domain> with TURN over TLS on 443 (ACM certificate, TLS 1.2 or 1.3) and TURN over UDP on 3478, both to
# coturn on 3478; turn.hosts EC2 hosts in the one ECS cluster, each with a public IPv4 for the relay ports, and one
# coturn daemon task per host in host network mode. Every rule of both security groups stays in modules/network: only
# allowedIngressCidrs reach the load balancer and the relay ports.
# Platform eks (landing E08, EksTurnService of turn-service.ts): the same load balancer, listeners, certificate and name,
# target groups of type ip; in place of the hosts and the ECS service the objects of modules/media/k8s-turn through the
# Cluster layer's applier, and a Pod Identity role that reads the TURN secret (turn-eks.tf).

locals {
  turn     = var.config.turn.hosts > 0 ? 1 : 0
  turn_eks = local.turn == 1 && local.eks
  # The hosts, the coturn task and their roles: platform ecs only.
  turn_ecs  = local.turn_eks ? 0 : local.turn
  turn_name = "${var.config.turn.label}.${var.config.domain}"
  turn_tags = { "bbb:role" = "turn" }

  # Peers coturn never relays to (deniedPeers() of turn-service.ts): RFC 6890 special-purpose ranges and the VPC, as
  # "first-last" ranges, then the IPv6 ranges. distinct() keeps the first of each, as CDK's Set does.
  denied_ipv4 = [
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24",
    "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4",
    "240.0.0.0/4", var.config.vpcCidr,
  ]
  denied_ipv6 = [
    # A single address: coturn 4.18 matches the range "::-::1" against every IPv4 peer.
    "::1",
    "::ffff:0.0.0.0-::ffff:255.255.255.255",
    "64:ff9b::-64:ff9b::ffff:ffff",
    "fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
  ]
  denied_peers = concat(distinct([for c in local.denied_ipv4 : "${cidrhost(c, 0)}-${cidrhost(c, -1)}"]), local.denied_ipv6)

  # coturnArguments(): a list without a shell, after COTURN_START's --external-ip; the image's entry point evaluates
  # $TURN_SECRET.
  coturn_arguments = concat([
    "--log-file=stdout",
    "--listening-port=${local.ports.turn}",
    "--min-port=${var.config.turn.relayPorts.from}",
    "--max-port=${var.config.turn.relayPorts.to}",
    "--use-auth-secret",
    "--static-auth-secret=$TURN_SECRET",
    "--realm=${local.turn_name}",
    "--fingerprint",
    "--no-tls",
    "--no-tcp-relay",
    "--no-multicast-peers",
  ], [for r in local.denied_peers : "--denied-peer-ip=${r}"])

  # PUBLIC_IPV4_FROM_METADATA of cdk/lib/bbb-slot-generation.ts: $ip from IMDSv2 (busybox nc for the token PUT, wget for
  # the address), shared by coturn_start and livekit_start (slots.tf).
  public_ipv4_from_metadata = chomp(<<-EOT
    token=$(printf 'PUT /latest/api/token HTTP/1.0\r\nHost: 169.254.169.254\r\nX-aws-ec2-metadata-token-ttl-seconds: 60\r\n\r\n' | nc -w 5 169.254.169.254 80 | tail -n 1)
    ip=$(wget -q -T 5 -O - --header "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/public-ipv4)
    EOT
  )
  # COTURN_START of cdk/lib/turn-service.ts: the public IPv4 from IMDSv2, no start without it,
  # then the image's entry point. A heredoc, so that its backslashes stay as they are; no literal $${ in it.
  coturn_start = chomp(<<-EOT
    ${local.public_ipv4_from_metadata}
    if [[ ! $ip =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then echo "coturn: no public IPv4 from the instance metadata (IMDSv2), not starting" >&2; exit 1; fi
    exec docker-entrypoint.sh "--external-ip=$ip" "$@"
    EOT
  )

  # COTURN_ENTRY_POINT: the ECS container's entry point and, on platform eks, the pod's command.
  coturn_entry_point = ["/bin/bash", "-c", local.coturn_start, "coturn"]

  turn_secret_arn = var.data.secret_arns["turnSharedSecret"]
  turn_repository = var.registry.repository_arns["coturn"]
  turn_host_tags  = merge({ project = "scalable-bigbluebutton", stage = local.stage, owner = var.config.tags.owner }, local.turn_tags)

  # TURN_DRAIN_SECONDS, TURN_HEALTH_GRACE_SECONDS, TURN_REFRESH_WARMUP_SECONDS and turnMinHealthyPercent() of
  # turn-service.ts: a leaving host keeps its relayed calls 300 s; ELB health counts 300 s after boot; an instance refresh
  # waits 180 s after a new host is in service; ECS keeps hosts - 1 coturn tasks running in a deployment (0 with one host).
  turn_drain_seconds   = 300
  turn_health_grace    = 300
  turn_refresh_warmup  = 180
  turn_min_healthy_pct = var.config.turn.hosts >= 2 ? floor(100 * (var.config.turn.hosts - 1) / var.config.turn.hosts) : 0

  # The cloud-config of a TURN host: the same file the CDK app fills (assets/turn/cloud-config.yaml), one value; with
  # hostMetrics the CloudWatch agent's part after it (main.tf).
  turn_cloud_config = "${templatefile("${path.module}/../../../assets/turn/cloud-config.yaml", { cluster = coalesce(var.cluster.cluster_name, "none") })}${local.host_metrics_part}"
}

# The hosts' role: the ECS agent only (with hostMetrics also the CloudWatch agent); Session Manager only with debugAccess.
resource "aws_iam_role" "turn_instance" {
  count              = local.turn_ecs
  name_prefix        = "bbb-${local.stage}-turn-host-"
  description        = "scalable-bigbluebutton ${local.stage}: TURN hosts (${local.instance_role_rights})"
  assume_role_policy = local.ec2_trust
  tags               = local.turn_tags
}

resource "aws_iam_role_policy" "turn_instance" {
  count  = local.turn_ecs
  name   = "ecs-agent"
  role   = aws_iam_role.turn_instance[0].id
  policy = local.ecs_agent_policy
}

# hostMetrics: the CloudWatch agent's one right.
resource "aws_iam_role_policy" "turn_instance_host_metrics" {
  count  = local.host_metrics ? local.turn_ecs : 0
  name   = "host-metrics"
  role   = aws_iam_role.turn_instance[0].id
  policy = local.host_metrics_policy
}

resource "aws_iam_role_policy_attachment" "turn_instance_ssm" {
  count      = var.config.debugAccess ? local.turn_ecs : 0
  role       = aws_iam_role.turn_instance[0].name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "turn" {
  count       = local.turn_ecs
  name_prefix = "bbb-${local.stage}-turn-"
  role        = aws_iam_role.turn_instance[0].name
}

# ECS AMI, IMDSv2 only, encrypted gp3 root, a public IPv4 for the relay ports, our cloud-config.
resource "aws_launch_template" "turn" {
  #checkov:skip=CKV_AWS_88:coturn relays media on its own public IPv4 (the relay ports); the security group admits TURN only from the NLB and the relay ports only from allowedIngressCidrs.
  count         = local.turn_ecs
  name_prefix   = "bbb-${local.stage}-turn-"
  image_id      = local.ecs_ami
  instance_type = var.config.turn.instanceType

  iam_instance_profile {
    arn = aws_iam_instance_profile.turn[0].arn
  }

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = 30
      volume_type           = "gp3"
      encrypted             = "true"
      delete_on_termination = "true"
    }
  }

  network_interfaces {
    device_index                = 0
    associate_public_ip_address = "true"
    security_groups             = [var.network.security_group_ids["turnHost"]]
    delete_on_termination       = "true"
  }

  user_data = base64gzip(local.turn_cloud_config)

  dynamic "tag_specifications" {
    for_each = ["instance", "volume"]
    content {
      resource_type = tag_specifications.value
      tags          = local.turn_host_tags
    }
  }

  lifecycle {
    precondition {
      condition     = startswith(local.turn_cloud_config, "#cloud-config\n")
      error_message = "assets/turn/cloud-config.yaml must start with #cloud-config"
    }
  }
}

# TLS 443 and UDP 3478, only from allowedIngressCidrs (its security group), cross-zone so that one host serves both zones.
resource "aws_lb" "turn" {
  #checkov:skip=CKV_AWS_91:TURN connection logs hold the IP address of every participant who relays, and the deployment keeps no unnecessary personal data; coturn logs to CloudWatch with logRetentionDays.
  #checkov:skip=CKV_AWS_150:Deletion protection follows retainData, as in the CDK stack: a sandbox stage must tear down.
  count                            = local.turn
  load_balancer_type               = "network"
  internal                         = false
  ip_address_type                  = "ipv4"
  security_groups                  = [var.network.security_group_ids["turnLoadBalancer"]]
  subnets                          = var.network.public_subnet_ids
  enable_cross_zone_load_balancing = true
  enable_deletion_protection       = var.config.retainData
  tags                             = local.turn_tags
}

# coturn answers TCP on its listening port; the UDP target group takes a TCP check as well.
resource "aws_lb_target_group" "turn" {
  for_each             = local.turn == 1 ? { tcp = "TCP", udp = "UDP" } : {}
  vpc_id               = var.network.vpc_id
  target_type          = local.turn_eks ? "ip" : "instance"
  protocol             = each.value
  port                 = local.ports.turn
  deregistration_delay = tostring(local.turn_drain_seconds)
  # Platform eks: the tag the TargetGroupBinding asks for, and the client's address on TCP as an instance target group keeps it.
  preserve_client_ip = local.turn_eks && each.key == "tcp" ? "true" : null
  tags               = local.turn_eks ? merge(local.turn_tags, { "eks:eks-cluster-name" = try(var.cluster.eks.cluster_name, "") }) : local.turn_tags

  health_check {
    protocol            = "TCP"
    port                = tostring(local.ports.turn)
    interval            = 10
    healthy_threshold   = 2
    unhealthy_threshold = 2
  }
}

# The TLS certificate of the TURN name: ACM, DNS-validated in the zone of the config. CloudFormation writes the
# validation record itself (DomainValidationOptions with the zone); Terraform writes it and waits for the validation.
resource "aws_acm_certificate" "turn" {
  count             = local.turn
  domain_name       = local.turn_name
  validation_method = "DNS"
  # The tag CDK puts on every certificate (its construct path), so that both name it the same in the console.
  tags = merge(local.turn_tags, { Name = "Bbb-${local.stage}-Media/Turn/Certificate" })

  # A replacement (a new turn.label or domain) comes first and the listener moves to it, as CloudFormation replaces.
  lifecycle {
    create_before_destroy = true
  }
}

# TTL 300 and kept on teardown, as CloudFormation leaves it (modules/frontend/main.tf, certificate_validation).
resource "aws_route53_record" "turn_validation" {
  count           = local.turn
  zone_id         = var.config.hostedZoneId
  name            = tolist(aws_acm_certificate.turn[0].domain_validation_options)[0].resource_record_name
  type            = tolist(aws_acm_certificate.turn[0].domain_validation_options)[0].resource_record_type
  records         = [tolist(aws_acm_certificate.turn[0].domain_validation_options)[0].resource_record_value]
  ttl             = 300
  allow_overwrite = true

  lifecycle {
    destroy = false
  }
}

resource "aws_acm_certificate_validation" "turn" {
  count                   = local.turn
  certificate_arn         = aws_acm_certificate.turn[0].arn
  validation_record_fqdns = [aws_route53_record.turn_validation[0].fqdn]
}

resource "aws_lb_listener" "turn_tls" {
  count             = local.turn
  load_balancer_arn = aws_lb.turn[0].arn
  port              = local.ports.https
  protocol          = "TLS"
  certificate_arn   = aws_acm_certificate_validation.turn[0].certificate_arn
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.turn["tcp"].arn
  }
}

resource "aws_lb_listener" "turn_udp" {
  count             = local.turn
  load_balancer_arn = aws_lb.turn[0].arn
  port              = local.ports.turn
  protocol          = "UDP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.turn["udp"].arn
  }
}

resource "aws_route53_record" "turn" {
  count   = local.turn
  zone_id = var.config.hostedZoneId
  name    = local.turn_name
  type    = "A"

  alias {
    name                   = "dualstack.${aws_lb.turn[0].dns_name}"
    zone_id                = aws_lb.turn[0].zone_id
    evaluate_target_health = false
  }
}

# turn.hosts hosts in both zones and room for one more, which an instance refresh launches before it removes an old
# host. No desired capacity: AWS takes the minimum. ELB health: a host whose coturn stops answering on 3478 is replaced.
# A new launch template version starts an instance refresh: one host at a time, the new one healthy and warmed up before
# an old one drains. Unlike CloudFormation, apply does not wait for the refresh (or, without a creation policy, for the
# instances); terraform/README.md says how to follow it.
resource "aws_autoscaling_group" "turn" {
  count = local.turn_ecs
  # Desired = minimum = turn.hosts, as in CDK (landing RC3, finding D12): a lower turn.hosts removes hosts (each drains
  # at the NLB first); nothing else sets this group's capacity.
  min_size                  = var.config.turn.hosts
  max_size                  = var.config.turn.hosts + 1
  desired_capacity          = var.config.turn.hosts
  vpc_zone_identifier       = var.network.public_subnet_ids
  health_check_type         = "ELB"
  health_check_grace_period = local.turn_health_grace
  target_group_arns         = [aws_lb_target_group.turn["tcp"].arn, aws_lb_target_group.turn["udp"].arn]
  wait_for_capacity_timeout = "0"
  # As in CDK: no scale-in protection.
  protect_from_scale_in = false
  # The alarm media-turn-targets compares the healthy hosts with the desired capacity (landing RC5, D14).
  metrics_granularity = "1Minute"
  enabled_metrics     = ["GroupDesiredCapacity"]

  launch_template {
    id      = aws_launch_template.turn[0].id
    version = aws_launch_template.turn[0].latest_version
  }

  instance_refresh {
    strategy = "Rolling"
    preferences {
      min_healthy_percentage = 100
      max_healthy_percentage = 100
      instance_warmup        = tostring(local.turn_refresh_warmup)
      skip_matching          = true
    }
  }

  # default_tags do not reach an Auto Scaling group: its tags are set here and go to the instances it launches.
  dynamic "tag" {
    for_each = local.turn_host_tags
    content {
      key                 = tag.key
      value               = tag.value
      propagate_at_launch = true
    }
  }
}

resource "aws_cloudwatch_log_group" "turn" {
  count             = local.turn_ecs
  name              = "/bbb/${local.stage}/turn"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.data.key_arn
  skip_destroy      = var.config.retainData
  tags              = local.turn_tags
}

# The execution role pulls only coturn and reads only the TURN secret (ClusterStack.executionRole() and ecsSecret()):
# kms:Decrypt on the stage key only through Secrets Manager and only for that secret.
resource "aws_iam_role" "turn_execution" {
  count              = local.turn_ecs
  name_prefix        = "bbb-${local.stage}-turn-e-"
  description        = "scalable-bigbluebutton ${local.stage}: ECS task execution role (coturn)"
  assume_role_policy = local.task_trust
  tags               = local.turn_tags
}

resource "aws_iam_role_policy" "turn_execution" {
  count = local.turn_ecs
  name  = "execution"
  role  = aws_iam_role.turn_execution[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      local.turn_repository == null ? [] : [
        { Effect = "Allow", Action = var.registry.pull.repository_actions, Resource = local.turn_repository },
        { Effect = "Allow", Action = var.registry.pull.authorization_actions, Resource = "*" },
      ],
      [
        { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.turn[0].arn}:*" },
        # CloudWatch Logs asks KMS with the writer's identity too.
        {
          Effect    = "Allow"
          Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
          Resource  = var.data.key_arn
          Condition = { StringEquals = { "kms:ViaService" = "logs.${local.region}.amazonaws.com" } }
        },
        {
          Effect   = "Allow"
          Action   = "kms:Decrypt"
          Resource = var.data.key_arn
          Condition = { StringEquals = {
            "kms:ViaService"                  = "secretsmanager.${local.region}.amazonaws.com"
            "kms:EncryptionContext:SecretARN" = [local.turn_secret_arn]
          } }
        },
        { Effect = "Allow", Action = ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"], Resource = local.turn_secret_arn },
      ],
    )
  })
}

# coturn calls no AWS API: a task role without any right (ECS Exec's channel only with debugAccess).
resource "aws_iam_role" "turn_task" {
  count              = local.turn_ecs
  name_prefix        = "bbb-${local.stage}-turn-t-"
  description        = "scalable-bigbluebutton ${local.stage}: coturn tasks (no rights)"
  assume_role_policy = local.task_trust
  tags               = local.turn_tags
}

resource "aws_iam_role_policy" "turn_task" {
  count  = var.config.debugAccess ? local.turn_ecs : 0
  name   = "execute-command"
  role   = aws_iam_role.turn_task[0].id
  policy = jsonencode({ Version = "2012-10-17", Statement = local.exec_statements })
}

resource "aws_ecs_task_definition" "turn" {
  count                    = local.turn_ecs
  family                   = "bbb-${local.stage}-turn"
  network_mode             = "host"
  requires_compatibilities = ["EC2"]
  execution_role_arn       = aws_iam_role.turn_execution[0].arn
  task_role_arn            = aws_iam_role.turn_task[0].arn
  tags                     = local.turn_tags
  container_definitions = jsonencode([{
    name              = "coturn"
    image             = var.registry.images["coturn"]
    memoryReservation = 256
    essential         = true
    restartPolicy     = { enabled = true, restartAttemptPeriod = 60 }
    entryPoint        = local.coturn_entry_point
    command           = local.coturn_arguments
    secrets           = [{ name = "TURN_SECRET", valueFrom = local.turn_secret_arn }]
    # ECS returns these lists, empty, for every container; written out so that a plan after the apply is empty.
    environment    = []
    mountPoints    = []
    portMappings   = []
    systemControls = []
    volumesFrom    = []
    # The image runs as nobody; turnserver carries the file capability to bind low ports, which an exec fails without.
    readonlyRootFilesystem = true
    linuxParameters = {
      initProcessEnabled = true
      capabilities       = { add = ["NET_BIND_SERVICE"], drop = ["ALL"] }
      tmpfs              = [{ containerPath = "/var/lib/coturn", size = 64 }]
    }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.turn[0].name
        "awslogs-stream-prefix" = "coturn"
        mode                    = local.log_mode.mode
        "max-buffer-size"       = local.log_mode["max-buffer-size"]
        "awslogs-region"        = local.region
      }
    }
  }])
}

# One coturn task per TURN host; a new revision restarts coturn host by host (turn_min_healthy_pct).
resource "aws_ecs_service" "turn" {
  count                              = local.turn_ecs
  name                               = "bbb-${local.stage}-turn"
  cluster                            = var.cluster.cluster_arn
  task_definition                    = aws_ecs_task_definition.turn[0].arn
  launch_type                        = "EC2"
  scheduling_strategy                = "DAEMON"
  deployment_minimum_healthy_percent = local.turn_min_healthy_pct
  deployment_maximum_percent         = 100
  enable_execute_command             = var.config.debugAccess
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"
  tags                               = local.turn_tags

  placement_constraints {
    type       = "memberOf"
    expression = "attribute:bbb-role == turn"
  }

  depends_on = [aws_iam_role.turn_task]
}
