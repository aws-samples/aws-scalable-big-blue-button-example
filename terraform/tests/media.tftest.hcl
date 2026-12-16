# terraform test, offline (owner-order: 2026-11-15): the TURN part of modules/media with the mock
# AWS provider, applied against the mock (no AWS call), on the outputs of modules network, data, registry and cluster
# applied before it. The assertions are those of cdk/test/turn.test.ts
# for TURN, and kms:Decrypt of the stage key only through Secrets Manager for its own secret; tools/parity-check.mjs
# compares the whole TURN part with the CDK template.

mock_provider "aws" {
  source = "./tests/mocks"
}

variables {
  digest = "@sha256:[0-9a-f]{64}$"
  # Stands in for scalelite_post_publish.rb, which the root module fetches and checks (main.tf, data.http.upstream).
  upstream_files = { "scalelite-post-publish" = "# scalelite_post_publish.rb of the terraform tests\n" }
}

# Resources a test tells apart get ARNs of their own (the mock file gives every resource of a type the same one).
override_resource {
  target = aws_lb_target_group.turn["tcp"]
  values = { arn = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/mock-turn-tcp/0000000000000001" }
}

override_resource {
  target = aws_lb_target_group.turn["udp"]
  values = { arn = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/mock-turn-udp/0000000000000002" }
}

override_resource {
  target = aws_iam_role.turn_instance[0]
  values = { arn = "arn:aws:iam::123456789012:role/mock-turn-instance", name = "mock-turn-instance" }
}

override_resource {
  target = aws_iam_role.turn_execution[0]
  values = { arn = "arn:aws:iam::123456789012:role/mock-turn-execution", name = "mock-turn-execution" }
}

override_resource {
  target = aws_iam_role.turn_task[0]
  values = { arn = "arn:aws:iam::123456789012:role/mock-turn-task", name = "mock-turn-task" }
}

override_resource {
  target = aws_cloudwatch_log_group.turn[0]
  values = { arn = "arn:aws:logs:eu-central-1:123456789012:log-group:/bbb/example/turn" }
}

run "example_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "example"
    config_dir = "../config"
  }
}

run "example_network" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.example_config.config
    recording_services = run.example_config.recording_services
  }
}

run "example_data" {
  module {
    source = "./modules/data"
  }

  variables {
    config             = run.example_config.config
    recording_services = run.example_config.recording_services
    network = {
      vpc_id              = run.example_network.vpc_id
      availability_zones  = run.example_network.availability_zones
      isolated_subnet_ids = run.example_network.isolated_subnet_ids
      security_group_ids  = run.example_network.security_group_ids
      ports               = run.example_network.ports
    }
  }
}

run "example_registry" {
  module {
    source = "./modules/registry"
  }

  variables {
    config = run.example_config.config
    images = run.example_config.images.by_key
    tags   = run.example_config.tags
  }
}

run "example_cluster" {
  module {
    source = "./modules/cluster"
  }

  variables {
    config  = run.example_config.config
    vpc_id  = run.example_network.vpc_id
    key_arn = run.example_data.key_arn
  }
}

