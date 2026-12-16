# terraform test, offline (owner-order: 2026-11-15): modules/scaler with the mock AWS provider,
# applied against the mock (no AWS call), on fixed outputs of the network and data layers. The assertions are those of
# cdk/test/scaler.test.ts; tools/parity-check.mjs
# compares the whole layer with the CDK template, with and without the recording parts.

mock_provider "aws" {
  source = "./tests/mocks"
}

variables {
  # The outputs of modules/network and modules/data the layer reads, as fixed values.
  network = {
    isolated_subnet_ids   = ["subnet-00000000000000001", "subnet-00000000000000002"]
    security_group_ids    = { probe = "sg-00000000000000001", recordingFiles = "sg-00000000000000002", tasks = "sg-00000000000000003" }
    own_hosts_prefix_list = { id = "pl-0123456789abcdef0", arn = "arn:aws:ec2:eu-central-1:123456789012:prefix-list/pl-0123456789abcdef0" }
  }
  data = {
    key_arn     = "arn:aws:kms:eu-central-1:123456789012:key/00000000-0000-0000-0000-000000000001"
    secret_arns = { scaleliteApiSecret = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:scalelite-AbCdEf", bbbSharedSecret = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:bbb-AbCdEf", livekitApiSecret = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:livekit-AbCdEf" }
    file_system = {
      arn = "arn:aws:elasticfilesystem:eu-central-1:123456789012:file-system/fs-00000000000000001"
      access_points = {
        recordings  = { id = "fsap-00000000000000001", arn = "arn:aws:elasticfilesystem:eu-central-1:123456789012:access-point/fsap-00000000000000001" }
        unpublished = { id = "fsap-00000000000000002", arn = "arn:aws:elasticfilesystem:eu-central-1:123456789012:access-point/fsap-00000000000000002" }
      }
    }
    database = { cluster_identifier = "bbb-example" }
    cache    = { id = "bbb-example" }
  }
  # What the alarms and the dashboard name of modules/frontend and modules/media, as fixed values.
  frontend = {
    load_balancers = { public = "app/mock-public/0000000000000001", internal = "app/mock-internal/0000000000000002" }
    target_groups = {
      "scalelite-nginx"          = "targetgroup/mock-scalelite/0000000000000001"
      "scalelite-nginx-internal" = "targetgroup/mock-scalelite-int/0000000000000002"
      greenlight                 = "targetgroup/mock-greenlight/0000000000000003"
    }
    services       = { for s in ["greenlight", "scalelite-api", "scalelite-nginx", "scalelite-poller", "scalelite-recording-importer"] : s => "bbb-example-${s}" }
    desired_counts = { for s in ["greenlight", "scalelite-api", "scalelite-nginx", "scalelite-poller", "scalelite-recording-importer"] : s => 1 }
  }
  media = {
    turn = { load_balancer = "net/mock-turn/0000000000000003", target_groups = { tcp = "targetgroup/mock-turn-tcp/0000000000000004", udp = "targetgroup/mock-turn-udp/0000000000000005" }, group = "mock-turn-group" }
  }
  # The network without the recording files group (a Network layer that does not record).
  network_without_files = {
    isolated_subnet_ids   = ["subnet-00000000000000001", "subnet-00000000000000002"]
    security_group_ids    = { probe = "sg-00000000000000001" }
    own_hosts_prefix_list = { id = "pl-0123456789abcdef0", arn = "arn:aws:ec2:eu-central-1:123456789012:prefix-list/pl-0123456789abcdef0" }
  }
}

# What a test tells apart gets an ARN of its own (the mock file gives every resource of a type the same one).
override_resource {
  target = aws_lambda_function.scaler
  values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-scaler" }
}

override_resource {
  target = aws_lambda_function.probe
  values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-probe" }
}

override_resource {
  target = aws_lambda_function.retention_probe[0]
  values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-retention-probe" }
}

override_resource {
  target = aws_lambda_function.recording_files[0]
  values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-recording-files" }
}

override_resource {
  target = aws_lambda_function.retention[0]
  values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-retention" }
}

override_resource {
  target = aws_sns_topic.this
  values = { arn = "arn:aws:sns:eu-central-1:123456789012:mock-topic" }
}

override_resource {
  target = aws_cloudwatch_event_rule.lifecycle
  values = { arn = "arn:aws:events:eu-central-1:123456789012:rule/mock-lifecycle" }
}

override_resource {
  target = aws_cloudwatch_event_rule.instance_state
  values = { arn = "arn:aws:events:eu-central-1:123456789012:rule/mock-instance-state" }
}

override_resource {
  target = aws_scheduler_schedule_group.this
  values = { arn = "arn:aws:scheduler:eu-central-1:123456789012:schedule-group/mock" }
}

override_resource {
  target = aws_iam_role.schedule
  values = { arn = "arn:aws:iam::123456789012:role/mock-schedule" }
}

override_resource {
  target = aws_iam_role.retention_schedule[0]
  values = { arn = "arn:aws:iam::123456789012:role/mock-retention-schedule" }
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

run "example" {
  module {
    source = "./modules/scaler"
  }

  variables {
    config             = run.example_config.config
    recording_services = run.example_config.recording_services
  }

  # Five functions from the one automation zip: Node.js 24 on arm64, the scaler's timeout below the minute, reserved
  # concurrency 1, 5, 1, 2 and 1 (10 of the app's 15 with the five deploy helpers).
  assert {
    condition = (
      length(distinct([for f in [aws_lambda_function.scaler, aws_lambda_function.probe, aws_lambda_function.retention_probe[0], aws_lambda_function.recording_files[0], aws_lambda_function.retention[0]] : "${f.runtime}/${join(",", f.architectures)}/${f.source_code_hash}/${f.filename}"])) == 1 &&
      aws_lambda_function.scaler.runtime == "nodejs24.x" && aws_lambda_function.scaler.architectures == tolist(["arm64"]) &&
      [for f in [aws_lambda_function.scaler, aws_lambda_function.probe, aws_lambda_function.retention_probe[0], aws_lambda_function.recording_files[0], aws_lambda_function.retention[0]] : "${f.handler}:${f.timeout}:${f.reserved_concurrent_executions}"] ==
      ["index.scaler:50:1", "index.probe:15:5", "index.probe:15:2", "index.recordingFiles:300:1", "index.retention:900:1"]
    )
    error_message = "Scaler 50 s/1, probe 15 s/5, retention probe 15 s/2, recording files 300 s/1, retention 900 s/1, all Node.js 24 arm64 from automation/dist/automation.zip."
  }

  # The probe's reserved concurrency is one above the calls the scaler has in flight (hosts asked at once times
  # calls per host, automation/dist/environment.json scalerProbeCalls), else the probe throttles and hosts are unknown.
  assert {
    condition = (
      jsondecode(file("../automation/dist/environment.json")).scalerProbeCalls.hostsAtOnce >= 1 &&
      aws_lambda_function.probe.reserved_concurrent_executions >= 1 + jsondecode(file("../automation/dist/environment.json")).scalerProbeCalls.hostsAtOnce * jsondecode(file("../automation/dist/environment.json")).scalerProbeCalls.callsPerHost
    )
    error_message = "The probe's reserved concurrency is below 1 + the scaler's probe calls in flight (scalerProbeCalls in automation/dist/environment.json)."
  }

  # The scaler and the retention run outside the VPC; both probes in the isolated subnets with the probe group; the
  # recording files function there with its own group and only the access point /recordings/unpublished mounted.
  assert {
    condition = (
      length(aws_lambda_function.scaler.vpc_config) == 0 && length(aws_lambda_function.retention[0].vpc_config) == 0 &&
      alltrue([for f in [aws_lambda_function.probe, aws_lambda_function.retention_probe[0]] : f.vpc_config[0].subnet_ids == toset(var.network.isolated_subnet_ids) && f.vpc_config[0].security_group_ids == toset(["sg-00000000000000001"])]) &&
      aws_lambda_function.recording_files[0].vpc_config[0].subnet_ids == toset(var.network.isolated_subnet_ids) && aws_lambda_function.recording_files[0].vpc_config[0].security_group_ids == toset(["sg-00000000000000002"]) &&
      aws_lambda_function.recording_files[0].file_system_config[0].arn == var.data.file_system.access_points.unpublished.arn &&
      aws_lambda_function.recording_files[0].file_system_config[0].local_mount_path == "/mnt/unpublished" &&
      alltrue([for f in [aws_lambda_function.scaler, aws_lambda_function.probe, aws_lambda_function.retention_probe[0], aws_lambda_function.retention[0]] : length(f.file_system_config) == 0])
    )
    error_message = "Scaler and retention outside the VPC; probes in the isolated subnets with the probe group; recording files with its own group and the unpublished access point at /mnt/unpublished."
  }

  # Configured only through the environment the handlers read: names, ARNs and values, no secret value.
  assert {
    condition = (
      aws_lambda_function.scaler.environment[0].variables["PROBE_FUNCTION"] == aws_lambda_function.probe.function_name &&
      aws_lambda_function.scaler.environment[0].variables["SCALELITE_SECRET_ARN"] == var.data.secret_arns.scaleliteApiSecret &&
      aws_lambda_function.scaler.environment[0].variables["BBB_SECRET_ARN"] == var.data.secret_arns.bbbSharedSecret &&
      aws_lambda_function.scaler.environment[0].variables["TOPIC_ARN"] == aws_sns_topic.this.arn &&
      aws_lambda_function.scaler.environment[0].variables["HOOK_NAME"] == "bbb-drain" && aws_lambda_function.scaler.environment[0].variables["LAUNCH_HOOK_NAME"] == "bbb-warm-up" &&
      aws_lambda_function.scaler.environment[0].variables["METRIC_NAMESPACE"] == "BBB/Cluster" && aws_lambda_function.scaler.environment[0].variables["STAGE"] == "example" &&
      aws_lambda_function.scaler.environment[0].variables["OWN_HOSTS_LIST_ID"] == var.network.own_hosts_prefix_list.id &&
      jsondecode(aws_lambda_function.scaler.environment[0].variables["SCALER_PARAMS"]) == merge(run.example_config.config.scaler, { generation = "g1", minHosts = 1, maxHosts = 3, maintenance = run.example_config.config.maintenance }) &&
      aws_lambda_function.probe.environment[0].variables == tomap({ PROBE_DOMAIN = "conference.example.com", PROBE_VPC_CIDR = "10.20.0.0/16", PROBE_CALLS = "scaler", PROBE_CHAT_MESSAGE = jsonencode(run.example_config.config.maintenance.chatMessage) }) &&
      aws_lambda_function.retention_probe[0].environment[0].variables["PROBE_CALLS"] == "retention" &&
      aws_lambda_function.retention_probe[0].environment[0].variables["PROBE_CHAT_MESSAGE"] == "null" &&
      aws_lambda_function.retention[0].environment[0].variables["PROBE_FUNCTION"] == aws_lambda_function.retention_probe[0].function_name &&
      aws_lambda_function.retention[0].environment[0].variables["FILES_FUNCTION"] == aws_lambda_function.recording_files[0].function_name &&
      jsondecode(aws_lambda_function.retention[0].environment[0].variables["RETENTION_PARAMS"]) == { days = 30, maxPerRun = 100 } &&
      !contains(keys(aws_lambda_function.retention[0].environment[0].variables), "BBB_SECRET_ARN") &&
      aws_lambda_function.recording_files[0].environment[0].variables == tomap({ FILES_ROOT = "/mnt/unpublished" })
    )
    error_message = "The scaler's, probes', retention's and recording files' environment as the handlers read it (automation/dist/environment.json)."
  }

  # The scaler's rights: reads where no resource form exists; writes only on this stage's slot groups,
  # tags only under bbb:scaler:; one topic, two secrets, the probe; no ECS, Route 53 or IAM right.
  assert {
    condition = (
      length([for s in jsondecode(aws_iam_role_policy.scaler.policy).Statement : s if anytrue([for a in flatten([s.Action]) : startswith(a, "ecs:") || startswith(a, "iam:") || startswith(a, "route53:")])]) == 0 &&
      alltrue([for s in jsondecode(aws_iam_role_policy.scaler.policy).Statement : s.Condition == {
        StringEquals = { "aws:ResourceTag/project" = "scalable-bigbluebutton", "aws:ResourceTag/stage" = "example" }, Null = { "aws:ResourceTag/bbb:slot" = "false" }
        } && s.Resource == "arn:aws:autoscaling:eu-central-1:123456789012:autoScalingGroup:*:autoScalingGroupName/*"
      if contains(flatten([s.Action]), "autoscaling:SetDesiredCapacity")]) &&
      one([for s in jsondecode(aws_iam_role_policy.scaler.policy).Statement : s.Condition["ForAllValues:StringLike"]["aws:TagKeys"] if contains(flatten([s.Action]), "autoscaling:CreateOrUpdateTags")]) == ["bbb:scaler:*"] &&
      flatten([one([for s in jsondecode(aws_iam_role_policy.scaler.policy).Statement : s.Resource if contains(flatten([s.Action]), "lambda:InvokeFunction")])]) == [aws_lambda_function.probe.arn] &&
      toset(one([for s in jsondecode(aws_iam_role_policy.scaler.policy).Statement : s.Resource if contains(flatten([s.Action]), "secretsmanager:GetSecretValue")])) == toset([var.data.secret_arns.scaleliteApiSecret, var.data.secret_arns.bbbSharedSecret]) &&
      one([for s in jsondecode(aws_iam_role_policy.scaler.policy).Statement : s.Resource if contains(flatten([s.Action]), "sns:Publish")]) == aws_sns_topic.this.arn &&
      one([for s in jsondecode(aws_iam_role_policy.scaler.policy).Statement : s.Resource if contains(flatten([s.Action]), "ec2:DescribeInstances")]) == "*" &&
      contains(one([for s in jsondecode(aws_iam_role_policy.scaler.policy).Statement : s.Action if contains(flatten([s.Action]), "ec2:DescribeInstances")]), "ec2:DescribeManagedPrefixLists") &&
      # Landing S1-05b: the entries of the one prefix list, read and changed; no other EC2 action anywhere.
      [for s in jsondecode(aws_iam_role_policy.scaler.policy).Statement : s if contains(flatten([s.Action]), "ec2:ModifyManagedPrefixList")] == [
        { Effect = "Allow", Action = ["ec2:GetManagedPrefixListEntries", "ec2:ModifyManagedPrefixList"], Resource = var.network.own_hosts_prefix_list.arn }
      ] &&
      toset(flatten([for s in jsondecode(aws_iam_role_policy.scaler.policy).Statement : [for a in flatten([s.Action]) : a if startswith(a, "ec2:")]])) == toset(["ec2:DescribeInstances", "ec2:DescribeManagedPrefixLists", "ec2:GetManagedPrefixListEntries", "ec2:ModifyManagedPrefixList"])
    )
    error_message = "Scaler: slot group writes only with project, stage and bbb:slot, its own tags only, invoke only the probe, two secrets, one topic, one prefix list; no ECS, IAM or Route 53."
  }

  # Each probe: its log streams, the log key and the VPC interfaces, nothing else. The retention run: no Auto Scaling,
  # ELB, EC2 or BigBlueButton secret, and it invokes only its probe and the recording files function.
  assert {
    condition = (
      alltrue([for p in [aws_iam_role_policy.probe, aws_iam_role_policy.retention_probe[0]] : length(jsondecode(p.policy).Statement) == 3]) &&
      length([for s in jsondecode(aws_iam_role_policy.retention[0].policy).Statement : s if anytrue([for a in flatten([s.Action]) : startswith(a, "autoscaling:") || startswith(a, "ec2:") || startswith(a, "elasticloadbalancing:")])]) == 0 &&
      one([for s in jsondecode(aws_iam_role_policy.retention[0].policy).Statement : s.Resource if contains(flatten([s.Action]), "secretsmanager:GetSecretValue")]) == var.data.secret_arns.scaleliteApiSecret &&
      toset(one([for s in jsondecode(aws_iam_role_policy.retention[0].policy).Statement : s.Resource if contains(flatten([s.Action]), "lambda:InvokeFunction")])) == toset([aws_lambda_function.recording_files[0].arn, aws_lambda_function.retention_probe[0].arn])
    )
    error_message = "Probes: logs, log key and VPC interfaces only; retention: Scalelite's secret only, invokes only its probe and the recording files function."
  }

  # The recording files function mounts and writes only through the access point /recordings/unpublished.
  assert {
    condition = one([for s in jsondecode(aws_iam_role_policy.recording_files[0].policy).Statement : s if anytrue([for a in flatten([s.Action]) : startswith(a, "elasticfilesystem:")])]) == {
      Effect    = "Allow", Action = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"], Resource = var.data.file_system.arn
      Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = var.data.file_system.access_points.unpublished.arn } }
    }
    error_message = "Recording files: ClientMount and ClientWrite on the file system only through the unpublished access point; no ClientRootAccess."
  }

  # Every statement on the stage key holds it to one service: logs for the log groups, Secrets
  # Manager to read a secret, SNS to publish to the topic.
  assert {
    condition = alltrue(flatten([for p in [aws_iam_role_policy.scaler, aws_iam_role_policy.probe, aws_iam_role_policy.retention_probe[0], aws_iam_role_policy.recording_files[0], aws_iam_role_policy.retention[0]] : [
      for s in jsondecode(p.policy).Statement : contains([
        "logs.eu-central-1.amazonaws.com:kms:Decrypt,kms:GenerateDataKey",
        "secretsmanager.eu-central-1.amazonaws.com:kms:Decrypt",
        "sns.eu-central-1.amazonaws.com:kms:Decrypt,kms:GenerateDataKey*",
      ], "${try(s.Condition.StringEquals["kms:ViaService"], "none")}:${join(",", flatten([s.Action]))}") && s.Resource == var.data.key_arn
      if anytrue([for a in flatten([s.Action]) : startswith(a, "kms:")])
    ]])) && length([for s in jsondecode(aws_iam_role_policy.recording_files[0].policy).Statement : s if anytrue([for a in flatten([s.Action]) : startswith(a, "kms:")])]) == 1
    error_message = "The stage key only through CloudWatch Logs (Decrypt, GenerateDataKey), Secrets Manager (Decrypt) or SNS (Decrypt, GenerateDataKey*)."
  }

  # The schedule roles may start only their function, and only for this stage's schedule group.
  assert {
    condition = (
      alltrue([for r in [aws_iam_role.schedule, aws_iam_role.retention_schedule[0]] : jsondecode(r.assume_role_policy).Statement[0].Condition == {
        StringEquals = { "aws:SourceAccount" = "123456789012" }, ArnEquals = { "aws:SourceArn" = aws_scheduler_schedule_group.this.arn }
      } && jsondecode(r.assume_role_policy).Statement[0].Principal.Service == "scheduler.amazonaws.com"]) &&
      jsondecode(aws_iam_role_policy.schedule.policy).Statement == [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.scaler.arn }] &&
      jsondecode(aws_iam_role_policy.retention_schedule[0].policy).Statement == [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.retention[0].arn }]
    )
    error_message = "Schedule roles: scheduler.amazonaws.com of this account for this group only; each may invoke only its function."
  }

  # Every minute, no retry, events older than a minute dropped; the retention run at 03:15 in the configured zone with
  # three delivery retries within the hour; an extra run on each hook event of this stage's slot groups.
  assert {
    condition = (
      aws_scheduler_schedule.scaler.schedule_expression == "rate(1 minute)" && aws_scheduler_schedule.scaler.flexible_time_window[0].mode == "OFF" &&
      aws_scheduler_schedule.scaler.group_name == "bbb-example-scaler" && aws_scheduler_schedule.scaler.target[0].arn == aws_lambda_function.scaler.arn &&
      aws_scheduler_schedule.scaler.target[0].role_arn == aws_iam_role.schedule.arn && jsondecode(aws_scheduler_schedule.scaler.target[0].input) == { source = "schedule" } &&
      aws_scheduler_schedule.scaler.target[0].retry_policy[0].maximum_retry_attempts == 0 && aws_scheduler_schedule.scaler.target[0].retry_policy[0].maximum_event_age_in_seconds == 60 &&
      aws_lambda_function_event_invoke_config.scaler.maximum_retry_attempts == 0 && aws_lambda_function_event_invoke_config.scaler.maximum_event_age_in_seconds == 60 &&
      aws_scheduler_schedule.retention[0].schedule_expression == "cron(15 3 * * ? *)" && aws_scheduler_schedule.retention[0].schedule_expression_timezone == "Europe/Berlin" &&
      aws_scheduler_schedule.retention[0].target[0].arn == aws_lambda_function.retention[0].arn && jsondecode(aws_scheduler_schedule.retention[0].target[0].input) == { mode = "retention" } &&
      aws_scheduler_schedule.retention[0].target[0].retry_policy[0].maximum_retry_attempts == 3 && aws_scheduler_schedule.retention[0].target[0].retry_policy[0].maximum_event_age_in_seconds == 3600 &&
      aws_lambda_function_event_invoke_config.retention[0].maximum_retry_attempts == 0 && aws_lambda_function_event_invoke_config.retention[0].maximum_event_age_in_seconds == 3600
    )
    error_message = "Scaler every minute (window off, no retry, 60 s); retention cron(15 3 * * ? *) in Europe/Berlin, 3 retries within 3600 s, no Lambda retry."
  }

  assert {
    condition = (
      jsondecode(aws_cloudwatch_event_rule.lifecycle.event_pattern) == {
        source = ["aws.autoscaling"], "detail-type" = ["EC2 Instance-terminate Lifecycle Action", "EC2 Instance-launch Lifecycle Action"]
        detail = { LifecycleHookName = ["bbb-drain", "bbb-warm-up"], AutoScalingGroupName = [{ prefix = "Bbb-example-Media-" }] }
      } &&
      aws_cloudwatch_event_target.lifecycle.arn == aws_lambda_function.scaler.arn && aws_cloudwatch_event_target.lifecycle.rule == aws_cloudwatch_event_rule.lifecycle.name &&
      aws_cloudwatch_event_target.lifecycle.retry_policy[0].maximum_retry_attempts == 0 && aws_cloudwatch_event_target.lifecycle.retry_policy[0].maximum_event_age_in_seconds == 60 &&
      aws_lambda_permission.lifecycle.principal == "events.amazonaws.com" && aws_lambda_permission.lifecycle.source_arn == aws_cloudwatch_event_rule.lifecycle.arn &&
      aws_lambda_permission.lifecycle.function_name == aws_lambda_function.scaler.arn
    )
    error_message = "Lifecycle rule: both hooks of the groups Bbb-example-Media-*, to the scaler without retry; only this rule may invoke it."
  }

  # Landing S1-05b: one more run on each EC2 start or stop, for the prefix list of own hosts.
  assert {
    condition = (
      jsondecode(aws_cloudwatch_event_rule.instance_state.event_pattern) == {
        source = ["aws.ec2"], "detail-type" = ["EC2 Instance State-change Notification"], detail = { state = ["running", "stopping", "shutting-down"] }
      } &&
      aws_cloudwatch_event_target.instance_state.arn == aws_lambda_function.scaler.arn && aws_cloudwatch_event_target.instance_state.rule == aws_cloudwatch_event_rule.instance_state.name &&
      aws_cloudwatch_event_target.instance_state.retry_policy[0].maximum_retry_attempts == 0 && aws_cloudwatch_event_target.instance_state.retry_policy[0].maximum_event_age_in_seconds == 60 &&
      aws_lambda_permission.instance_state.principal == "events.amazonaws.com" && aws_lambda_permission.instance_state.source_arn == aws_cloudwatch_event_rule.instance_state.arn &&
      aws_lambda_permission.instance_state.function_name == aws_lambda_function.scaler.arn
    )
    error_message = "Instance state rule: EC2 running, stopping and shutting-down to the scaler without retry, with its own permission."
  }

  # The topic: the stage key, TLS only, CloudWatch publishes only for this stage's alarms (the scaler's and,
  # bbb-example-frontend-*, -data-*, -media-*); the owner's address.
  assert {
    condition = (
      aws_sns_topic.this.kms_master_key_id == var.data.key_arn &&
      jsondecode(aws_sns_topic_policy.this.policy).Statement == [
        { Sid = "AllowPublishThroughSSLOnly", Effect = "Deny", Principal = "*", Action = "sns:Publish", Resource = aws_sns_topic.this.arn, Condition = { Bool = { "aws:SecureTransport" = "false" } } },
        { Sid = "1", Effect = "Allow", Principal = { Service = "cloudwatch.amazonaws.com" }, Action = "sns:Publish", Resource = aws_sns_topic.this.arn, Condition = {
          StringEquals = { "aws:SourceAccount" = "123456789012" }, ArnLike = { "aws:SourceArn" = [for f in ["scaler", "frontend", "data", "media"] : "arn:aws:cloudwatch:eu-central-1:123456789012:alarm:bbb-example-${f}-*"] }
        } },
      ] &&
      aws_sns_topic_subscription.email.protocol == "email" && aws_sns_topic_subscription.email.endpoint == "ops@example.com" && aws_sns_topic_subscription.email.topic_arn == aws_sns_topic.this.arn
    )
    error_message = "Topic under the stage key, publishing only over TLS and by CloudWatch for the bbb-example-{scaler,frontend,data,media}-* alarms; ops@example.com subscribed."
  }

  # Ten alarms of the scaler to the topic (probe-throttles; host-too-old, rule 10d, owner-order 2026-11-18). The two absence alarms: no data is missing, not breaching, and
  # INSUFFICIENT_DATA notifies too; every other alarm treats no data as fine.
  assert {
    condition = (
      { for k, a in aws_cloudwatch_metric_alarm.this : k => "${a.alarm_name} ${a.namespace}/${a.metric_name} ${a.statistic} ${a.period} ${a.comparison_operator} ${a.threshold} ${a.evaluation_periods}/${coalesce(a.datapoints_to_alarm, 0)} ${a.treat_missing_data} ${length(a.insufficient_data_actions)}" } == {
        errors              = "bbb-example-scaler-errors AWS/Lambda/Errors Sum 300 GreaterThanOrEqualToThreshold 1 1/0 notBreaching 0"
        "heartbeat-missing" = "bbb-example-scaler-heartbeat-missing BBB/Cluster/ScalerHeartbeat SampleCount 60 LessThanThreshold 1 5/5 missing 1"
        "probe-errors"      = "bbb-example-scaler-probe-errors AWS/Lambda/Errors Sum 300 GreaterThanOrEqualToThreshold 5 1/0 notBreaching 0"
        "probe-throttles"   = "bbb-example-scaler-probe-throttles AWS/Lambda/Throttles Sum 300 GreaterThanOrEqualToThreshold 3 1/0 notBreaching 0"
        "drain-too-long"    = "bbb-example-scaler-drain-too-long BBB/Cluster/DrainHours Maximum 300 GreaterThanThreshold 12 1/0 notBreaching 0"
        "generation-empty"  = "bbb-example-scaler-generation-empty BBB/Cluster/RetiringHosts Maximum 60 LessThanOrEqualToThreshold 0 3/3 notBreaching 0"
        "start-failed"      = "bbb-example-scaler-start-failed BBB/Cluster/BrokenSlots Maximum 60 GreaterThanThreshold 0 1/0 notBreaching 0"
        "own-hosts-drift"   = "bbb-example-scaler-own-hosts-drift BBB/Cluster/OwnHostsDrift Maximum 60 GreaterThanThreshold 0 3/3 notBreaching 0"
        "host-too-old"      = "bbb-example-scaler-host-too-old BBB/Cluster/OverdueHosts Maximum 3600 GreaterThanThreshold 0 1/0 notBreaching 0"
        "retention-errors"  = "bbb-example-scaler-retention-errors AWS/Lambda/Errors Sum 3600 GreaterThanOrEqualToThreshold 1 1/0 notBreaching 0"
        "retention-missing" = "bbb-example-scaler-retention-missing BBB/Cluster/RecordingsExpired SampleCount 86400 LessThanThreshold 1 2/2 missing 1"
      } &&
      alltrue([for a in aws_cloudwatch_metric_alarm.this : a.alarm_actions == toset([aws_sns_topic.this.arn]) && toset(a.insufficient_data_actions) == toset(a.treat_missing_data == "missing" ? [aws_sns_topic.this.arn] : [])]) &&
      aws_cloudwatch_metric_alarm.this["errors"].dimensions == tomap({ FunctionName = aws_lambda_function.scaler.function_name }) &&
      aws_cloudwatch_metric_alarm.this["probe-errors"].dimensions == tomap({ FunctionName = aws_lambda_function.probe.function_name }) &&
      aws_cloudwatch_metric_alarm.this["probe-throttles"].dimensions == tomap({ FunctionName = aws_lambda_function.probe.function_name }) &&
      aws_cloudwatch_metric_alarm.this["retention-errors"].dimensions == tomap({ FunctionName = aws_lambda_function.retention[0].function_name }) &&
      alltrue([for a in aws_cloudwatch_metric_alarm.this : a.dimensions == tomap({ Stage = "example" }) if a.namespace == "BBB/Cluster"])
    )
    error_message = "Ten alarms with the CDK app's metrics, statistics, periods, thresholds and missing-data treatment; INSUFFICIENT_DATA notifies only for the two absence alarms."
  }

  # The alarms of the front end, the data stores and TURN, as cdk/lib/operations.ts builds them:
  # metric, statistic, period, operator, threshold, periods/datapoints and missing data, each to the topic only.
  assert {
    condition = (
      { for k, a in aws_cloudwatch_metric_alarm.ops : k => "${a.alarm_name} ${coalesce(a.namespace, "math")}/${coalesce(a.metric_name, "-")} ${coalesce(a.statistic, "-")} ${coalesce(a.period, 0)} ${a.comparison_operator} ${a.threshold} ${a.evaluation_periods}/${a.datapoints_to_alarm} ${a.treat_missing_data}" } == {
        "frontend-5xx"                                = "bbb-example-frontend-5xx math/- - 0 GreaterThanThreshold 5 3/2 notBreaching"
        "frontend-greenlight-targets"                 = "bbb-example-frontend-greenlight-targets AWS/ApplicationELB/HealthyHostCount Minimum 60 LessThanThreshold 1 3/3 breaching"
        "frontend-scalelite-targets"                  = "bbb-example-frontend-scalelite-targets AWS/ApplicationELB/HealthyHostCount Minimum 60 LessThanThreshold 1 3/3 breaching"
        "frontend-scalelite-internal-targets"         = "bbb-example-frontend-scalelite-internal-targets AWS/ApplicationELB/HealthyHostCount Minimum 60 LessThanThreshold 1 3/3 breaching"
        "frontend-greenlight-tasks"                   = "bbb-example-frontend-greenlight-tasks ECS/ContainerInsights/RunningTaskCount Maximum 60 LessThanThreshold 1 5/5 breaching"
        "frontend-scalelite-api-tasks"                = "bbb-example-frontend-scalelite-api-tasks ECS/ContainerInsights/RunningTaskCount Maximum 60 LessThanThreshold 1 5/5 breaching"
        "frontend-scalelite-nginx-tasks"              = "bbb-example-frontend-scalelite-nginx-tasks ECS/ContainerInsights/RunningTaskCount Maximum 60 LessThanThreshold 1 5/5 breaching"
        "frontend-scalelite-poller-tasks"             = "bbb-example-frontend-scalelite-poller-tasks ECS/ContainerInsights/RunningTaskCount Maximum 60 LessThanThreshold 1 5/5 breaching"
        "frontend-scalelite-recording-importer-tasks" = "bbb-example-frontend-scalelite-recording-importer-tasks ECS/ContainerInsights/RunningTaskCount Maximum 60 LessThanThreshold 1 5/5 breaching"
        "data-aurora-capacity"                        = "bbb-example-data-aurora-capacity AWS/RDS/ServerlessDatabaseCapacity Minimum 300 GreaterThanOrEqualToThreshold 2 3/3 notBreaching"
        "data-aurora-cpu"                             = "bbb-example-data-aurora-cpu AWS/RDS/CPUUtilization Average 300 GreaterThanThreshold 90 3/3 notBreaching"
        "data-valkey-cpu-001"                         = "bbb-example-data-valkey-cpu-001 AWS/ElastiCache/EngineCPUUtilization Average 300 GreaterThanThreshold 80 3/3 notBreaching"
        "data-valkey-cpu-002"                         = "bbb-example-data-valkey-cpu-002 AWS/ElastiCache/EngineCPUUtilization Average 300 GreaterThanThreshold 80 3/3 notBreaching"
        "data-valkey-memory-001"                      = "bbb-example-data-valkey-memory-001 AWS/ElastiCache/DatabaseMemoryUsagePercentage Maximum 300 GreaterThanThreshold 80 3/3 notBreaching"
        "data-valkey-memory-002"                      = "bbb-example-data-valkey-memory-002 AWS/ElastiCache/DatabaseMemoryUsagePercentage Maximum 300 GreaterThanThreshold 80 3/3 notBreaching"
        "media-turn-targets"                          = "bbb-example-media-turn-targets math/- - 0 GreaterThanThreshold 0 10/5 breaching"
        "media-turn-cpu"                              = "bbb-example-media-turn-cpu AWS/EC2/CPUUtilization Maximum 300 GreaterThanThreshold 80 3/3 notBreaching"
      } &&
      alltrue([for a in aws_cloudwatch_metric_alarm.ops : a.alarm_actions == toset([aws_sns_topic.this.arn]) && length(coalesce(a.insufficient_data_actions, [])) + length(coalesce(a.ok_actions, [])) == 0])
    )
    error_message = "Seventeen alarms of the front end, the data stores and TURN with the CDK app's metrics, statistics, periods, thresholds and missing data, each to the topic only."
  }

  # Their dimensions: the full names of the load balancers and target groups, the services in the cluster bbb-example,
  # the Aurora writer, the Valkey nodes <id>-001 and -002; and the 5xx rate's expression over the public ALB's counts.
  assert {
    condition = (
      aws_cloudwatch_metric_alarm.ops["frontend-greenlight-targets"].dimensions == tomap({ LoadBalancer = var.frontend.load_balancers.public, TargetGroup = var.frontend.target_groups.greenlight }) &&
      aws_cloudwatch_metric_alarm.ops["frontend-scalelite-targets"].dimensions == tomap({ LoadBalancer = var.frontend.load_balancers.public, TargetGroup = var.frontend.target_groups["scalelite-nginx"] }) &&
      aws_cloudwatch_metric_alarm.ops["frontend-scalelite-internal-targets"].dimensions == tomap({ LoadBalancer = var.frontend.load_balancers.internal, TargetGroup = var.frontend.target_groups["scalelite-nginx-internal"] }) &&
      alltrue([for s, name in var.frontend.services : aws_cloudwatch_metric_alarm.ops["frontend-${s}-tasks"].dimensions == tomap({ ClusterName = "bbb-example", ServiceName = name })]) &&
      aws_cloudwatch_metric_alarm.ops["data-aurora-capacity"].dimensions == tomap({ DBClusterIdentifier = "bbb-example", Role = "WRITER" }) &&
      aws_cloudwatch_metric_alarm.ops["data-aurora-cpu"].dimensions == tomap({ DBClusterIdentifier = "bbb-example", Role = "WRITER" }) &&
      alltrue([for n in ["001", "002"] : aws_cloudwatch_metric_alarm.ops["data-valkey-cpu-${n}"].dimensions == tomap({ CacheClusterId = "bbb-example-${n}" }) && aws_cloudwatch_metric_alarm.ops["data-valkey-memory-${n}"].dimensions == tomap({ CacheClusterId = "bbb-example-${n}" })]) &&
      # TURN: the group's desired capacity minus the lower healthy count of the TLS and the UDP target group (landing
      # RC5, finding D14: a fixed threshold of turn.hosts breached at once after every scale-out); the CPU of the TURN hosts.
      # No desired capacity data is 0, not turn.hosts (landing S1-06k): the minutes before a new stage's group and NLB
      # existed do not breach. A minute counts only from the group's 6th minute with desired capacity data on, 5 of 10
      # periods (landing S1-06l, TF-REC: the first host was healthy 5 minutes after the group, and 5 of 5 mailed).
      { for q in aws_cloudwatch_metric_alarm.ops["media-turn-targets"].metric_query : q.id => q.expression != null && q.expression != "" ? "${q.expression} ${q.return_data}" : "${q.metric[0].namespace}/${q.metric[0].metric_name} ${q.metric[0].stat} ${q.metric[0].period} ${try(q.metric[0].dimensions["LoadBalancer"], "")} ${try(q.metric[0].dimensions["TargetGroup"], q.metric[0].dimensions["AutoScalingGroupName"])} ${q.return_data}" } == {
        expr_1  = "IF(RUNNING_SUM(FILL(desired, 0) > 0) >= 6, FILL(desired, 0) - MIN([FILL(tls, 0), FILL(udp, 0)]), 0) true"
        desired = "AWS/AutoScaling/GroupDesiredCapacity Maximum 60  mock-turn-group false"
        tls     = "AWS/NetworkELB/HealthyHostCount Minimum 60 net/mock-turn/0000000000000003 targetgroup/mock-turn-tcp/0000000000000004 false"
        udp     = "AWS/NetworkELB/HealthyHostCount Minimum 60 net/mock-turn/0000000000000003 targetgroup/mock-turn-udp/0000000000000005 false"
      } &&
      aws_cloudwatch_metric_alarm.ops["media-turn-cpu"].dimensions == tomap({ AutoScalingGroupName = "mock-turn-group" }) &&
      { for q in aws_cloudwatch_metric_alarm.ops["frontend-5xx"].metric_query : q.id => q.expression != null && q.expression != "" ? "${q.expression} ${q.return_data}" : "${q.metric[0].namespace}/${q.metric[0].metric_name} ${q.metric[0].stat} ${q.metric[0].period} ${q.metric[0].dimensions["LoadBalancer"]} ${q.return_data}" } == {
        expr_1   = "IF(requests >= 50, 100 * (FILL(elb, 0) + FILL(target, 0)) / requests, 0) true"
        requests = "AWS/ApplicationELB/RequestCount Sum 300 app/mock-public/0000000000000001 false"
        elb      = "AWS/ApplicationELB/HTTPCode_ELB_5XX_Count Sum 300 app/mock-public/0000000000000001 false"
        target   = "AWS/ApplicationELB/HTTPCode_Target_5XX_Count Sum 300 app/mock-public/0000000000000001 false"
      }
    )
    error_message = "Alarm dimensions: the load balancers' and target groups' full names, ClusterName bbb-example with each service, the Aurora writer, Valkey nodes 001 and 002, both TURN target groups and the TURN group; the 5xx rate over the public ALB."
  }

  # The dashboard bbb-example: a JSON body with its ten widgets in order, each metric line names its namespace and
  # metric, and every dimension value is one the alarms watch.
  assert {
    condition = (
      aws_cloudwatch_dashboard.this.dashboard_name == "bbb-example" &&
      [for w in jsondecode(aws_cloudwatch_dashboard.this.dashboard_body).widgets : w.properties.title] == [
        "BigBlueButton hosts and seats", "Scaler and probe", "Public load balancer: requests and 5xx", "Public load balancer: response time",
        "Fargate running tasks", "Fargate CPU (% of the task size)", "Aurora writer: capacity (ACU), CPU % and connections", "Valkey: engine CPU and memory (%)",
        "TURN load balancer: healthy hosts and bytes", "Recording retention (nightly)",
      ] &&
      [for w in jsondecode(aws_cloudwatch_dashboard.this.dashboard_body).widgets : join(",", [for m in w.properties.metrics : "${m[0]}/${m[1]}"])] == [
        "BBB/Cluster/ActiveHosts,BBB/Cluster/StartingHosts,BBB/Cluster/CordonedHosts,BBB/Cluster/RetiringHosts,BBB/Cluster/FreeSeats,BBB/Cluster/TotalLoad",
        "AWS/Lambda/Errors,AWS/Lambda/Errors,AWS/Lambda/Throttles,AWS/Lambda/Duration",
        "AWS/ApplicationELB/HTTPCode_ELB_5XX_Count,AWS/ApplicationELB/HTTPCode_Target_5XX_Count,AWS/ApplicationELB/RequestCount",
        "AWS/ApplicationELB/TargetResponseTime,AWS/ApplicationELB/TargetResponseTime",
        join(",", [for s in range(5) : "ECS/ContainerInsights/RunningTaskCount"]),
        join(",", [for s in range(5) : "AWS/ECS/CPUUtilization"]),
        "AWS/RDS/ServerlessDatabaseCapacity,AWS/RDS/CPUUtilization,AWS/RDS/DatabaseConnections",
        "AWS/ElastiCache/EngineCPUUtilization,AWS/ElastiCache/DatabaseMemoryUsagePercentage,AWS/ElastiCache/EngineCPUUtilization,AWS/ElastiCache/DatabaseMemoryUsagePercentage",
        "AWS/NetworkELB/HealthyHostCount,AWS/NetworkELB/HealthyHostCount,AWS/NetworkELB/ProcessedBytes",
        "BBB/Cluster/RecordingsStored,BBB/Cluster/RecordingsDeleted,BBB/Cluster/RetentionErrors",
      ] &&
      toset(flatten([for w in jsondecode(aws_cloudwatch_dashboard.this.dashboard_body).widgets : [for m in w.properties.metrics : [for i in range(3, length(m) - 1, 2) : m[i]]]])) == toset(concat(
        ["example", aws_lambda_function.scaler.function_name, aws_lambda_function.probe.function_name, var.frontend.load_balancers.public, "bbb-example", "WRITER", "bbb-example-001", "bbb-example-002"],
        values(var.frontend.services), [var.media.turn.load_balancer, var.media.turn.target_groups.tcp, var.media.turn.target_groups.udp],
      ))
    )
    error_message = "Dashboard bbb-example: ten widgets in the order of operations.ts, their metrics, and only the dimension values the alarms watch."
  }

  # One log group per function, logRetentionDays, the stage key, removed with the stage without retainData.
  assert {
    condition = (
      toset([for g in aws_cloudwatch_log_group.function : g.name]) == toset(["/bbb/example/scaler", "/bbb/example/scaler-probe", "/bbb/example/scaler-retention-probe", "/bbb/example/scaler-recording-files", "/bbb/example/scaler-retention"]) &&
      alltrue([for g in aws_cloudwatch_log_group.function : g.retention_in_days == 7 && g.kms_key_id == var.data.key_arn && !g.skip_destroy]) &&
      alltrue([for k, f in { scaler = aws_lambda_function.scaler, probe = aws_lambda_function.probe, retention-probe = aws_lambda_function.retention_probe[0], recording-files = aws_lambda_function.recording_files[0], retention = aws_lambda_function.retention[0] } :
      f.logging_config[0].log_group == aws_cloudwatch_log_group.function[k].name && f.role == aws_iam_role.function[k].arn])
    )
    error_message = "Five log groups /bbb/example/scaler*, 7 days, the stage key; each function writes to its own with its own role."
  }
}

