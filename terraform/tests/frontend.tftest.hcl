# terraform test, offline (owner-order: 2026-11-15): modules/frontend with the mock AWS provider,
# applied against the mock (no AWS call), on the outputs of modules network, data, registry and cluster applied before
# it. The assertions are those of cdk/test/frontend.test.ts and deploy-helpers.test.ts;
# tools/parity-check.mjs compares the whole layer with the CDK template.

mock_provider "aws" {
  source = "./tests/mocks"
}

variables {
  digest = "@sha256:[0-9a-f]{64}$"
}

# Resources a test tells apart get ARNs of their own (the mock file gives every resource of a type the same one).
override_resource {
  target = aws_acm_certificate.this
  values = {
    arn = "arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-0000-0000-000000000001"
    domain_validation_options = [
      { domain_name = "conference.conference.example.com", resource_record_name = "_g.conference.conference.example.com.", resource_record_type = "CNAME", resource_record_value = "_g.acm-validations.aws." },
      { domain_name = "scalelite.conference.example.com", resource_record_name = "_s.scalelite.conference.example.com.", resource_record_type = "CNAME", resource_record_value = "_s.acm-validations.aws." },
    ]
  }
}

override_resource {
  target = aws_acm_certificate.bbb_hosts
  values = {
    arn                       = "arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-0000-0000-000000000002"
    domain_validation_options = [{ domain_name = "*.bbb.conference.example.com", resource_record_name = "_b.bbb.conference.example.com.", resource_record_type = "CNAME", resource_record_value = "_b.acm-validations.aws." }]
  }
}