run "example" {
  module {
    source = "./modules/media"
  }

  variables {
    config  = run.example_config.config
    network = { vpc_id = run.example_network.vpc_id, public_subnet_ids = run.example_network.public_subnet_ids, security_group_ids = run.example_network.security_group_ids, ports = run.example_network.ports }
    data    = run.example_data
    # The generations of the run's configuration and the upstream host file as a fixed text (no fetch).
    generations    = run.example_config.generations
    upstream_files = var.upstream_files
    registry       = { images = run.example_registry.images, repository_arns = run.example_registry.repository_arns, pull = run.example_registry.pull }
    cluster        = { cluster_name = run.example_cluster.cluster_name, cluster_arn = run.example_cluster.cluster_arn }
  }

  # Host network mode; the image by digest from the lock, through the registry layer.
  assert {
    condition = (
      aws_ecs_task_definition.turn[0].network_mode == "host" && aws_ecs_task_definition.turn[0].requires_compatibilities == toset(["EC2"]) &&
      aws_ecs_task_definition.turn[0].family == "bbb-example-turn" &&
      jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].image == var.registry.images["coturn"] &&
      can(regex(var.digest, jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].image))
    )
    error_message = "coturn runs in host network mode on EC2, from the coturn image of the lock by digest."
  }

  # The lists ECS returns for every container, so that the plan after the apply is empty.
  assert {
    condition = alltrue([for c in jsondecode(aws_ecs_task_definition.turn[0].container_definitions) :
      alltrue([for f in ["environment", "mountPoints", "portMappings", "systemControls", "volumesFrom"] : can(length(c[f]))]) &&
      alltrue([for f in ["add", "drop"] : can(length(c.linuxParameters.capabilities[f]))])
    ])
    error_message = "coturn names environment, mountPoints, portMappings, systemControls and volumesFrom as lists, and capabilities with both add and drop."
  }

  # Item 3: TURN over TLS on 443 and TURN over UDP on 3478, both to coturn on 3478.
  assert {
    condition = (
      aws_lb_listener.turn_tls[0].port == 443 && aws_lb_listener.turn_tls[0].protocol == "TLS" &&
      aws_lb_listener.turn_tls[0].ssl_policy == "ELBSecurityPolicy-TLS13-1-2-2021-06" &&
      aws_lb_listener.turn_tls[0].certificate_arn == aws_acm_certificate_validation.turn[0].certificate_arn &&
      aws_lb_listener.turn_tls[0].default_action[0].target_group_arn == aws_lb_target_group.turn["tcp"].arn &&
      aws_lb_listener.turn_udp[0].port == 3478 && aws_lb_listener.turn_udp[0].protocol == "UDP" &&
      aws_lb_listener.turn_udp[0].default_action[0].target_group_arn == aws_lb_target_group.turn["udp"].arn &&
      [for k in ["tcp", "udp"] : "${aws_lb_target_group.turn[k].protocol}:${aws_lb_target_group.turn[k].port}"] == ["TCP:3478", "UDP:3478"]
    )
    error_message = "Two listeners: TLS 443 (ACM certificate, TLS 1.2 or 1.3) to TCP 3478, UDP 3478 to UDP 3478."
  }

  assert {
    condition = alltrue([for g in aws_lb_target_group.turn : (
      g.target_type == "instance" && g.deregistration_delay == "300" && g.health_check[0].protocol == "TCP" && g.health_check[0].port == "3478" &&
      g.health_check[0].interval == 10 && g.health_check[0].healthy_threshold == 2 && g.health_check[0].unhealthy_threshold == 2
    )])
    error_message = "Both target groups check coturn over TCP on 3478 every 10 s and drain in 300 s."
  }

  # Item 4: the load balancer and the hosts take the TURN groups of modules/network, whose rules admit only
  # allowedIngressCidrs; this layer adds no group and no rule.
  assert {
    condition = (
      aws_lb.turn[0].load_balancer_type == "network" && aws_lb.turn[0].internal == false && aws_lb.turn[0].ip_address_type == "ipv4" &&
      aws_lb.turn[0].security_groups == toset([run.example_network.security_group_ids["turnLoadBalancer"]]) &&
      aws_lb.turn[0].subnets == toset(run.example_network.public_subnet_ids) &&
      aws_lb.turn[0].enable_cross_zone_load_balancing && aws_lb.turn[0].enable_deletion_protection == false
    )
    error_message = "An internet-facing NLB in both public subnets with the TURN load balancer group only, cross-zone, deletion protection = retainData."
  }

  assert {
    condition = (
      aws_launch_template.turn[0].network_interfaces[0].security_groups == toset([run.example_network.security_group_ids["turnHost"]]) &&
      aws_launch_template.turn[0].network_interfaces[0].associate_public_ip_address == "true"
    )
    error_message = "The TURN hosts take the TURN host group only, with a public IPv4 for the relay ports."
  }

  assert {
    condition = (
      aws_launch_template.turn[0].image_id == "resolve:ssm:/aws/service/ecs/optimized-ami/amazon-linux-2023/recommended/image_id" &&
      aws_launch_template.turn[0].instance_type == "t3a.small" &&
      aws_launch_template.turn[0].metadata_options[0].http_tokens == "required" && aws_launch_template.turn[0].metadata_options[0].http_put_response_hop_limit == 1 &&
      aws_launch_template.turn[0].block_device_mappings[0].ebs[0].volume_size == 30 && aws_launch_template.turn[0].block_device_mappings[0].ebs[0].volume_type == "gp3" &&
      aws_launch_template.turn[0].block_device_mappings[0].ebs[0].encrypted == "true" &&
      aws_launch_template.turn[0].iam_instance_profile[0].arn == aws_iam_instance_profile.turn[0].arn
    )
    error_message = "ECS AMI, turn.instanceType, IMDSv2 only, an encrypted 30 GiB gp3 root, the TURN instance profile."
  }

  # The cloud-config is the repository's file with the cluster put in, read from assets/turn, never a copy.
  assert {
    condition = (
      aws_launch_template.turn[0].user_data == base64gzip(templatefile("../assets/turn/cloud-config.yaml", { cluster = "bbb-example" })) &&
      strcontains(file("../assets/turn/cloud-config.yaml"), "ECS_INSTANCE_ATTRIBUTES={\"bbb-role\":\"turn\"}") &&
      strcontains(file("../assets/turn/cloud-config.yaml"), "\nbootcmd:\n  - [sysctl, -w, \"net.ipv4.ip_local_port_range=32768 49151\"]\nwrite_files:\n") &&
      aws_ecs_service.turn[0].placement_constraints == toset([{ type = "memberOf", expression = "attribute:bbb-role == turn" }])
    )
    error_message = "The hosts boot assets/turn/cloud-config.yaml (ECS_CLUSTER=bbb-<stage>, attribute bbb-role=turn, source ports 32768-49151 below the relay ports), and the daemon places only there."
  }

  # Item 8 for TURN: turn.hosts hosts as minimum and desired capacity (landing RC3, D12) and room for one more, ELB
  # health after 300 s, both target groups.
  assert {
    condition = (
      aws_autoscaling_group.turn[0].min_size == 2 && aws_autoscaling_group.turn[0].max_size == 3 &&
      aws_autoscaling_group.turn[0].desired_capacity == 2 &&
      aws_autoscaling_group.turn[0].metrics_granularity == "1Minute" && aws_autoscaling_group.turn[0].enabled_metrics == toset(["GroupDesiredCapacity"]) &&
      aws_autoscaling_group.turn[0].health_check_type == "ELB" && aws_autoscaling_group.turn[0].health_check_grace_period == 300 &&
      aws_autoscaling_group.turn[0].vpc_zone_identifier == toset(run.example_network.public_subnet_ids) &&
      aws_autoscaling_group.turn[0].target_group_arns == toset([aws_lb_target_group.turn["tcp"].arn, aws_lb_target_group.turn["udp"].arn]) &&
      aws_autoscaling_group.turn[0].launch_template[0].id == aws_launch_template.turn[0].id &&
      aws_autoscaling_group.turn[0].launch_template[0].version == tostring(aws_launch_template.turn[0].latest_version)
    )
    error_message = "turn.hosts hosts (minimum and desired) and one more in both public subnets, ELB health after 300 s, on the latest launch template, registered in both target groups."
  }

  # Finding T2 (rc.1): a new launch template reaches the hosts by an instance refresh, one host at a time, launch first.
  assert {
    condition = (
      length(aws_autoscaling_group.turn[0].instance_refresh) == 1 && aws_autoscaling_group.turn[0].instance_refresh[0].strategy == "Rolling" &&
      [for p in aws_autoscaling_group.turn[0].instance_refresh[0].preferences : "${p.min_healthy_percentage}/${p.max_healthy_percentage}/${p.instance_warmup}/${p.skip_matching}"] == ["100/100/180/true"]
    )
    error_message = "An instance refresh replaces the TURN hosts one at a time: 100 % healthy minimum and maximum, warm-up 180 s, skip matching."
  }

  assert {
    condition = { for t in aws_autoscaling_group.turn[0].tag : t.key => "${t.value}/${t.propagate_at_launch}" } == {
      project = "scalable-bigbluebutton/true", stage = "example/true", owner = "example-team/true", "bbb:role" = "turn/true"
    }
    error_message = "The group's instances carry project, stage, owner and bbb:role (default_tags do not reach an Auto Scaling group)."
  }

  assert {
    condition = (
      aws_ecs_service.turn[0].scheduling_strategy == "DAEMON" && aws_ecs_service.turn[0].launch_type == "EC2" &&
      aws_ecs_service.turn[0].cluster == run.example_cluster.cluster_arn && aws_ecs_service.turn[0].task_definition == aws_ecs_task_definition.turn[0].arn &&
      aws_ecs_service.turn[0].deployment_minimum_healthy_percent == 50 && aws_ecs_service.turn[0].deployment_maximum_percent == 100 &&
      aws_ecs_service.turn[0].enable_execute_command == false
    )
    error_message = "One coturn daemon task per TURN host in the cluster, restarted one host at a time (50 % of 2 hosts); no ECS Exec without debugAccess."
  }

  # The execution role pulls only coturn, writes only its log group, reads only the TURN secret, and may decrypt
  # with the stage key only through Secrets Manager and only for that secret.
  assert {
    condition = toset([for s in jsondecode(aws_iam_role_policy.turn_execution[0].policy).Statement : jsonencode(s)]) == toset([
      jsonencode({ Effect = "Allow", Action = ["ecr:BatchGetImage", "ecr:BatchImportUpstreamImage", "ecr:GetDownloadUrlForLayer"], Resource = "arn:aws:ecr:eu-central-1:123456789012:repository/docker-hub/coturn/coturn" }),
      jsonencode({ Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = "*" }),
      jsonencode({ Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "arn:aws:logs:eu-central-1:123456789012:log-group:/bbb/example/turn:*" }),
      # The stage key for its log group, only through CloudWatch Logs.
      jsonencode({ Effect = "Allow", Action = ["kms:Decrypt", "kms:GenerateDataKey"], Resource = run.example_data.key_arn, Condition = { StringEquals = { "kms:ViaService" = "logs.eu-central-1.amazonaws.com" } } }),
      jsonencode({
        Effect    = "Allow", Action = "kms:Decrypt", Resource = run.example_data.key_arn
        Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.eu-central-1.amazonaws.com", "kms:EncryptionContext:SecretARN" = [run.example_data.secret_arns["turnSharedSecret"]] } }
      }),
      jsonencode({ Effect = "Allow", Action = ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"], Resource = run.example_data.secret_arns["turnSharedSecret"] }),
    ])
    error_message = "The TURN execution role: coturn's repository, its log group, the TURN secret and kms:Decrypt for exactly that secret through Secrets Manager (B09c)."
  }

  assert {
    condition = (
      aws_iam_role_policy.turn_execution[0].role == aws_iam_role.turn_execution[0].id &&
      aws_ecs_task_definition.turn[0].execution_role_arn == aws_iam_role.turn_execution[0].arn &&
      aws_ecs_task_definition.turn[0].task_role_arn == aws_iam_role.turn_task[0].arn &&
      length(aws_iam_role_policy.turn_task) == 0 &&
      jsondecode(aws_iam_role.turn_task[0].assume_role_policy).Statement[0].Condition.StringEquals["aws:SourceAccount"] == "123456789012"
    )
    error_message = "The task runs with its own execution role and a task role without any right, both only for ECS tasks of this account."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role_policy.turn_instance[0].policy).Statement == [
        { Effect = "Allow", Action = ["ec2:DescribeTags", "ecs:DiscoverPollEndpoint"], Resource = "*" },
        {
          Effect   = "Allow"
          Action   = ["ecs:DeregisterContainerInstance", "ecs:Poll", "ecs:RegisterContainerInstance", "ecs:StartTelemetrySession", "ecs:Submit*", "ecs:UpdateContainerInstancesState"]
          Resource = ["arn:aws:ecs:eu-central-1:123456789012:cluster/bbb-example", "arn:aws:ecs:eu-central-1:123456789012:container-instance/bbb-example/*"]
        },
        {
          Effect   = "Allow", Action = "ecs:TagResource", Condition = { StringEquals = { "ecs:CreateAction" = "RegisterContainerInstance" } }
          Resource = ["arn:aws:ecs:eu-central-1:123456789012:cluster/bbb-example", "arn:aws:ecs:eu-central-1:123456789012:container-instance/bbb-example/*"]
        },
      ] &&
      aws_iam_role_policy.turn_instance[0].name == "ecs-agent" && length(aws_iam_role_policy_attachment.turn_instance_ssm) == 0 &&
      length(aws_iam_role_policy.turn_instance_host_metrics) == 0 && endswith(aws_iam_role.turn_instance[0].description, " (ECS agent only)") &&
      aws_iam_instance_profile.turn[0].role == aws_iam_role.turn_instance[0].name
    )
    error_message = "The TURN hosts' role: the ECS agent's calls for this cluster only, no Session Manager without debugAccess."
  }

  # coturnArguments(): no TLS listener, no TCP relay, every special-purpose range and the VPC denied, the secret from
  # the ECS secret; no argument holds a shell character besides the two the image's entry point evaluates.
  assert {
    condition = (
      contains(jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].command, "--realm=turn.conference.example.com") &&
      contains(jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].command, "--min-port=49152") &&
      contains(jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].command, "--max-port=65535") &&
      contains(jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].command, "--denied-peer-ip=10.20.0.0-10.20.255.255") &&
      contains(jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].command, "--denied-peer-ip=169.254.0.0-169.254.255.255") &&
      contains(jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].command, "--no-tls") &&
      contains(jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].command, "--static-auth-secret=$TURN_SECRET") &&
      length(jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].command) == 32 &&
      alltrue([for a in jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].command : !can(regex("[\"' ;&|`\\\\]", a)) && (!strcontains(a, "$") || a == "--static-auth-secret=$TURN_SECRET")]) &&
      # The public IPv4 from IMDSv2 and no start without it, never detect-external-ip.
      # The same lines as CDK's COTURN_START: tools/parity-check.mjs compares the whole container definition.
      [for i in [0, 1, 3] : jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].entryPoint[i]] == ["/bin/bash", "-c", "coturn"] &&
      alltrue([for part in ["X-aws-ec2-metadata-token-ttl-seconds", "/latest/meta-data/public-ipv4", "not starting\" >&2; exit 1; fi", "exec docker-entrypoint.sh \"--external-ip=$ip\" \"$@\""] :
      strcontains(jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].entryPoint[2], part)]) &&
      !strcontains(aws_ecs_task_definition.turn[0].container_definitions, "detect-external-ip")
    )
    error_message = "coturn's entry point COTURN_START and its arguments as coturnArguments() builds them."
  }

  # No secret value in the task definition or the state: the TURN secret only as an ECS secret by ARN.
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].secrets == [{ name = "TURN_SECRET", valueFrom = run.example_data.secret_arns["turnSharedSecret"] }] &&
      jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].environment == [] &&
      !strcontains(aws_ecs_task_definition.turn[0].container_definitions, "mock-token-of-terraform-tests-only")
    )
    error_message = "The TURN secret reaches coturn only as an ECS secret by ARN; no value in the task definition."
  }

  # Item 7.
  assert {
    condition = (
      aws_cloudwatch_log_group.turn[0].name == "/bbb/example/turn" && aws_cloudwatch_log_group.turn[0].retention_in_days == 7 &&
      aws_cloudwatch_log_group.turn[0].kms_key_id == run.example_data.key_arn && aws_cloudwatch_log_group.turn[0].skip_destroy == false &&
      jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].logConfiguration.options["awslogs-group"] == "/bbb/example/turn" &&
      # Awslogs never blocks coturn.
      jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].logConfiguration.options.mode == "non-blocking" &&
      jsondecode(aws_ecs_task_definition.turn[0].container_definitions)[0].logConfiguration.options["max-buffer-size"] == "26214400b"
    )
    error_message = "coturn logs to /bbb/<stage>/turn: logRetentionDays, the stage key."
  }

  assert {
    condition = (
      aws_acm_certificate.turn[0].domain_name == "turn.conference.example.com" && aws_acm_certificate.turn[0].validation_method == "DNS" &&
      aws_route53_record.turn_validation[0].zone_id == "Z0123456789EXAMPLE" && aws_route53_record.turn_validation[0].ttl == 300 && aws_route53_record.turn_validation[0].allow_overwrite &&
      aws_acm_certificate_validation.turn[0].validation_record_fqdns == toset([aws_route53_record.turn_validation[0].fqdn]) &&
      aws_route53_record.turn[0].zone_id == "Z0123456789EXAMPLE" && aws_route53_record.turn[0].name == "turn.conference.example.com" &&
      aws_route53_record.turn[0].type == "A" && aws_route53_record.turn[0].alias[0].name == "dualstack.${aws_lb.turn[0].dns_name}" &&
      output.turn_name == "turn.conference.example.com"
    )
    error_message = "<turn.label>.<domain>: an ACM certificate validated in the zone of the config (TTL 300, as CloudFormation writes it, PT1), and an alias of the NLB."
  }
}