# Recording off and its recordings deleted: no retention run, probe, files function, schedule or alarm
# of it, and the scaler unchanged; retainData keeps the log groups.
run "deleted_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "recordings-deleted"
    config_dir = "../config/valid"
  }
}

run "recordings_deleted" {
  module {
    source = "./modules/scaler"
  }

  variables {
    config             = run.deleted_config.config
    recording_services = run.deleted_config.recording_services
    network            = var.network_without_files
    data               = merge(var.data, { file_system = { arn = var.data.file_system.arn, access_points = { recordings = var.data.file_system.access_points.recordings } } })
  }

  assert {
    condition = (
      !run.deleted_config.recording_services &&
      length(aws_lambda_function.retention) + length(aws_lambda_function.retention_probe) + length(aws_lambda_function.recording_files) + length(aws_scheduler_schedule.retention) + length(aws_iam_role.retention_schedule) == 0 &&
      keys(aws_iam_role.function) == ["probe", "scaler"] && length(aws_cloudwatch_metric_alarm.this) == 8 &&
      !contains(keys(aws_cloudwatch_metric_alarm.this), "retention-missing") && !contains(keys(aws_cloudwatch_metric_alarm.this), "host-too-old") &&
      length(aws_cloudwatch_metric_alarm.ops) == 15 && !strcontains(aws_cloudwatch_dashboard.this.dashboard_body, "Recording retention") &&
      aws_lambda_function.scaler.reserved_concurrent_executions + aws_lambda_function.probe.reserved_concurrent_executions == 6 &&
      alltrue([for g in aws_cloudwatch_log_group.function : g.skip_destroy && g.retention_in_days == 30])
    )
    error_message = "Without recording services only the scaler, its probe, the minute schedule and seven alarms (and the fifteen of OBS1 and RC2B with one Valkey node), no retention widget; retainData keeps the log groups."
  }
}