override_resource {
  target = aws_lb.public
  values = { arn = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:loadbalancer/app/mock-public/0000000000000001", dns_name = "mock-public.elb.eu-central-1.amazonaws.com", zone_id = "ZPUBLIC" }
}

override_resource {
  target = aws_lb.internal
  values = { arn = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:loadbalancer/app/mock-internal/0000000000000002", dns_name = "internal-mock.elb.eu-central-1.amazonaws.com", zone_id = "ZINTERNAL" }
}

override_resource {
  target = aws_lb_listener.https
  values = { arn = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/mock-public/0000000000000001/0000000000000001" }
}

override_resource {
  target = aws_lb_listener.internal_https
  values = { arn = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/mock-internal/0000000000000002/0000000000000002" }
}

override_resource {
  target = aws_lb_target_group.this["scalelite-nginx"]
  values = { arn = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/mock-nginx/0000000000000001" }
}

override_resource {
  target = aws_lb_target_group.this["scalelite-nginx-internal"]
  values = { arn = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/mock-nginx-internal/0000000000000002" }
}

override_resource {
  target = aws_lb_target_group.this["greenlight"]
  values = { arn = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/mock-greenlight/0000000000000003" }
}

override_resource {
  target = aws_iam_role.task["greenlight-setup"]
  values = { arn = "arn:aws:iam::123456789012:role/mock-setup-task", name = "mock-setup-task" }
}

override_resource {
  target = aws_iam_role.execution["greenlight-setup"]
  values = { arn = "arn:aws:iam::123456789012:role/mock-setup-execution", name = "mock-setup-execution" }
}

override_resource {
  target = aws_ecs_task_definition.setup[0]
  values = { arn = "arn:aws:ecs:eu-central-1:123456789012:task-definition/bbb-example-greenlight-setup:1" }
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
    network            = run.example_network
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
    source = "./modules/frontend"
  }

  variables {
    config             = run.example_config.config
    recording_services = run.example_config.recording_services
    network            = run.example_network
    data               = run.example_data
    registry           = { images = run.example_registry.images, repository_arns = run.example_registry.repository_arns, pull = run.example_registry.pull }
    cluster            = { cluster_name = run.example_cluster.cluster_name, cluster_arn = run.example_cluster.cluster_arn, namespace = run.example_cluster.namespace }
    eks_addons         = run.example_config.eks_addons
  }

  # Both ALBs: the public one in the public subnets behind the ALB group, the internal
  # one in the isolated subnets behind its own group; invalid headers dropped; deletion protection per retainData.
  assert {
    condition = (
      !aws_lb.public.internal && aws_lb.public.load_balancer_type == "application" && aws_lb.public.subnets == toset(run.example_network.public_subnet_ids) &&
      aws_lb.public.security_groups == toset([run.example_network.security_group_ids["alb"]]) &&
      aws_lb.internal.internal && aws_lb.internal.subnets == toset(run.example_network.isolated_subnet_ids) &&
      aws_lb.internal.security_groups == toset([run.example_network.security_group_ids["internalAlb"]]) &&
      alltrue([for lb in [aws_lb.public, aws_lb.internal] : lb.drop_invalid_header_fields && lb.enable_http2 && lb.idle_timeout == 60 && !lb.enable_deletion_protection])
    )
    error_message = "Public ALB in the public subnets, internal ALB in the isolated subnets, each with its own group, invalid headers dropped, no deletion protection without retainData."
  }

  # No access logs on the internal ALB, none on the public one while albAccessLogs is false; no WAF.
  assert {
    condition     = length(aws_lb.internal.access_logs) == 0 && length(aws_lb.public.access_logs) == 0 && length(aws_s3_bucket.access_logs) == 0 && length(aws_wafv2_web_acl.this) == 0
    error_message = "No access logs and no WAF without albAccessLogs and waf; the internal ALB never logs."
  }

  # TLS 1.3 and 1.2 only on both HTTPS listeners; port 80 only as a permanent redirect; HSTS on the public listener.
  assert {
    condition = (
      alltrue([for l in [aws_lb_listener.https, aws_lb_listener.internal_https] : l.port == 443 && l.protocol == "HTTPS" && l.ssl_policy == "ELBSecurityPolicy-TLS13-1-2-2021-06" && l.certificate_arn == aws_acm_certificate.this.arn && l.default_action[0].type == "fixed-response" && l.default_action[0].fixed_response[0].status_code == "404"]) &&
      aws_lb_listener.https.load_balancer_arn == aws_lb.public.arn && aws_lb_listener.internal_https.load_balancer_arn == aws_lb.internal.arn &&
      aws_lb_listener.https.routing_http_response_strict_transport_security_header_value == "max-age=31536000; includeSubDomains" &&
      aws_lb_listener.http.port == 80 && aws_lb_listener.http.load_balancer_arn == aws_lb.public.arn && aws_lb_listener.http.default_action[0].type == "redirect" &&
      aws_lb_listener.http.default_action[0].redirect[0].protocol == "HTTPS" && aws_lb_listener.http.default_action[0].redirect[0].port == "443" && aws_lb_listener.http.default_action[0].redirect[0].status_code == "HTTP_301"
    )
    error_message = "HTTPS 443 with ELBSecurityPolicy-TLS13-1-2-2021-06 and the certificate on both ALBs (404 by default), HSTS on the public one, HTTP 80 only as a 301 to HTTPS 443."
  }

  # The certificate of both names and the slot hosts' wildcard, on both listeners by SNI; every
  # validation record in the public zone.
  assert {
    condition = (
      aws_acm_certificate.this.domain_name == "conference.conference.example.com" && aws_acm_certificate.this.subject_alternative_names == toset(["scalelite.conference.example.com"]) &&
      aws_acm_certificate.bbb_hosts.domain_name == "*.bbb.conference.example.com" &&
      alltrue([for c in aws_lb_listener_certificate.bbb_hosts : c.certificate_arn == aws_acm_certificate.bbb_hosts.arn]) &&
      toset([for c in aws_lb_listener_certificate.bbb_hosts : c.listener_arn]) == toset([aws_lb_listener.https.arn, aws_lb_listener.internal_https.arn]) &&
      toset([for r in concat(values(aws_route53_record.certificate_validation), [aws_route53_record.bbb_hosts_validation]) : r.name]) == toset(["_g.conference.conference.example.com.", "_s.scalelite.conference.example.com.", "_b.bbb.conference.example.com."]) &&
      alltrue([for r in concat(values(aws_route53_record.certificate_validation), [aws_route53_record.bbb_hosts_validation]) : r.zone_id == "Z0123456789EXAMPLE" && r.ttl == 300 && r.allow_overwrite])
    )
    error_message = "One certificate for conference. and scalelite., one wildcard *.bbb. on both HTTPS listeners, each name validated in the zone of the config by a record with TTL 300, as CloudFormation writes it (PT1)."
  }

  # The host rules: on the public ALB the management API and the dial-in endpoint are blocked first; on the internal
  # one only the dial-in endpoint (the probe reaches the API there); Greenlight behind the internal ALB only for the
  # paths a caller inside the VPC needs (landing RC2A: INTERNAL_GREENLIGHT_PATHS).
  assert {
    condition = (
      aws_lb_listener_rule.this["public/scalelite-blocked"].priority == 10 && aws_lb_listener_rule.this["public/scalelite-blocked"].action[0].type == "fixed-response" &&
      one([for c in aws_lb_listener_rule.this["public/scalelite-blocked"].condition : c.path_pattern[0].values if length(c.path_pattern) > 0]) == toset(["*/scalelite/*", "*/fsapi*"]) &&
      one([for c in aws_lb_listener_rule.this["internal/scalelite-blocked"].condition : c.path_pattern[0].values if length(c.path_pattern) > 0]) == toset(["*/fsapi*"]) &&
      aws_lb_listener_rule.this["public/scalelite"].priority == 20 && aws_lb_listener_rule.this["public/scalelite"].action[0].target_group_arn == aws_lb_target_group.this["scalelite-nginx"].arn &&
      aws_lb_listener_rule.this["internal/scalelite"].action[0].target_group_arn == aws_lb_target_group.this["scalelite-nginx-internal"].arn &&
      aws_lb_listener_rule.this["public/greenlight"].priority == 30 && aws_lb_listener_rule.this["public/greenlight"].action[0].target_group_arn == aws_lb_target_group.this["greenlight"].arn &&
      one([for c in aws_lb_listener_rule.this["public/greenlight"].condition : c.host_header[0].values if length(c.host_header) > 0]) == toset(["conference.conference.example.com"]) &&
      alltrue([for k, r in aws_lb_listener_rule.this : r.listener_arn == (startswith(k, "public/") ? aws_lb_listener.https.arn : aws_lb_listener.internal_https.arn)]) &&
      aws_lb_listener_rule.this["internal/greenlight"].priority == 30 && aws_lb_listener_rule.this["internal/greenlight"].action[0].target_group_arn == aws_lb_target_group.this["greenlight-internal"].arn &&
      one([for c in aws_lb_listener_rule.this["internal/greenlight"].condition : c.host_header[0].values if length(c.host_header) > 0]) == toset(["conference.conference.example.com"]) &&
      one([for c in aws_lb_listener_rule.this["internal/greenlight"].condition : c.path_pattern[0].values if length(c.path_pattern) > 0]) == toset(["/meeting_ended", "/recording_ready", "/rails/active_storage/*"]) &&
      length([for k, r in aws_lb_listener_rule.this : k if startswith(k, "internal/")]) == 3
    )
    error_message = "Public: */scalelite/* and */fsapi* blocked (10), Scalelite (20), Greenlight (30); internal: only */fsapi* blocked (10), Scalelite (20) and only Greenlight's callback and presentation paths (30), each with a target group of its own."
  }

  # Landing FIX8: no rule of this module catches a slot host name (gN-k.bbb.<domain>) before the slot rules of
  # modules/media (100 x generation + k): the HTML5 client reads GET /bigbluebutton/api of its host for its GraphQL
  # addresses, and a fixed 404 there broke every browser join in proof run PT2. The slot rule itself has the host as its
  # only condition (tests/slots.tftest.hcl, one(r.condition)), so every path of a slot host goes to its target group.
  # Every public rule stays inside the ALB
  # quotas (five match values and five wildcards per rule).
  assert {
    condition = (
      length([for k, r in aws_lb_listener_rule.this : k if anytrue([for v in flatten([for c in r.condition : flatten(c.host_header[*].values)]) : endswith(v, "bbb.conference.example.com")])]) == 0 &&
      join(",", sort(keys(aws_lb_listener_rule.this))) == "internal/greenlight,internal/scalelite,internal/scalelite-blocked,public/greenlight,public/scalelite,public/scalelite-blocked" &&
      alltrue([for r in aws_lb_listener_rule.this : r.priority < 100]) &&
      alltrue([for r in aws_lb_listener_rule.this : length(flatten([for c in r.condition : concat(flatten(c.host_header[*].values), flatten(c.path_pattern[*].values))])) <= 5 &&
      length(regexall("[*?]", join("", flatten([for c in r.condition : concat(flatten(c.host_header[*].values), flatten(c.path_pattern[*].values))])))) <= 5])
    )
    error_message = "No Frontend rule names *.bbb.<domain> or a slot host (the client needs /bigbluebutton/api); six rules, all before the slot rules; every rule within five match values and five wildcards."
  }

  # Names: public aliases to the public ALB; inside the VPC three narrow private zones (never the
  # parent domain) to the internal ALB.
  assert {
    condition = (
      toset([for r in aws_route53_record.public : r.name]) == toset(["conference.conference.example.com", "scalelite.conference.example.com", "*.bbb.conference.example.com"]) &&
      alltrue([for r in aws_route53_record.public : r.zone_id == "Z0123456789EXAMPLE" && r.alias[0].name == "dualstack.mock-public.elb.eu-central-1.amazonaws.com" && r.alias[0].zone_id == "ZPUBLIC"]) &&
      toset([for z in aws_route53_zone.private : z.name]) == toset(["scalelite.conference.example.com", "bbb.conference.example.com", "conference.conference.example.com"]) &&
      alltrue([for z in aws_route53_zone.private : one(z.vpc).vpc_id == run.example_network.vpc_id && one(z.vpc).vpc_region == "eu-central-1"]) &&
      aws_route53_record.private_scalelite.name == "scalelite.conference.example.com" && aws_route53_record.private_scalelite.zone_id == aws_route53_zone.private["scalelite"].zone_id &&
      aws_route53_record.private_bbb.name == "*.bbb.conference.example.com" && aws_route53_record.private_bbb.zone_id == aws_route53_zone.private["bbb"].zone_id &&
      aws_route53_record.private_greenlight.name == "conference.conference.example.com" && aws_route53_record.private_greenlight.zone_id == aws_route53_zone.private["greenlight"].zone_id &&
      alltrue([for r in [aws_route53_record.private_scalelite, aws_route53_record.private_bbb, aws_route53_record.private_greenlight] : r.alias[0].name == "dualstack.internal-mock.elb.eu-central-1.amazonaws.com" && r.alias[0].zone_id == "ZINTERNAL"])
    )
    error_message = "conference., scalelite. and *.bbb. to the public ALB; private zones scalelite.<domain>, bbb.<domain> and conference.<domain> in the VPC to the internal ALB."
  }

  # The mail identity of the domain and its three DKIM records.
  assert {
    condition = (
      aws_sesv2_email_identity.this.email_identity == "conference.example.com" &&
      [for r in aws_route53_record.dkim : r.name] == ["mockdkim1._domainkey.conference.example.com", "mockdkim2._domainkey.conference.example.com", "mockdkim3._domainkey.conference.example.com"] &&
      alltrue([for i, r in aws_route53_record.dkim : r.type == "CNAME" && r.ttl == 1800 && r.records == toset(["mockdkim${i + 1}.dkim.amazonses.com"]) && r.zone_id == "Z0123456789EXAMPLE"])
    )
    error_message = "SES identity of the domain with its three Easy DKIM CNAME records in the zone."
  }

  # Images by digest from the lock, through the registry layer; Fargate x86_64 in awsvpc mode.
  assert {
    condition = alltrue([for k, t in merge(aws_ecs_task_definition.service, { "greenlight-setup" = aws_ecs_task_definition.setup[0] }) :
      t.network_mode == "awsvpc" && t.requires_compatibilities == toset(["FARGATE"]) && t.runtime_platform[0].cpu_architecture == "X86_64" && t.family == "bbb-example-${k}" &&
      jsondecode(t.container_definitions)[0].image == run.example_registry.images[k == "greenlight-setup" ? "greenlight" : k] && can(regex(var.digest, jsondecode(t.container_definitions)[0].image))
    ]) && length(aws_ecs_task_definition.service) == 5
    error_message = "Five service task definitions and the setup task, Fargate x86_64 awsvpc, each image by digest from the registry layer."
  }

  # The lists ECS returns for every container, so that the plan after the apply is empty.
  assert {
    condition = alltrue([for t in merge(aws_ecs_task_definition.service, { "greenlight-setup" = aws_ecs_task_definition.setup[0] }) : alltrue([for c in jsondecode(t.container_definitions) :
      alltrue([for f in ["environment", "mountPoints", "portMappings", "systemControls", "volumesFrom"] : can(length(c[f]))])
    ])])
    error_message = "Every Frontend container names environment, mountPoints, portMappings, systemControls and volumesFrom as lists."
  }

  # Awslogs never blocks a Frontend container; 25 MiB buffer.
  assert {
    condition = alltrue([for t in merge(aws_ecs_task_definition.service, { "greenlight-setup" = aws_ecs_task_definition.setup[0] }) : alltrue([for c in jsondecode(t.container_definitions) :
      c.logConfiguration.logDriver == "awslogs" && c.logConfiguration.options.mode == "non-blocking" && c.logConfiguration.options["max-buffer-size"] == "26214400b"
    ])])
    error_message = "Every Frontend container logs with awslogs in non-blocking mode, max-buffer-size 26214400b."
  }

  # Scalelite's nginx writes no access log. A one-off container of the same image writes the
  # include directory (the image's *.nginx files and access_log off) into a task-local volume; nginx reads it read-only
  # and starts after it succeeded; both log to nginx's group.
  assert {
    condition = (
      [for c in jsondecode(aws_ecs_task_definition.service["scalelite-nginx"].container_definitions) : c.name] == ["scalelite-nginx", "nginx-includes"] &&
      [for v in aws_ecs_task_definition.service["scalelite-nginx"].volume : v.name if length(v.efs_volume_configuration) == 0] == ["nginx-includes"] &&
      jsondecode(aws_ecs_task_definition.service["scalelite-nginx"].container_definitions)[1].essential == false &&
      jsondecode(aws_ecs_task_definition.service["scalelite-nginx"].container_definitions)[1].readonlyRootFilesystem == true &&
      jsondecode(aws_ecs_task_definition.service["scalelite-nginx"].container_definitions)[1].image == jsondecode(aws_ecs_task_definition.service["scalelite-nginx"].container_definitions)[0].image &&
      jsondecode(aws_ecs_task_definition.service["scalelite-nginx"].container_definitions)[1].logConfiguration == jsondecode(aws_ecs_task_definition.service["scalelite-nginx"].container_definitions)[0].logConfiguration &&
      jsondecode(aws_ecs_task_definition.service["scalelite-nginx"].container_definitions)[1].mountPoints == [{ containerPath = "/includes", readOnly = false, sourceVolume = "nginx-includes" }] &&
      slice(jsondecode(aws_ecs_task_definition.service["scalelite-nginx"].container_definitions)[1].command, 0, 8) == ["find", "/etc/bigbluebutton/nginx", "-maxdepth", "1", "-name", "*.nginx", "-exec", "awk"] &&
      startswith(jsondecode(aws_ecs_task_definition.service["scalelite-nginx"].container_definitions)[1].command[8], "BEGIN { print \"access_log off;\\nerror_log stderr crit;\" > \"/includes/zz-no-access-log.nginx\" }") &&
      jsondecode(aws_ecs_task_definition.service["scalelite-nginx"].container_definitions)[0].dependsOn == [{ containerName = "nginx-includes", condition = "SUCCESS" }] &&
      contains(jsondecode(aws_ecs_task_definition.service["scalelite-nginx"].container_definitions)[0].mountPoints, { containerPath = "/etc/bigbluebutton/nginx", readOnly = true, sourceVolume = "nginx-includes" }) &&
      alltrue([for k, t in aws_ecs_task_definition.service : length(jsondecode(t.container_definitions)) == 1 if !contains(["scalelite-nginx", "scalelite-recording-importer", "greenlight"], k)])
    )
    error_message = "scalelite-nginx: the one-off nginx-includes container (same image and log, read-only root, exec form) writes access_log off into a task-local volume that nginx mounts read-only at /etc/bigbluebutton/nginx after it succeeded."
  }

  # Landing RC3, finding D11: Greenlight's BigBlueButton API client logs each call URL with its checksum at INFO on a
  # logger of its own. A one-off container of the Greenlight image writes the preload (automation QUIET_API_LOG) into a
  # task-local volume; Greenlight mounts it read-only, requires it through RUBYOPT and starts after it succeeded.
  assert {
    condition = (
      [for c in jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions) : c.name] == ["greenlight", "greenlight-quiet-api-log"] &&
      [for v in aws_ecs_task_definition.service["greenlight"].volume : v.name if length(v.efs_volume_configuration) == 0] == ["greenlight-preload"] &&
      jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[1].essential == false &&
      jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[1].readonlyRootFilesystem == true &&
      jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[1].image == jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[0].image &&
      jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[1].logConfiguration == jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[0].logConfiguration &&
      jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[1].mountPoints == [{ containerPath = "/preload", readOnly = false, sourceVolume = "greenlight-preload" }] &&
      slice(jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[1].entryPoint, 0, 4) == ["ruby", "-e", "File.write(ARGV[0], ARGV[1])", "/preload/quiet_bigbluebutton_api_log.rb"] &&
      strcontains(jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[1].entryPoint[4], "@logger.level = ::Logger::WARN") &&
      jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[0].dependsOn == [{ containerName = "greenlight-quiet-api-log", condition = "SUCCESS" }] &&
      contains(jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[0].mountPoints, { containerPath = "/preload", readOnly = true, sourceVolume = "greenlight-preload" }) &&
      { for e in jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[0].environment : e.name => e.value }["RUBYOPT"] == "-r/preload/quiet_bigbluebutton_api_log.rb"
    )
    error_message = "greenlight: the one-off greenlight-quiet-api-log container writes the preload into a task-local volume that Greenlight mounts read-only at /preload and requires through RUBYOPT after it succeeded."
  }

  # The Scalelite API logs at warn (no signed URLs, secrets or names in its log), the other Rails tasks
  # at info; RECORDING_DISABLED follows recording_services; the database only by PGUSER/PGPASSWORD over TLS.
  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.service["scalelite-api"].container_definitions)[0].environment : e.name => e.value }["RAILS_LOG_LEVEL"] == "warn" &&
      alltrue([for k in ["scalelite-poller", "scalelite-recording-importer"] : { for e in jsondecode(aws_ecs_task_definition.service[k].container_definitions)[0].environment : e.name => e.value }["RAILS_LOG_LEVEL"] == "info"]) &&
      alltrue([for k in ["scalelite-api", "scalelite-recording-importer"] : { for e in jsondecode(aws_ecs_task_definition.service[k].container_definitions)[0].environment : e.name => e.value }["RECORDING_DISABLED"] == "false"]) &&
      alltrue([for k, t in aws_ecs_task_definition.service : alltrue([for e in jsondecode(t.container_definitions)[0].environment : e.name != "DATABASE_URL" || (endswith(e.value, "?sslmode=require") && !strcontains(e.value, "@"))])])
    )
    error_message = "Scalelite API at RAILS_LOG_LEVEL warn, poller and importer at info; RECORDING_DISABLED false while recording; DATABASE_URL without a password, sslmode=require."
  }

  # Each application with its own user and the version of its secret; Greenlight's SMTP key version.
  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.service["scalelite-api"].container_definitions)[0].environment : e.name => e.value }["DATABASE_CREDENTIALS_VERSION"] == "mock-version-scalelite" &&
      { for e in jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[0].environment : e.name => e.value }["DATABASE_CREDENTIALS_VERSION"] == "mock-version-greenlight" &&
      { for e in jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[0].environment : e.name => e.value }["SMTP_CREDENTIALS_VERSION"] == "mock-version-smtp" &&
      [for s in jsondecode(aws_ecs_task_definition.service["scalelite-api"].container_definitions)[0].secrets : s.valueFrom if s.name == "PGUSER"] == ["${run.example_data.app_databases.scalelite.secret_arn}:username::"] &&
      [for s in jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[0].secrets : s.valueFrom if s.name == "PGPASSWORD"] == ["${run.example_data.app_databases.greenlight.secret_arn}:password::"]
    )
    error_message = "Scalelite and Greenlight log in as their own users (their secrets' fields) and carry their secrets' versions; Greenlight carries the SMTP key's version."
  }

  # Each execution role decrypts with the stage key only through Secrets Manager in eu-central-1 and
  # only for exactly the secrets of its container, and reads only those; the key through CloudWatch Logs.
  assert {
    condition = alltrue([for k, expected in {
      "scalelite-api"                = [run.example_data.app_databases.scalelite.secret_arn, run.example_data.secret_arns.scaleliteSecretKeyBase, run.example_data.redis_url_secret_arns.scalelite, run.example_data.secret_arns.scaleliteApiSecret]
      "scalelite-poller"             = [run.example_data.app_databases.scalelite.secret_arn, run.example_data.secret_arns.scaleliteSecretKeyBase, run.example_data.redis_url_secret_arns.scalelite]
      "scalelite-recording-importer" = [run.example_data.app_databases.scalelite.secret_arn, run.example_data.secret_arns.scaleliteSecretKeyBase, run.example_data.redis_url_secret_arns.scalelite, run.example_data.secret_arns.scaleliteApiSecret]
      "greenlight"                   = [run.example_data.app_databases.greenlight.secret_arn, run.example_data.secret_arns.greenlightSecretKeyBase, run.example_data.redis_url_secret_arns.greenlight, run.example_data.secret_arns.scaleliteApiSecret, aws_secretsmanager_secret.smtp.arn]
      "greenlight-setup"             = [run.example_data.app_databases.greenlight.secret_arn, run.example_data.secret_arns.greenlightSecretKeyBase, run.example_data.redis_url_secret_arns.greenlight, run.example_data.secret_arns.scaleliteApiSecret, aws_secretsmanager_secret.admin.arn]
      } : (
      [for st in jsondecode(aws_iam_role_policy.execution[k].policy).Statement : sort(st.Condition.StringEquals["kms:EncryptionContext:SecretARN"]) if try(st.Condition.StringEquals["kms:ViaService"], "") == "secretsmanager.eu-central-1.amazonaws.com"] == [sort(expected)] &&
      [for st in jsondecode(aws_iam_role_policy.execution[k].policy).Statement : st.Action if try(st.Condition.StringEquals["kms:ViaService"], "") == "secretsmanager.eu-central-1.amazonaws.com"] == ["kms:Decrypt"] &&
      [for st in jsondecode(aws_iam_role_policy.execution[k].policy).Statement : sort(st.Resource) if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")] == [sort(expected)] &&
      length([for st in jsondecode(aws_iam_role_policy.execution[k].policy).Statement : 1 if try(st.Condition.StringEquals["kms:ViaService"], "") == "logs.eu-central-1.amazonaws.com" && st.Resource == run.example_data.key_arn]) == 1
    )]) && length([for st in jsondecode(aws_iam_role_policy.execution["scalelite-nginx"].policy).Statement : 1 if strcontains(jsonencode(st), "secretsmanager")]) == 0
    error_message = "Each execution role: kms:Decrypt only via secretsmanager.eu-central-1 with SecretARN = exactly its container's secrets, GetSecretValue on those only, the stage key via CloudWatch Logs; nginx reads no secret."
  }

  # Every execution role pulls only its image's repository; each task role mounts EFS only through its access points,
  # read-only mounts without ClientWrite; poller and setup have no rights.
  assert {
    condition = (
      alltrue([for k, image in { "scalelite-api" = "scalelite-api", "scalelite-nginx" = "scalelite-nginx", "scalelite-poller" = "scalelite-poller", "scalelite-recording-importer" = "scalelite-recording-importer", greenlight = "greenlight", "greenlight-setup" = "greenlight" } : [for st in jsondecode(aws_iam_role_policy.execution[k].policy).Statement : st.Resource if contains(flatten([st.Action]), "ecr:BatchGetImage")] == [run.example_registry.repository_arns[image]]]) &&
      jsondecode(aws_iam_role_policy.task["scalelite-nginx"].policy).Statement == [{ Effect = "Allow", Action = ["elasticfilesystem:ClientMount"], Resource = run.example_data.file_system.arn, Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = run.example_data.file_system.access_points["published"].arn } } }] &&
      [for st in jsondecode(aws_iam_role_policy.task["scalelite-recording-importer"].policy).Statement : st.Condition.StringEquals["elasticfilesystem:AccessPointArn"]] == [run.example_data.file_system.access_points["spool"].arn, run.example_data.file_system.access_points["recordings"].arn] &&
      join(",", keys(aws_iam_role_policy.task)) == "greenlight,scalelite-api,scalelite-nginx,scalelite-recording-importer"
    )
    error_message = "Pull only from the task's own repository; EFS only through the task's access points (nginx read-only); no task policy for poller and setup without debugAccess."
  }

  # Only the db-users helper reads the admin secret; no task, execution or other helper role does.
  assert {
    condition = (
      alltrue([for p in concat(values(aws_iam_role_policy.execution), values(aws_iam_role_policy.task), [aws_iam_role_policy.helper["smtp-password"], aws_iam_role_policy.helper["greenlight-setup"]]) : !strcontains(p.policy, run.example_data.database.admin_secret_arn)]) &&
      [for st in jsondecode(aws_iam_role_policy.helper["db-users"].policy).Statement : sort(st.Resource) if st.Action == "secretsmanager:GetSecretValue"] == [sort([run.example_data.database.admin_secret_arn, run.example_data.app_databases.greenlight.secret_arn, run.example_data.app_databases.scalelite.secret_arn])] &&
      [for st in jsondecode(aws_iam_role_policy.helper["db-users"].policy).Statement : sort(st.Resource) if st.Action == "secretsmanager:PutSecretValue"] == [sort([run.example_data.app_databases.greenlight.secret_arn, run.example_data.app_databases.scalelite.secret_arn])] &&
      [for st in jsondecode(aws_iam_role_policy.helper["db-users"].policy).Statement : st.Resource if st.Action == "rds-data:ExecuteStatement"] == [run.example_data.database.cluster_arn]
    )
    error_message = "The admin secret only in the db-users helper's role; it writes only the two application secrets and runs SQL only on this cluster."
  }

  # The db-users helper's input: the contract of automation dist/environment.json, the users of APP_DATABASES.
  assert {
    condition = jsondecode(aws_lambda_invocation.db_users.input) == {
      ClusterArn       = run.example_data.database.cluster_arn
      MasterSecretArn  = run.example_data.database.admin_secret_arn
      PasswordRotation = "0"
      Users = [
        { Role = "greenlight", Database = "greenlight", SecretArn = run.example_data.app_databases.greenlight.secret_arn, CreateDb = "false" },
        { Role = "scalelite", Database = "scalelite", SecretArn = run.example_data.app_databases.scalelite.secret_arn, CreateDb = "true" },
      ]
    } && aws_lambda_invocation.db_users.lifecycle_scope == "CRUD"
    error_message = "db-users gets ClusterArn, MasterSecretArn, PasswordRotation and both users, on create, update and delete."
  }

  # The Greenlight setup helper may start only the setup task in this cluster and pass only its two roles.
  assert {
    condition = (
      [for st in jsondecode(aws_iam_role_policy.helper["greenlight-setup"].policy).Statement : st if st.Action == "ecs:RunTask"] == [{ Effect = "Allow", Action = "ecs:RunTask", Resource = aws_ecs_task_definition.setup[0].arn, Condition = { ArnEquals = { "ecs:cluster" = run.example_cluster.cluster_arn } } }] &&
      [for st in jsondecode(aws_iam_role_policy.helper["greenlight-setup"].policy).Statement : sort(st.Resource) if st.Action == "iam:PassRole"] == [sort(["arn:aws:iam::123456789012:role/mock-setup-task", "arn:aws:iam::123456789012:role/mock-setup-execution"])] &&
      [for st in jsondecode(aws_iam_role_policy.helper["greenlight-setup"].policy).Statement : st.Condition if st.Action == "iam:PassRole"] == [{ StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }] &&
      jsondecode(aws_lambda_invocation.greenlight_setup[0].input).TaskDefinition == aws_ecs_task_definition.setup[0].arn && jsondecode(aws_lambda_invocation.greenlight_setup[0].input).AdminEmail == "admin@example.com" &&
      jsondecode(aws_lambda_invocation.greenlight_setup[0].input).AssignPublicIp == "ENABLED"
    )
    error_message = "greenlight-setup: RunTask only of the setup task definition in this cluster, PassRole only of its two roles to ECS tasks; its input names that task definition."
  }

  # The SMTP user may send only from noreply@<domain> through the domain identity, and to the administrator's address
  # identity (the SES sandbox checks the recipient too); its helper manages only its keys.
  assert {
    condition = (
      jsondecode(aws_iam_group_policy.smtp.policy).Statement == [{ Effect = "Allow", Action = "ses:SendRawEmail", Resource = ["arn:aws:ses:eu-central-1:123456789012:identity/conference.example.com", "arn:aws:ses:eu-central-1:123456789012:identity/admin@example.com"], Condition = { StringEquals = { "ses:FromAddress" = "noreply@conference.example.com" } } }] &&
      aws_iam_user_group_membership.smtp.groups == toset([aws_iam_group.smtp.name]) &&
      [for st in jsondecode(aws_iam_role_policy.helper["smtp-password"].policy).Statement : st.Resource if contains(flatten([st.Action]), "iam:CreateAccessKey")] == [aws_iam_user.smtp.arn] &&
      jsondecode(aws_lambda_invocation.smtp.input) == { UserName = aws_iam_user.smtp.name, SecretId = aws_secretsmanager_secret.smtp.arn, Region = "eu-central-1" }
    )
    error_message = "The SMTP group sends only from noreply@<domain>; the helper makes keys only for its user and writes only its secret."
  }

  # Every helper: its own role and log group, Node.js 24 on arm64 from the automation build, one call at a time, no retry.
  assert {
    condition = alltrue([for k, f in aws_lambda_function.helper :
      f.runtime == "nodejs24.x" && f.architectures == tolist(["arm64"]) && f.reserved_concurrent_executions == 1 && f.timeout == 900 && f.role == aws_iam_role.helper[k].arn &&
      f.logging_config[0].log_group == "/bbb/example/${k}-helper" && aws_lambda_function_event_invoke_config.helper[k].maximum_retry_attempts == 0 &&
      length([for st in jsondecode(aws_iam_role_policy.helper[k].policy).Statement : 1 if try(st.Condition.StringEquals["kms:ViaService"], "") == "logs.eu-central-1.amazonaws.com"]) == 1
    ]) && alltrue([for i in [aws_lambda_invocation.db_users, aws_lambda_invocation.smtp, aws_lambda_invocation.greenlight_setup[0]] : i.lifecycle_scope == "CRUD"])
    error_message = "Each helper: nodejs24.x arm64, reserved concurrency 1, 900 s, its own role and log group, the stage key via CloudWatch Logs, no retry; called on create, update and delete."
  }

  # The administrator's first password: generated, write-only (never in the state); the SMTP secret only from the helper.
  assert {
    condition     = aws_secretsmanager_secret_version.admin.secret_string == null && aws_secretsmanager_secret_version.admin.secret_string_wo_version != null && aws_secretsmanager_secret.smtp.kms_key_id == run.example_data.key_arn && aws_secretsmanager_secret.admin.kms_key_id == run.example_data.key_arn
    error_message = "The administrator's secret value is write-only; both secrets under the stage key."
  }

  # The services: Fargate on public subnets with a public IPv4 and the task group (no NAT), the
  # circuit breaker with rollback; poller and importer one task at a time; ECS Exec only with debugAccess.
  assert {
    condition = alltrue([for k, s in merge(aws_ecs_service.scalelite, { "scalelite-nginx" = aws_ecs_service.nginx[0], greenlight = aws_ecs_service.greenlight[0] }) :
      s.cluster == run.example_cluster.cluster_arn && s.desired_count == 1 && s.capacity_provider_strategy == toset([{ capacity_provider = "FARGATE", weight = 1, base = 0 }]) &&
      s.network_configuration[0].assign_public_ip && s.network_configuration[0].security_groups == toset([run.example_network.security_group_ids["tasks"]]) &&
      s.network_configuration[0].subnets == toset(run.example_network.public_subnet_ids) && s.deployment_circuit_breaker[0].enable && s.deployment_circuit_breaker[0].rollback &&
      !s.enable_execute_command && s.platform_version == "1.4.0" &&
      (contains(["scalelite-poller", "scalelite-recording-importer"], k) ? s.deployment_minimum_healthy_percent == 0 && s.deployment_maximum_percent == 100 : s.deployment_minimum_healthy_percent == 100 && s.deployment_maximum_percent == 200)
    ]) && length(aws_ecs_service.scalelite) == 3
    error_message = "Five Fargate services with a public IPv4 in the public subnets behind the task group, circuit breaker with rollback, poller and importer 0-100, no ECS Exec."
  }

  # The load balancer targets and Service Connect: nginx and Greenlight behind both ALBs (Greenlight inside only for its
  # callbacks); the API
  # serves scalelite-api, nginx calls it.
  assert {
    condition = (
      toset([for l in aws_ecs_service.nginx[0].load_balancer : l.target_group_arn]) == toset([aws_lb_target_group.this["scalelite-nginx"].arn, aws_lb_target_group.this["scalelite-nginx-internal"].arn]) &&
      [for l in aws_ecs_service.greenlight[0].load_balancer : l.target_group_arn] == [aws_lb_target_group.this["greenlight"].arn, aws_lb_target_group.this["greenlight-internal"].arn] &&
      aws_ecs_service.scalelite["scalelite-api"].service_connect_configuration[0].service[0].client_alias[0].dns_name == "scalelite-api" &&
      aws_ecs_service.scalelite["scalelite-api"].service_connect_configuration[0].namespace == run.example_cluster.namespace.arn &&
      length(aws_ecs_service.nginx[0].service_connect_configuration[0].service) == 0 && length(aws_ecs_service.greenlight[0].service_connect_configuration) == 0 &&
      length(aws_ecs_service.scalelite["scalelite-poller"].service_connect_configuration) == 0 &&
      alltrue([for t in aws_lb_target_group.this : t.target_type == "ip" && t.protocol == "HTTP" && t.health_check[0].matcher == "200" && t.deregistration_delay == "30"])
    )
    error_message = "nginx in both Scalelite target groups, Greenlight in its two; Service Connect: the API serves scalelite-api, nginx is a client, the others do without."
  }

  # Greenlight under its public name, Scalelite over HTTPS under its public name (the private zone inside the VPC).
  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[0].environment : e.name => e.value }["URL_HOST"] == "conference.conference.example.com" &&
      { for e in jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[0].environment : e.name => e.value }["BIGBLUEBUTTON_ENDPOINT"] == "https://scalelite.conference.example.com/bigbluebutton/api/" &&
      { for e in jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[0].environment : e.name => e.value }["SMTP_SENDER_EMAIL"] == "noreply@conference.example.com" &&
      { for e in jsondecode(aws_ecs_task_definition.setup[0].container_definitions)[0].environment : e.name => e.value }["SITE_SETTINGS"] == "{\"RegistrationMethod\":\"invite\",\"DefaultRecordingVisibility\":\"Unpublished\",\"BrandingImage\":\"data:image/svg+xml;base64,${filebase64("../assets/greenlight/demo-logo.svg")}\"}"
    )
    error_message = "Greenlight at conference.<domain>, Scalelite at https://scalelite.<domain>, mail from noreply@<domain>; the setup sets registration invite, recordings unpublished and the demo logo."
  }

  # Landing RC2A, finding D4: the setup task names Scalelite as the service does, never the vendor's test server.
  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.setup[0].container_definitions)[0].environment : e.name => e.value }["BIGBLUEBUTTON_ENDPOINT"] == { for e in jsondecode(aws_ecs_task_definition.service["greenlight"].container_definitions)[0].environment : e.name => e.value }["BIGBLUEBUTTON_ENDPOINT"] &&
      [for s in jsondecode(aws_ecs_task_definition.setup[0].container_definitions)[0].secrets : s.valueFrom if s.name == "BIGBLUEBUTTON_SECRET"] == [run.example_data.secret_arns.scaleliteApiSecret]
    )
    error_message = "The setup task: BIGBLUEBUTTON_ENDPOINT as the Greenlight service, BIGBLUEBUTTON_SECRET as an ECS secret of scaleliteApiSecret."
  }

  # Landing RC2A, finding D1: the importer starts after a one-off container of its image created its work directory.
  assert {
    condition = (
      [for c in jsondecode(aws_ecs_task_definition.service["scalelite-recording-importer"].container_definitions) : c.name] == ["scalelite-recording-importer", "recording-work-dir"] &&
      jsondecode(aws_ecs_task_definition.service["scalelite-recording-importer"].container_definitions)[1].command == ["mkdir", "-p", "-m", "750", { for e in jsondecode(aws_ecs_task_definition.service["scalelite-recording-importer"].container_definitions)[0].environment : e.name => e.value }["RECORDING_WORK_DIR"]] &&
      jsondecode(aws_ecs_task_definition.service["scalelite-recording-importer"].container_definitions)[1].mountPoints == [{ containerPath = "/mnt/recordings", readOnly = false, sourceVolume = "efs-1" }] &&
      jsondecode(aws_ecs_task_definition.service["scalelite-recording-importer"].container_definitions)[1].essential == false &&
      jsondecode(aws_ecs_task_definition.service["scalelite-recording-importer"].container_definitions)[1].readonlyRootFilesystem == true &&
      jsondecode(aws_ecs_task_definition.service["scalelite-recording-importer"].container_definitions)[1].image == jsondecode(aws_ecs_task_definition.service["scalelite-recording-importer"].container_definitions)[0].image &&
      jsondecode(aws_ecs_task_definition.service["scalelite-recording-importer"].container_definitions)[0].dependsOn == [{ containerName = "recording-work-dir", condition = "SUCCESS" }]
    )
    error_message = "scalelite-recording-importer: the one-off recording-work-dir container (same image, read-only root) runs mkdir -p -m 750 <RECORDING_WORK_DIR> on the recordings volume; the importer starts after it succeeded."
  }
}