# debugAccess: Session Manager on the hosts, ECS Exec for coturn (cdk/lib/turn-service.ts with debugAccess true).
run "debug" {
  module {
    source = "./modules/media"
  }

  variables {
    config  = merge(run.example_config.config, { debugAccess = true })
    network = { vpc_id = run.example_network.vpc_id, public_subnet_ids = run.example_network.public_subnet_ids, security_group_ids = run.example_network.security_group_ids, ports = run.example_network.ports }
    data    = run.example_data
    # The generations of the run's configuration and the upstream host file as a fixed text (no fetch).
    generations    = run.example_config.generations
    upstream_files = var.upstream_files
    registry       = { images = run.example_registry.images, repository_arns = run.example_registry.repository_arns, pull = run.example_registry.pull }
    cluster        = { cluster_name = run.example_cluster.cluster_name, cluster_arn = run.example_cluster.cluster_arn }
  }

  assert {
    condition = (
      aws_iam_role_policy_attachment.turn_instance_ssm[0].policy_arn == "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore" &&
      aws_iam_role_policy_attachment.turn_instance_ssm[0].role == aws_iam_role.turn_instance[0].name &&
      aws_ecs_service.turn[0].enable_execute_command &&
      aws_iam_role_policy.turn_task[0].role == aws_iam_role.turn_task[0].id &&
      toset([for s in jsondecode(aws_iam_role_policy.turn_task[0].policy).Statement : jsonencode(s)]) == toset([
        jsonencode({ Effect = "Allow", Action = ["ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel", "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel"], Resource = "*" }),
        jsonencode({ Effect = "Allow", Action = ["kms:Decrypt", "kms:GenerateDataKey"], Resource = run.example_data.key_arn }),
      ])
    )
    error_message = "With debugAccess: AmazonSSMManagedInstanceCore on the host role; ECS Exec with the ssmmessages channel and the stage key on the task role."
  }
}