# regression: F1-D1 (stage test1, 2026-11-23). Without a maintenance block the scaler writes no OverdueHosts, so no
# host-too-old alarm; every other scaler alarm as with the block.
run "no_maintenance" {
  command = plan

  module {
    source = "./modules/scaler"
  }

  variables {
    config             = { for k, v in run.example_config.config : k => v if k != "maintenance" }
    recording_services = run.example_config.recording_services
  }

  assert {
    condition = (
      try(run.example_config.config.maintenance, null) != null &&
      keys(aws_cloudwatch_metric_alarm.this) == ["drain-too-long", "errors", "generation-empty", "heartbeat-missing", "own-hosts-drift", "probe-errors", "probe-throttles", "retention-errors", "retention-missing", "start-failed"]
    )
    error_message = "Without a maintenance block every scaler alarm but host-too-old."
  }
}

# Recording off but the recordings not yet deleted (config/valid/retained.json): the recording parts
# stay, so that the stored recordings are still deleted after bbb.recordingRetentionDays.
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
  command = plan

  module {
    source = "./modules/scaler"
  }

  variables {
    config             = run.retained_config.config
    recording_services = run.retained_config.recording_services
  }

  assert {
    condition     = !run.retained_config.config.bbb.recording && run.retained_config.recording_services && length(aws_lambda_function.retention) + length(aws_lambda_function.retention_probe) + length(aws_lambda_function.recording_files) + length(aws_scheduler_schedule.retention) == 4
    error_message = "With recording off and bbb.recordingsDeleted not set, the retention run, its probe, the recording files function and the nightly schedule stay."
  }
}