# The switches of the config: WAF, access logs of the public ALB only, ECS Exec, and a stage that keeps its data.
run "options" {
  module {
    source = "./modules/frontend"
  }

  variables {
    config             = merge(run.example_config.config, { waf = true, albAccessLogs = true, debugAccess = true, retainData = true, greenlight = merge(run.example_config.config.greenlight, { brandingImage = "https://logo.example.org/a.png?x=1&y=<2>" }) })
    recording_services = false
    network            = run.example_network
    data               = run.example_data
    registry           = { images = run.example_registry.images, repository_arns = run.example_registry.repository_arns, pull = run.example_registry.pull }
    cluster            = { cluster_name = run.example_cluster.cluster_name, cluster_arn = run.example_cluster.cluster_arn, namespace = run.example_cluster.namespace }
    eks_addons         = run.example_config.eks_addons
  }

  assert {
    condition = (
      length(aws_wafv2_web_acl.this) == 1 && aws_wafv2_web_acl.this[0].scope == "REGIONAL" && aws_wafv2_web_acl_association.this[0].resource_arn == aws_lb.public.arn &&
      [for r in aws_wafv2_web_acl.this[0].rule : r.name if r.priority == 0] == ["rate-per-ip"] &&
      one([for r in aws_wafv2_web_acl.this[0].rule : r.statement[0].rate_based_statement[0] if r.priority == 0]).limit == 2000 &&
      toset([for r in aws_wafv2_web_acl.this[0].rule : r.name if r.priority > 0]) == toset(["AWSManagedRulesKnownBadInputsRuleSet", "AWSManagedRulesAmazonIpReputationList"]) &&
      alltrue([for v in concat(aws_wafv2_web_acl.this[0].visibility_config, flatten([for r in aws_wafv2_web_acl.this[0].rule : r.visibility_config])) : !v.sampled_requests_enabled])
    )
    error_message = "waf: a regional web ACL on the public ALB with the rate rule (2000 per IP) and two AWS managed rule groups, no sampled requests."
  }

  # Landing RC2A: greenlight.brandingImage reaches SITE_SETTINGS as the CDK app writes it (cdk/test/frontend.test.ts:
  # the same value), with &, < and > unescaped.
  assert {
    condition     = { for e in jsondecode(aws_ecs_task_definition.setup[0].container_definitions)[0].environment : e.name => e.value }["SITE_SETTINGS"] == "{\"RegistrationMethod\":\"invite\",\"DefaultRecordingVisibility\":\"Unpublished\",\"BrandingImage\":\"https://logo.example.org/a.png?x=1&y=<2>\"}"
    error_message = "SITE_SETTINGS carries greenlight.brandingImage as JSON.stringify writes it."
  }

  # The public ALB logs to a private, TLS-only bucket; the internal ALB never logs.
  assert {
    condition = (
      aws_lb.public.access_logs[0].enabled && aws_lb.public.access_logs[0].prefix == "alb" && aws_lb.public.access_logs[0].bucket == aws_s3_bucket.access_logs[0].id &&
      length(aws_lb.internal.access_logs) == 0 &&
      aws_s3_bucket_public_access_block.access_logs[0].block_public_acls && aws_s3_bucket_public_access_block.access_logs[0].block_public_policy &&
      aws_s3_bucket_public_access_block.access_logs[0].ignore_public_acls && aws_s3_bucket_public_access_block.access_logs[0].restrict_public_buckets &&
      one(aws_s3_bucket_lifecycle_configuration.access_logs[0].rule).expiration[0].days == 7 && !aws_s3_bucket.access_logs[0].force_destroy &&
      one([for st in jsondecode(aws_s3_bucket_policy.access_logs[0].policy).Statement : st.Condition if st.Effect == "Deny"]) == { Bool = { "aws:SecureTransport" = "false" } } &&
      alltrue([for st in jsondecode(aws_s3_bucket_policy.access_logs[0].policy).Statement : st.Effect == "Deny" || try(st.Principal.AWS, "") != "*"])
    )
    error_message = "albAccessLogs: the public ALB logs to a bucket with Block Public Access, TLS only, expiry after logRetentionDays, no Allow to *, kept with retainData; the internal ALB never logs."
  }

  # retainData: deletion protection on both ALBs, the log groups and secrets kept; debugAccess: ECS Exec on the services
  # (task roles with the ssmmessages channel), never for the setup task; RECORDING_DISABLED without recording services.
  assert {
    condition = (
      aws_lb.public.enable_deletion_protection && aws_lb.internal.enable_deletion_protection &&
      alltrue([for g in concat(values(aws_cloudwatch_log_group.task), values(aws_cloudwatch_log_group.helper)) : g.skip_destroy]) &&
      aws_secretsmanager_secret.admin.recovery_window_in_days == 30 &&
      alltrue([for s in merge(aws_ecs_service.scalelite, { n = aws_ecs_service.nginx[0], g = aws_ecs_service.greenlight[0] }) : s.enable_execute_command]) &&
      join(",", keys(aws_iam_role_policy.task)) == "greenlight,scalelite-api,scalelite-nginx,scalelite-poller,scalelite-recording-importer" &&
      alltrue([for p in aws_iam_role_policy.task : strcontains(p.policy, "ssmmessages:OpenDataChannel")]) &&
      { for e in jsondecode(aws_ecs_task_definition.service["scalelite-api"].container_definitions)[0].environment : e.name => e.value }["RECORDING_DISABLED"] == "true"
    )
    error_message = "retainData keeps ALBs, log groups and secrets; debugAccess gives the five services ECS Exec, not the setup task; RECORDING_DISABLED true without recording services."
  }
}