run "retained_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "retained"
    config_dir = "../config/valid"
  }
}

run "retained" {
  module {
    source = "./modules/media"
  }

  variables {
    config  = run.retained_config.config
    network = { vpc_id = run.example_network.vpc_id, public_subnet_ids = run.example_network.public_subnet_ids, security_group_ids = run.example_network.security_group_ids, ports = run.example_network.ports }
    data    = run.example_data
    # The generations of the run's configuration and the upstream host file as a fixed text (no fetch).
    generations    = run.example_config.generations
    upstream_files = var.upstream_files
    registry       = { images = run.example_registry.images, repository_arns = run.example_registry.repository_arns, pull = run.example_registry.pull }
    cluster        = { cluster_name = run.example_cluster.cluster_name, cluster_arn = run.example_cluster.cluster_arn }
  }

  assert {
    condition     = aws_lb.turn[0].enable_deletion_protection && aws_cloudwatch_log_group.turn[0].skip_destroy && aws_cloudwatch_log_group.turn[0].retention_in_days == 30
    error_message = "With retainData, the NLB has deletion protection and the TURN log group stays after the teardown."
  }
}

run "edges_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "edges"
    config_dir = "../config/valid"
  }
}

# turn.hosts 0: no TURN at all (MediaStack without TurnService).
run "edges" {
  module {
    source = "./modules/media"
  }

  variables {
    config  = run.edges_config.config
    network = { vpc_id = run.example_network.vpc_id, public_subnet_ids = run.example_network.public_subnet_ids, security_group_ids = run.example_network.security_group_ids, ports = run.example_network.ports }
    data    = run.example_data
    # The generations of the run's configuration and the upstream host file as a fixed text (no fetch).
    generations    = run.example_config.generations
    upstream_files = var.upstream_files
    registry       = { images = run.example_registry.images, repository_arns = run.example_registry.repository_arns, pull = run.example_registry.pull }
    cluster        = { cluster_name = run.example_cluster.cluster_name, cluster_arn = run.example_cluster.cluster_arn }
  }

  assert {
    condition = (
      length(aws_lb.turn) + length(aws_autoscaling_group.turn) + length(aws_ecs_service.turn) + length(aws_acm_certificate.turn) +
      length(aws_lb_target_group.turn) + length(aws_iam_role.turn_instance) + length(aws_route53_record.turn) == 0 && output.turn_name == ""
    )
    error_message = "Without TURN hosts, no TURN resource."
  }
}
