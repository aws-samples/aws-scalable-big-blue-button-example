# The office conversion (CollaboraService of cdk/lib/collabora-service.ts, landing S1-04), only with collabora.enabled:
# collabora/code of images.lock.json by digest as a Fargate service of collabora.desiredCount tasks (1 vCPU, 2 GiB), behind
# an internal ALB in the isolated subnets with TLS (ACM certificate of collabora.<domain>, DNS-validated in the public
# zone) and a private zone of that name in the VPC. Only the BigBlueButton hosts reach the load balancer, only the load
# balancer reaches the tasks (modules/network). bbb-web on the hosts calls it with its own conversion (local.office_convert
# of slots.tf), which checks the certificate.

locals {
  collabora = try(var.config.collabora.enabled, false)
  # Platform eks has no office conversion service yet (landing E09); its slots still name its URL.
  co              = local.collabora && !local.eks ? 1 : 0
  collabora_count = try(var.config.collabora.desiredCount, 1)
  collabora_name  = "collabora.${var.config.domain}"
  # COLLABORA_ENVIRONMENT of collabora-service.ts: plain HTTP behind the load balancer that ends TLS, no certificate of
  # its own, no admin console, no update check. Keys in the order jsonencode writes them.
  collabora_environment = {
    DONT_GEN_SSL_CERT = "1"
    extra_params      = "--o:ssl.enable=false --o:ssl.termination=true --o:admin_console.enable=false --o:fetch_update_check=0"
  }
  collabora_repos = local.collabora ? compact([var.registry.repository_arns["collabora"]]) : []
}

resource "aws_cloudwatch_log_group" "collabora" {
  count             = local.co
  name              = "/bbb/${local.stage}/collabora"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.data.key_arn
  skip_destroy      = var.config.retainData
}

# Collabora calls no AWS API: a task role without any right.
resource "aws_iam_role" "collabora_task" {
  count              = local.co
  name_prefix        = "bbb-${local.stage}-collabora-t-"
  description        = "scalable-bigbluebutton ${local.stage}: collabora task role"
  assume_role_policy = local.task_trust
}

resource "aws_iam_role" "collabora_execution" {
  count              = local.co
  name_prefix        = "bbb-${local.stage}-collabora-x-"
  description        = "scalable-bigbluebutton ${local.stage}: ECS task execution role (collabora)"
  assume_role_policy = local.task_trust
}

resource "aws_iam_role_policy" "collabora_execution" {
  count = local.co
  name  = "execution"
  role  = aws_iam_role.collabora_execution[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      slice([
        { Effect = "Allow", Action = var.registry.pull.repository_actions, Resource = local.collabora_repos },
        { Effect = "Allow", Action = var.registry.pull.authorization_actions, Resource = "*" },
      ], 0, length(local.collabora_repos) == 0 ? 0 : 2),
      [
        { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.collabora[0].arn}:*" },
        local.log_key_statement,
      ],
    )
  })
}

resource "aws_ecs_task_definition" "collabora" {
  #checkov:skip=CKV_AWS_336:coolwsd writes a jail per document below /opt/cool/child-roots and its cache below /opt/cool/cache in the image's own filesystem; Collabora calls no AWS API and its group admits only its load balancer.
  count                    = local.co
  family                   = "bbb-${local.stage}-collabora"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = "1024"
  memory                   = "2048"
  execution_role_arn       = aws_iam_role.collabora_execution[0].arn
  task_role_arn            = aws_iam_role.collabora_task[0].arn
  container_definitions = jsonencode([{
    name        = "collabora"
    image       = var.registry.images["collabora"]
    essential   = true
    environment = [for k, v in local.collabora_environment : { name = k, value = v }]
    logConfiguration = {
      logDriver = "awslogs"
      options   = merge({ "awslogs-group" = aws_cloudwatch_log_group.collabora[0].name, "awslogs-stream-prefix" = "collabora", "awslogs-region" = local.region }, local.log_mode)
    }
    linuxParameters = { initProcessEnabled = true }
    mountPoints     = []
    portMappings    = [{ containerPort = local.ports.collabora, protocol = "tcp" }]
    systemControls  = []
    volumesFrom     = []
  }])

  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }
}