# The recording parts need the unpublished access point and the recording files group (CDK: synth stops).
run "files_group_missing" {
  command = plan

  module {
    source = "./modules/scaler"
  }

  variables {
    config             = run.example_config.config
    recording_services = true
    network            = var.network_without_files
  }

  expect_failures = [aws_lambda_function.recording_files]
}

# A schedule that would push the scaler's environment over Lambda's 4 KB stops the plan
# (50 windows, an earlier schema maximum; the schema now stops at 20).
run "scaler_params_too_large" {
  command = plan

  module {
    source = "./modules/scaler"
  }

  variables {
    config = merge(run.example_config.config, { scaler = merge(run.example_config.config.scaler, { minHostsSchedule = {
      timeZone = "Europe/Berlin"
      windows  = [for i in range(50) : { days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], fromHour = 0, toHour = 24, minHosts = 1 }]
    } }) })
    recording_services = run.example_config.recording_services
  }

  expect_failures = [aws_lambda_function.scaler]
}

# recording.offHost (landing S1-06d): recordingHoldMin in SCALER_PARAMS (absent 60), the scaler may invoke the hand-off
# files function of modules/media by its name, the queue-age alarm and the dashboard row; none of it without the flag.
run "recording_hold" {
  module {
    source = "./modules/scaler"
  }

  variables {
    config             = merge(run.example_config.config, { recording = { offHost = true, handoffHoldMin = 90 } })
    recording_services = run.example_config.recording_services
  }

  assert {
    condition     = jsondecode(aws_lambda_function.scaler.environment[0].variables.SCALER_PARAMS).recordingHoldMin == 90
    error_message = "SCALER_PARAMS carries recording.handoffHoldMin as recordingHoldMin."
  }
  assert {
    condition = anytrue([for s in jsondecode(aws_iam_role_policy.scaler.policy).Statement : s.Action == "lambda:InvokeFunction" && contains(flatten([s.Resource]),
    "arn:aws:lambda:eu-central-1:${run.example_config.config.account}:function:bbb-example-recording-handoff-files") && length(flatten([s.Resource])) == 2])
    error_message = "The scaler may invoke the probe and the hand-off files function by its name, nothing else."
  }
  assert {
    condition = (
      aws_cloudwatch_metric_alarm.this["recording-queue-age"].metric_name == "ApproximateAgeOfOldestMessage" &&
      aws_cloudwatch_metric_alarm.this["recording-queue-age"].threshold == 900 &&
      aws_cloudwatch_metric_alarm.this["recording-queue-age"].comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.this["recording-queue-age"].dimensions.QueueName == "bbb-example-recordings.fifo"
    )
    error_message = "The queue-age alarm reads the oldest message of the recording queue, above 15 minutes."
  }
  assert {
    condition = (
      aws_cloudwatch_metric_alarm.this["recording-queued-stale"].namespace == "BBB/Cluster" &&
      aws_cloudwatch_metric_alarm.this["recording-queued-stale"].metric_name == "StaleRecordings" &&
      aws_cloudwatch_metric_alarm.this["recording-queued-stale"].dimensions == tomap({ Stage = "example" }) &&
      aws_cloudwatch_metric_alarm.this["recording-queued-stale"].statistic == "Maximum" &&
      aws_cloudwatch_metric_alarm.this["recording-queued-stale"].threshold == 0 &&
      aws_cloudwatch_metric_alarm.this["recording-queued-stale"].comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.this["recording-queued-stale"].treat_missing_data == "notBreaching"
    )
    error_message = "The queued-stale alarm (landing S1-06f) mails while StaleRecordings is above 0."
  }
  assert {
    condition = (
      aws_cloudwatch_metric_alarm.this["recording-handoff-failed"].metric_name == "HandoffFailures" &&
      aws_cloudwatch_metric_alarm.this["recording-handoff-failed"].namespace == "BBB/Cluster" &&
      aws_cloudwatch_metric_alarm.this["recording-handoff-failed"].statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.this["recording-handoff-failed"].threshold == 1 &&
      aws_cloudwatch_metric_alarm.this["recording-handoff-failed"].comparison_operator == "GreaterThanOrEqualToThreshold"
    )
    error_message = "The hand-off-failed alarm (landing S1-06f) mails at the first HandoffFailures in 5 minutes."
  }
  assert {
    condition = (
      aws_cloudwatch_metric_alarm.this["recording-hold-expired"].metric_name == "HandoffHoldExpired" &&
      aws_cloudwatch_metric_alarm.this["recording-hold-expired"].namespace == "BBB/Cluster" &&
      aws_cloudwatch_metric_alarm.this["recording-hold-expired"].statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.this["recording-hold-expired"].threshold == 1 &&
      aws_cloudwatch_metric_alarm.this["recording-hold-expired"].comparison_operator == "GreaterThanOrEqualToThreshold" &&
      aws_cloudwatch_metric_alarm.this["recording-hold-expired"].period == 300 &&
      aws_cloudwatch_metric_alarm.this["recording-hold-expired"].evaluation_periods == 1 &&
      aws_cloudwatch_metric_alarm.this["recording-hold-expired"].treat_missing_data == "notBreaching"
    )
    error_message = "The hold-expired alarm (landing S1-06f) mails at the first HandoffHoldExpired in 5 minutes (one period of 300 s, no data is fine)."
  }
  assert {
    condition = (
      "${aws_cloudwatch_metric_alarm.this["recording-handoff-slow"].alarm_name} ${aws_cloudwatch_metric_alarm.this["recording-handoff-slow"].namespace}/${aws_cloudwatch_metric_alarm.this["recording-handoff-slow"].metric_name} ${aws_cloudwatch_metric_alarm.this["recording-handoff-slow"].statistic} ${aws_cloudwatch_metric_alarm.this["recording-handoff-slow"].period} ${aws_cloudwatch_metric_alarm.this["recording-handoff-slow"].comparison_operator} ${aws_cloudwatch_metric_alarm.this["recording-handoff-slow"].threshold} ${aws_cloudwatch_metric_alarm.this["recording-handoff-slow"].evaluation_periods} ${aws_cloudwatch_metric_alarm.this["recording-handoff-slow"].treat_missing_data}" ==
      "bbb-example-scaler-recording-handoff-slow BBB/Cluster/HandoffSlow Maximum 300 GreaterThanThreshold 0 1 notBreaching" &&
      aws_cloudwatch_metric_alarm.this["recording-handoff-slow"].dimensions == tomap({ Stage = "example" }) &&
      aws_cloudwatch_metric_alarm.this["recording-handoff-slow"].alarm_actions == toset([aws_sns_topic.this.arn]) &&
      length(aws_cloudwatch_metric_alarm.this["recording-handoff-slow"].insufficient_data_actions) == 0
    )
    error_message = "The handoff-slow alarm (landing S1-06j) mails while HandoffSlow is above 0 in 5 minutes (no data is fine)."
  }
  # Landing S1-06g: an absence alarm, as heartbeat-missing; StaleRecordings is written only by a scan that finished.
  assert {
    condition = (
      "${aws_cloudwatch_metric_alarm.this["recording-scan-missing"].alarm_name} ${aws_cloudwatch_metric_alarm.this["recording-scan-missing"].namespace}/${aws_cloudwatch_metric_alarm.this["recording-scan-missing"].metric_name} ${aws_cloudwatch_metric_alarm.this["recording-scan-missing"].statistic} ${aws_cloudwatch_metric_alarm.this["recording-scan-missing"].period} ${aws_cloudwatch_metric_alarm.this["recording-scan-missing"].comparison_operator} ${aws_cloudwatch_metric_alarm.this["recording-scan-missing"].threshold} ${aws_cloudwatch_metric_alarm.this["recording-scan-missing"].evaluation_periods}/${aws_cloudwatch_metric_alarm.this["recording-scan-missing"].datapoints_to_alarm} ${aws_cloudwatch_metric_alarm.this["recording-scan-missing"].treat_missing_data}" ==
      "bbb-example-scaler-recording-scan-missing BBB/Cluster/StaleRecordings SampleCount 60 LessThanThreshold 1 5/5 missing" &&
      aws_cloudwatch_metric_alarm.this["recording-scan-missing"].dimensions == tomap({ Stage = "example" }) &&
      aws_cloudwatch_metric_alarm.this["recording-scan-missing"].alarm_actions == toset([aws_sns_topic.this.arn]) &&
      aws_cloudwatch_metric_alarm.this["recording-scan-missing"].insufficient_data_actions == toset([aws_sns_topic.this.arn])
    )
    error_message = "The scan-missing alarm (landing S1-06g) notifies as INSUFFICIENT_DATA after 5 minutes without StaleRecordings."
  }
  assert {
    condition     = strcontains(aws_cloudwatch_dashboard.this.dashboard_body, "Recording hand-off") && strcontains(aws_cloudwatch_dashboard.this.dashboard_body, "PendingHandoffs")
    error_message = "The dashboard has the recording hand-off row."
  }
}