# Landing E05 (owner-order: 2026-12-02, EKS landing plan row E05): platform eks in its preview. The facts of
# cdk/test/eks-frontend.test.ts that Terraform shows on its own; parity-check compares every manifest with the CDK app.
run "eks_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name        = "eks"
    config_dir  = "../config/valid"
    eks_preview = true
  }
}

run "eks_network" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.eks_config.config
    recording_services = run.eks_config.recording_services
  }
}

run "eks_data" {
  module {
    source = "./modules/data"
  }

  variables {
    config             = run.eks_config.config
    recording_services = run.eks_config.recording_services
    network            = run.eks_network
  }
}

run "eks_registry" {
  module {
    source = "./modules/registry"
  }

  variables {
    config = run.eks_config.config
    images = run.eks_config.images.by_key
    tags   = run.eks_config.tags
  }
}

run "eks" {
  module {
    source = "./modules/frontend"
  }

  variables {
    config             = run.eks_config.config
    recording_services = run.eks_config.recording_services
    network            = run.eks_network
    data               = run.eks_data
    registry           = { images = run.eks_registry.images, repository_arns = run.eks_registry.repository_arns, pull = run.eks_registry.pull }
    cluster = {
      cluster_name = null, cluster_arn = null, namespace = null
      eks          = { cluster_name = "bbb-eks", endpoint = "https://ABC.gr7.eu-central-1.eks.amazonaws.com", ca_data = "Q0E=", applier_function = "bbb-eks-k8s-apply" }
    }
    eks_addons = run.eks_config.eks_addons
  }

  # No ECS task, service, setup task or setup helper; the load balancers and target groups stay, tagged for the bindings.
  assert {
    condition = (
      length(aws_ecs_task_definition.service) == 0 && length(aws_ecs_task_definition.setup) == 0 && length(aws_ecs_service.scalelite) == 0 &&
      length(aws_ecs_service.nginx) == 0 && length(aws_ecs_service.greenlight) == 0 && length(aws_lambda_invocation.greenlight_setup) == 0 &&
      keys(aws_lambda_function.helper) == ["db-users", "smtp-password"] && length(aws_iam_role.task) == 0 && length(aws_iam_role.execution) == 0 &&
      alltrue([for g in aws_lb_target_group.this : g.tags["eks:eks-cluster-name"] == "bbb-eks"]) && length(aws_lb_target_group.this) == 4
    )
    error_message = "With platform eks the Frontend module builds no ECS resource and tags the four target groups with eks:eks-cluster-name."
  }

  # Three calls of the Cluster layer's applier, in order: everything but Greenlight, the setup Job, Greenlight.
  assert {
    condition = (
      [for i in [aws_lambda_invocation.k8s_frontend[0], aws_lambda_invocation.k8s_setup[0], aws_lambda_invocation.k8s_greenlight[0]] : length(jsondecode(jsondecode(i.input).Manifests))] == [35, 1, 3] &&
      [for m in jsondecode(jsondecode(aws_lambda_invocation.k8s_setup[0].input).Manifests) : "${m.kind} ${m.metadata.name}"] == ["Job greenlight-setup"] &&
      [for m in jsondecode(jsondecode(aws_lambda_invocation.k8s_greenlight[0].input).Manifests) : "${m.kind} ${m.metadata.name}"] == ["Deployment greenlight", "TargetGroupBinding greenlight", "TargetGroupBinding greenlight-internal"] &&
      alltrue([for i in [aws_lambda_invocation.k8s_frontend[0], aws_lambda_invocation.k8s_setup[0], aws_lambda_invocation.k8s_greenlight[0]] : i.function_name == "bbb-eks-k8s-apply" && i.lifecycle_scope == "CRUD"]) &&
      # Landing E11: each call names exactly the target groups of its own bindings, and keeps its objects on delete.
      alltrue([for i in [aws_lambda_invocation.k8s_frontend[0], aws_lambda_invocation.k8s_setup[0], aws_lambda_invocation.k8s_greenlight[0]] :
        sort(jsondecode(jsondecode(i.input).TargetGroups)) == sort([for m in jsondecode(jsondecode(i.input).Manifests) : m.spec.targetGroupARN if m.kind == "TargetGroupBinding"]) && jsondecode(i.input).OnDelete == "keep"
      ]) && length(jsondecode(jsondecode(aws_lambda_invocation.k8s_frontend[0].input).TargetGroups)) == 2
    )
    error_message = "The applier gets the Frontend objects in three calls: 35 objects without Greenlight (landing F2: no kube-system policy), the Job greenlight-setup, then Greenlight's Deployment and bindings."
  }

  # Landing F6: the setup Job (backoffLimit 0) and no other pod is kept from Karpenter's voluntary disruption.
  assert {
    condition = (
      jsonencode({ for m in concat(local.k8s_base, local.k8s_setup, local.k8s_greenlight) : "${m.kind} ${m.metadata.name}" => try(m.spec.template.metadata.annotations, null) if can(m.spec.template) }) == jsonencode(merge(
        { for n in ["scalelite-api", "scalelite-nginx", "scalelite-poller", "scalelite-recording-importer", "greenlight"] : "Deployment ${n}" => null },
        { "Job greenlight-setup" = { "karpenter.sh/do-not-disrupt" = "true" } }
      )) &&
      [for m in concat(local.k8s_base, local.k8s_setup, local.k8s_greenlight) : "${m.kind} ${m.metadata.name}" if strcontains(jsonencode(m), "do-not-disrupt")] == ["Job greenlight-setup"]
    )
    error_message = "Only the pod template of the Job greenlight-setup carries karpenter.sh/do-not-disrupt \"true\"."
  }

  # No secret value: no Secret object, the SecretProviderClasses name only ARNs of the Data layer and the stage's own secrets.
  assert {
    condition = (
      length([for m in local.k8s_base : m if m.kind == "Secret"]) == 0 &&
      [for m in local.k8s_base : m.metadata.name if m.kind == "SecretProviderClass"] == ["scalelite-api", "scalelite-poller", "scalelite-recording-importer", "greenlight", "greenlight-setup"] &&
      alltrue(flatten([for m in local.k8s_base : [for o in jsondecode(m.spec.parameters.objects) : contains(concat(values(run.eks_data.secret_arns), values(run.eks_data.redis_url_secret_arns), [for d in values(run.eks_data.app_databases) : d.secret_arn], [aws_secretsmanager_secret.smtp.arn, aws_secretsmanager_secret.admin.arn]), o.objectName)] if m.kind == "SecretProviderClass"]))
    )
    error_message = "The SecretProviderClasses hold ARNs of the stage's secrets only, and no Secret object is applied."
  }

  # Pod Identity: one role per workload with secrets, in bbb-frontend; the add-ons at the versions of eks.lock.json.
  assert {
    condition = (
      keys(aws_eks_pod_identity_association.this) == ["greenlight", "greenlight-setup", "scalelite-api", "scalelite-poller", "scalelite-recording-importer"] &&
      alltrue([for a in aws_eks_pod_identity_association.this : a.namespace == "bbb-frontend" && a.cluster_name == "bbb-eks"]) &&
      aws_eks_addon.efs_csi[0].addon_version == run.eks_config.eks_addons["aws-efs-csi-driver"] && [for p in aws_eks_addon.efs_csi[0].pod_identity_association : p.service_account] == ["efs-csi-node-sa"] &&
      aws_eks_addon.secrets_store[0].addon_version == run.eks_config.eks_addons["aws-secrets-store-csi-driver-provider"] &&
      jsondecode(aws_eks_addon.secrets_store[0].configuration_values) == { "secrets-store-csi-driver" = { syncSecret = { enabled = true } } }
    )
    error_message = "Pod Identity associations per workload with secrets; the EFS CSI and Secrets Store add-ons at their pinned versions."
  }

  # Landing E09 (cdk/test/eks-operations.test.ts): the container logs. Four log groups with the stage retention and
  # key, the add-on amazon-cloudwatch-observability at its pinned version with the Pod Identity of cloudwatch-agent,
  # writing to this cluster's container log groups only.
  assert {
    condition = (
      [for k, g in aws_cloudwatch_log_group.container : g.name] == [for n in ["application", "dataplane", "host", "performance"] : "/aws/containerinsights/bbb-eks/${n}"] &&
      alltrue([for g in aws_cloudwatch_log_group.container : g.retention_in_days == run.eks_config.config.logRetentionDays && g.kms_key_id == run.eks_data.key_arn]) &&
      aws_eks_addon.observability[0].addon_version == run.eks_config.eks_addons["amazon-cloudwatch-observability"] &&
      jsondecode(aws_eks_addon.observability[0].configuration_values) == { containerLogs = { enabled = true }, manager = { applicationSignals = { autoMonitor = { monitorAllServices = false } } } } &&
      [for p in aws_eks_addon.observability[0].pod_identity_association : p.service_account] == ["cloudwatch-agent"] &&
      [for s in jsondecode(aws_iam_role_policy.observability[0].policy).Statement : s.Resource] == ["arn:aws:logs:eu-central-1:123456789012:log-group:/aws/containerinsights/bbb-eks/*", "*", run.eks_data.key_arn] &&
      jsondecode(aws_iam_role_policy.observability[0].policy).Statement[1].Action == ["ec2:DescribeTags", "ec2:DescribeVolumes", "logs:DescribeLogGroups"] &&
      jsondecode(aws_iam_role_policy.observability[0].policy).Statement[2].Condition.StringEquals["kms:ViaService"] == "logs.eu-central-1.amazonaws.com"
    )
    error_message = "Container logs: the four /aws/containerinsights/bbb-eks groups with retention and key, the observability add-on with its Pod Identity, writes on those groups only."
  }

  # Without recording.offHost the EFS CSI role names the four frontend access points and nothing else.
  assert {
    condition = (
      length(jsondecode(aws_iam_role_policy.efs_csi[0].policy).Statement[0].Condition.StringEquals["elasticfilesystem:AccessPointArn"]) == 4 &&
      length(jsondecode(aws_iam_role_policy.efs_csi[0].policy).Statement[1].Condition.StringEquals["elasticfilesystem:AccessPointArn"]) == 3
    )
    error_message = "Without recording.offHost the EFS CSI role mounts the four frontend access points and writes on three."
  }

  # Landing F4 (PE1c finding F4; the rules of cdk/test/frontend-images.test.ts on the same fixture): every pod against
  # what its pinned image needs at start. The facts were read at the digest images.lock.json pins and the pod runs; Pod
  # Security restricted; a port below 1024 has the pod sysctl net.ipv4.ip_unprivileged_port_start; every path the
  # workload writes is under a writable mount, or writable for the pod's uid and gid by its owner and mode in the image
  # with every listed directory above it searchable; an emptyDir on image files the start reads is filled by an init
  # container; a seed container copies the image's own files of the path its volume is mounted at.
  assert {
    condition = alltrue(flatten([for k, w in jsondecode(file("../cdk/test/fixtures/frontend-images.json")).workloads : [
      for pod in [jsondecode(local.k8s_pod[k])] : [
        for f in [jsondecode(file("../cdk/test/fixtures/frontend-images.json")).images[w.image]] : [
          f.ref == jsondecode(file("../images.lock.json")).images[w.image].ref,
          endswith(pod.containers[0].image, "@${split("@", f.ref)[1]}"),
          pod.securityContext.runAsNonRoot == true && pod.securityContext.runAsUser != 0,
          [for p in w.listens : p >= 1024 || tonumber(coalesce(one([for s in try(pod.securityContext.sysctls, []) : s.value if s.name == "net.ipv4.ip_unprivileged_port_start"]), "1024")) <= p],
          [for p in w.writes : anytrue([for m in pod.containers[0].volumeMounts : !m.readOnly && (m.mountPath == p || startswith(p, "${m.mountPath}/"))]) || anytrue([for e in f.paths : e.path == p && e.owner != null]) && alltrue([
            # The digit of the owner, the group or the others: 2 is write, 1 is search.
            for e in f.paths : e.owner == null ? true : e.path == p || startswith(p, "${e.path}/") ? floor(tonumber(substr(e.mode, length(e.mode) - 3 + (pod.securityContext.runAsUser == e.owner[0] ? 0 : pod.securityContext.runAsGroup == e.owner[1] ? 1 : 2), 1)) / (e.path == p ? 2 : 1)) % 2 == 1 : true
          ])],
          [for m in pod.containers[0].volumeMounts : length([for e in f.paths : e if e.content && (e.path == m.mountPath || startswith(e.path, "${m.mountPath}/"))]) == 0 || !anytrue([for v in pod.volumes : v.name == m.name && can(v.emptyDir)]) || anytrue([for i in pod.initContainers : anytrue([for x in i.volumeMounts : x.name == m.name && !x.readOnly])])],
          [for i in pod.initContainers : !endswith(i.name, "-seed") || i.image == pod.containers[0].image && !i.volumeMounts[0].readOnly && i.command == ["cp", "-R", "${one([for m in pod.containers[0].volumeMounts : m.mountPath if m.name == i.volumeMounts[0].name])}/.", i.volumeMounts[0].mountPath]],
        ]
      ]
    ]])) && sort(keys(jsondecode(file("../cdk/test/fixtures/frontend-images.json")).workloads)) == sort(keys(local.k8s_pod))
    error_message = "Landing F4: a Frontend pod does not fit the facts of its pinned image (cdk/test/fixtures/frontend-images.json): digest, non-root, port below 1024 without the sysctl, a written path its user cannot write, an emptyDir hiding image files without an init container filling it, or a seed container."
  }

  # Landing F5 (PE1d finding F5; the rules of cdk/test/frontend-images.test.ts on the same fixture): every pod has
  # enableServiceLinks false; no variable kubelet sets anyway (its Service default/kubernetes, port https 443) hides a
  # name the workload's start reads; and the variables the module's Services would set with links (X_SERVICE_HOST,
  # X_SERVICE_PORT, X_SERVICE_PORT_<name>, X_PORT, X_PORT_<port>_<PROTOCOL> with _PROTO, _PORT, _ADDR) hide exactly the
  # names of env.collisions, unless the pod sets the name itself.
  assert {
    condition = alltrue([for k, p in local.k8s_pod : try(jsondecode(p).enableServiceLinks, null) == false]) && alltrue(flatten([
      for env in [jsondecode(file("../cdk/test/fixtures/frontend-images.json")).env] : [
        # Variable name => the Services that set it; the first entry is kubelet's own Service kubernetes.
        for links in [{ for l in flatten([for m in concat([{ metadata = { name = "kubernetes", namespace = "bbb-frontend" }, spec = { ports = [{ name = "https", port = 443, protocol = "TCP" }] } }], [for o in local.k8s_base : o if o.kind == "Service"]) : [
          for x in [upper(replace(m.metadata.name, "-", "_"))] : [for v in concat(["${x}_SERVICE_HOST", "${x}_SERVICE_PORT", "${x}_PORT"], flatten([for p in m.spec.ports : concat(
            try(p.name, null) == null ? [] : ["${x}_SERVICE_PORT_${upper(replace(p.name, "-", "_"))}"],
            [for suffix in ["", "_PROTO", "_PORT", "_ADDR"] : "${x}_PORT_${p.port}_${upper(try(p.protocol, "TCP"))}${suffix}"],
          )])) : { v = v, s = m.metadata.name }]
          ] if m.metadata.namespace == "bbb-frontend"]) : l.v => l.s... }] : [
          for read in [{ for k, w in env.workloads : k => [for r in distinct(concat(w.app == null ? [] : env.apps[w.app], keys(w.start))) : r if !contains([for e in jsondecode(local.k8s_pod[k]).containers[0].env : e.name], r)] }] : [
            sort(keys(env.workloads)) == sort(keys(local.k8s_pod)),
            # With links: exactly the fixture's collisions.
            sort(flatten([for k, rs in read : [for r in rs : "${k} ${r} ${[for s in links[r] : s if s != "kubernetes"][0]}" if length([for s in lookup(links, r, []) : s if s != "kubernetes"]) > 0]])) == sort([for c in env.collisions : "${c.workload} ${c.variable} ${c.service}"]),
            # Without links (enableServiceLinks false): only kubelet's own variables, none of them read by a start.
            flatten([for k, rs in read : [for r in rs : r if contains(lookup(links, r, []), "kubernetes")]]) == [],
          ]
        ]
      ]
    ]))
    error_message = "Landing F5: a Frontend pod lacks enableServiceLinks false, or a Kubernetes service-link variable hides a name its start reads other than those of env.collisions in cdk/test/fixtures/frontend-images.json."
  }
}