resource "aws_lb" "collabora" {
  #checkov:skip=CKV_AWS_91:Internal and reached only by the BigBlueButton hosts' office conversion: an access log would hold the hosts' addresses and one path, /cool/convert-to/pdf.
  #checkov:skip=CKV_AWS_150:Holds no data; a stage tears it down with the rest, as the CDK app leaves deletion protection off here.
  count                      = local.co
  load_balancer_type         = "application"
  internal                   = true
  ip_address_type            = "ipv4"
  security_groups            = [var.network.security_group_ids["collaboraLoadBalancer"]]
  subnets                    = var.network.isolated_subnet_ids
  drop_invalid_header_fields = true
  enable_http2               = true
  idle_timeout               = 60
  enable_deletion_protection = false
}

resource "aws_lb_target_group" "collabora" {
  #checkov:skip=CKV_AWS_378:TLS ends at the Collabora load balancer (as in the CDK stack); inside the VPC it reaches the tasks over HTTP, and only its security group reaches the task port.
  count                = local.co
  vpc_id               = var.network.vpc_id
  target_type          = "ip"
  protocol             = "HTTP"
  port                 = local.ports.collabora
  deregistration_delay = "30"

  stickiness {
    enabled = false
    type    = "lb_cookie"
  }

  # coolwsd answers GET / with 200 "OK" (COLLABORA_HEALTH_PATH).
  health_check {
    protocol            = "HTTP"
    path                = "/"
    matcher             = "200"
    interval            = 30
    timeout             = 10
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_acm_certificate" "collabora" {
  count             = local.co
  domain_name       = local.collabora_name
  validation_method = "DNS"
  # The tag CDK puts on every certificate (its construct path), so that both name it the same in the console.
  tags = { Name = "Bbb-${local.stage}-Media/Collabora/Certificate" }

  lifecycle {
    create_before_destroy = true
  }
}

# TTL 300 and kept on teardown, as CloudFormation leaves it (modules/frontend/main.tf, certificate_validation).
resource "aws_route53_record" "collabora_validation" {
  count           = local.co
  zone_id         = var.config.hostedZoneId
  name            = tolist(aws_acm_certificate.collabora[0].domain_validation_options)[0].resource_record_name
  type            = tolist(aws_acm_certificate.collabora[0].domain_validation_options)[0].resource_record_type
  records         = [tolist(aws_acm_certificate.collabora[0].domain_validation_options)[0].resource_record_value]
  ttl             = 300
  allow_overwrite = true

  lifecycle {
    destroy = false
  }
}

resource "aws_acm_certificate_validation" "collabora" {
  count                   = local.co
  certificate_arn         = aws_acm_certificate.collabora[0].arn
  validation_record_fqdns = [aws_route53_record.collabora_validation[0].fqdn]
}

resource "aws_lb_listener" "collabora" {
  count             = local.co
  load_balancer_arn = aws_lb.collabora[0].arn
  port              = local.ports.https
  protocol          = "HTTPS"
  certificate_arn   = aws_acm_certificate_validation.collabora[0].certificate_arn
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.collabora[0].arn
  }
}

resource "aws_ecs_service" "collabora" {
  #checkov:skip=CKV_AWS_333:Public subnets and a public IPv4 instead of a NAT gateway, as in the CDK stack; the Collabora group admits only its load balancer (modules/network).
  count                              = local.co
  name                               = "bbb-${local.stage}-collabora"
  cluster                            = var.cluster.cluster_arn
  task_definition                    = aws_ecs_task_definition.collabora[0].arn
  desired_count                      = local.collabora_count
  platform_version                   = "1.4.0"
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = 120
  enable_execute_command             = false
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"

  capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
    base              = 0
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = var.network.public_subnet_ids
    security_groups  = [var.network.security_group_ids["collabora"]]
    assign_public_ip = true
  }

  load_balancer {
    container_name   = "collabora"
    container_port   = local.ports.collabora
    target_group_arn = aws_lb_target_group.collabora[0].arn
  }

  depends_on = [aws_lb_listener.collabora]
}

# Split horizon as in modules/frontend: the name exists only inside the VPC; outside only the validation record.
resource "aws_route53_zone" "collabora" {
  count   = local.co
  name    = local.collabora_name
  comment = "scalable-bigbluebutton: ${local.collabora_name} inside the VPC, to the Collabora load balancer"

  vpc {
    vpc_id     = var.network.vpc_id
    vpc_region = local.region
  }
}

resource "aws_route53_record" "collabora" {
  count   = local.co
  zone_id = aws_route53_zone.collabora[0].zone_id
  name    = local.collabora_name
  type    = "A"

  alias {
    name                   = "dualstack.${aws_lb.collabora[0].dns_name}"
    zone_id                = aws_lb.collabora[0].zone_id
    evaluate_target_health = false
  }
}