run "recording_hold_default" {
  command = plan

  module {
    source = "./modules/scaler"
  }

  variables {
    config             = merge(run.example_config.config, { recording = { offHost = true } })
    recording_services = run.example_config.recording_services
  }

  assert {
    condition     = jsondecode(aws_lambda_function.scaler.environment[0].variables.SCALER_PARAMS).recordingHoldMin == 60
    error_message = "recordingHoldMin is 60 when recording.handoffHoldMin is absent."
  }
}

run "no_recording_hold" {
  command = plan

  module {
    source = "./modules/scaler"
  }

  variables {
    config             = run.example_config.config
    recording_services = run.example_config.recording_services
  }

  assert {
    condition = (
      !can(jsondecode(aws_lambda_function.scaler.environment[0].variables.SCALER_PARAMS).recordingHoldMin) &&
      !contains(keys(aws_cloudwatch_metric_alarm.this), "recording-queue-age") &&
      !contains(keys(aws_cloudwatch_metric_alarm.this), "recording-queued-stale") &&
      !contains(keys(aws_cloudwatch_metric_alarm.this), "recording-handoff-failed") &&
      !contains(keys(aws_cloudwatch_metric_alarm.this), "recording-hold-expired") &&
      !contains(keys(aws_cloudwatch_metric_alarm.this), "recording-handoff-slow") &&
      !contains(keys(aws_cloudwatch_metric_alarm.this), "recording-scan-missing") &&
      !strcontains(aws_cloudwatch_dashboard.this.dashboard_body, "Recording hand-off") &&
      !strcontains(aws_iam_role_policy.scaler.policy, "recording-handoff-files")
    )
    error_message = "Without recording.offHost: no recordingHoldMin, no queue-age alarm, no dashboard row, no right on the hand-off files function."
  }
}