# Landing E09 (E06b-verify finding 1): with recording.offHost the EFS CSI node plugin mounts the slots' handoff access
# point too (ClientMount and ClientWrite), the one the Data layer makes for it.
run "eks_offhost_data" {
  module {
    source = "./modules/data"
  }

  variables {
    config             = merge(run.eks_config.config, { recording = { offHost = true } })
    recording_services = run.eks_config.recording_services
    network            = run.eks_network
  }
}

run "eks_offhost" {
  module {
    source = "./modules/frontend"
  }

  variables {
    config             = merge(run.eks_config.config, { recording = { offHost = true } })
    recording_services = run.eks_config.recording_services
    network            = run.eks_network
    data               = run.eks_offhost_data
    registry           = { images = run.eks_registry.images, repository_arns = run.eks_registry.repository_arns, pull = run.eks_registry.pull }
    cluster = {
      cluster_name = null, cluster_arn = null, namespace = null
      eks          = { cluster_name = "bbb-eks", endpoint = "https://ABC.gr7.eu-central-1.eks.amazonaws.com", ca_data = "Q0E=", applier_function = "bbb-eks-k8s-apply" }
    }
    eks_addons = run.eks_config.eks_addons
  }

  assert {
    condition = (
      [for s in jsondecode(aws_iam_role_policy.efs_csi[0].policy).Statement : s.Action] == ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"] &&
      jsondecode(aws_iam_role_policy.efs_csi[0].policy).Statement[0].Condition.StringEquals["elasticfilesystem:AccessPointArn"] == concat([for n in ["spool", "recordings", "published", "greenlight"] : run.eks_offhost_data.file_system.access_points[n].arn], [run.eks_offhost_data.file_system.access_points["handoff"].arn]) &&
      jsondecode(aws_iam_role_policy.efs_csi[0].policy).Statement[1].Condition.StringEquals["elasticfilesystem:AccessPointArn"] == concat([for n in ["spool", "recordings", "greenlight"] : run.eks_offhost_data.file_system.access_points[n].arn], [run.eks_offhost_data.file_system.access_points["handoff"].arn])
    )
    error_message = "With recording.offHost the EFS CSI role mounts and writes the handoff access point of the Data layer as well."
  }
}
