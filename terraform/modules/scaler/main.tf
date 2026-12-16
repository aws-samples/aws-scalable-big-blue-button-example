# The Scaler layer, the counterpart of the CDK stack Bbb-<stage>-Scaler (cdk/lib/scaler-stack.ts): the
# scaler, which alone starts and releases BigBlueButton hosts.
# - Function scaler, outside the VPC (Auto Scaling, ELB, EC2, CloudWatch, SNS, Secrets Manager and Lambda without NAT
#   or interface endpoints): every minute from EventBridge Scheduler, once more on each lifecycle event of a slot group,
#   one run at a time, no retry. Its handler takes its whole configuration from the environment.
# - Function probe, in the isolated subnets with the probe security group of modules/network: no AWS API; it fetches
#   only the allowlisted Scalelite and BigBlueButton calls the scaler signed (automation src/probe.ts).
# - A notification topic (stage key, TLS only) with the owner's address, for long meetings and the alarms (alarms.tf).
# - The retention run, its probe and the recording files function only while recording_services (retention.tf).
# Every function is the same file of the shared automation build (automation/dist/automation.zip) the CDK app deploys,
# each with its own role (nothing but its statements), its own log group (/bbb/<stage>/<name>) and its environment
# checked against the handler's list (automation/dist/environment.json), as checkEnvironment() does at synth.
# No data source: every ARN is built from the configuration or comes from another layer's outputs.

locals {
  stage   = var.config.stage
  account = var.config.account
  region  = var.config.region
  project = "scalable-bigbluebutton"

  automation_dir = "${path.module}/../../../automation/dist"
  automation_zip = "${local.automation_dir}/automation.zip"
  # What each handler reads from its environment (automation dist/environment.json).
  contract = jsondecode(file("${local.automation_dir}/environment.json"))

  # METRIC_NAMESPACE, SLOT_TAG and SCALER_TAG_PREFIX of scaler-stack.ts.
  metric_namespace = "BBB/Cluster"
  # The alarm families on the topic, bbb-<stage>-<family>-* (ALARM_FAMILIES of cdk/lib/operations.ts).
  alarm_families = ["scaler", "frontend", "data", "media"]
  # The slot groups' termination and warm-up hooks (TERMINATION_HOOK, WARM_UP_HOOK of bbb-slot-generation.ts), the
  # names modules/media gives them.
  termination_hook = "bbb-drain"
  warm_up_hook     = "bbb-warm-up"
  # The prefix of every slot group name: CloudFormation names them Bbb-<stage>-Media-<id>-<suffix>, modules/media gives
  # them the same prefix (name_prefix), so that the lifecycle rule matches both.
  slot_group_prefix = "Bbb-${local.stage}-Media-"

  # Each function: its CDK id (descriptions), its log group /bbb/<stage>/<log> and function name bbb-<stage>-<log>, and
  # a short role name prefix (IAM allows 38 characters with a stage of 20). The recording parts only while
  # recording_services.
  functions = merge({
    scaler = { id = "Scaler", log = "scaler", role = "scaler" }
    probe  = { id = "Probe", log = "scaler-probe", role = "probe" }
    }, { for k, v in {
      retention-probe = { id = "RetentionProbe", log = "scaler-retention-probe", role = "rprobe" }
      recording-files = { id = "RecordingFiles", log = "scaler-recording-files", role = "files" }
      retention       = { id = "Retention", log = "scaler-retention", role = "retention" }
  } : k => v if var.recording_services })

  lambda_trust = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
  # The writer of a log group under the stage key, only through CloudWatch Logs (grantLogKey).
  log_key_statement = {
    Effect    = "Allow"
    Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
    Resource  = var.data.key_arn
    Condition = { StringEquals = { "kms:ViaService" = "logs.${local.region}.amazonaws.com" } }
  }
  # The network interfaces Lambda attaches in the VPC (the AWSLambdaVPCAccessExecutionRole set, written out):
  # DescribeNetworkInterfaces has no resource-level form, and the interfaces exist only after Lambda made them.
  vpc_statement = {
    Effect   = "Allow"
    Action   = ["ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:DeleteNetworkInterface", "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"]
    Resource = "*"
  }
  # PutMetricData has no resource-level form; held to the namespace BBB/Cluster.
  metrics_statement = {
    Effect    = "Allow"
    Action    = "cloudwatch:PutMetricData"
    Resource  = "*"
    Condition = { StringEquals = { "cloudwatch:namespace" = local.metric_namespace } }
  }
  # The stage key to read a secret, only through Secrets Manager; to publish to the topic, only through SNS.
  secrets_key_statement = {
    Effect    = "Allow"
    Action    = "kms:Decrypt"
    Resource  = var.data.key_arn
    Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.${local.region}.amazonaws.com" } }
  }
  topic_key_statement = {
    Effect    = "Allow"
    Action    = ["kms:Decrypt", "kms:GenerateDataKey*"]
    Resource  = var.data.key_arn
    Condition = { StringEquals = { "kms:ViaService" = "sns.${local.region}.amazonaws.com" } }
  }
  # Each function's own log streams and the stage key for them.
  log_statements = { for k, f in local.functions : k => [
    { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.function[k].arn}:*" },
    local.log_key_statement,
  ] }

  # Writes only on the slot groups of this project and stage: Auto Scaling groups tagged project, stage and bbb:slot.
  slot_groups = {
    StringEquals = { "aws:ResourceTag/project" = local.project, "aws:ResourceTag/stage" = local.stage }
    Null         = { "aws:ResourceTag/bbb:slot" = "false" }
  }
  groups_arn = "arn:aws:autoscaling:${local.region}:${local.account}:autoScalingGroup:*:autoScalingGroupName/*"
  # recording.offHost (landing S1-06d): recordingHoldMin of the scaler (recordingHoldMin() of cdk/lib/config.ts, absent
  # 60), and the hand-off files function of modules/media by its name, which the scaler asks which recordings are
  # handed off.
  off_host           = try(var.config.recording.offHost, false)
  recording_hold_min = local.off_host ? try(var.config.recording.handoffHoldMin, 60) : null
  handoff_files_arn  = "arn:aws:lambda:${local.region}:${local.account}:function:bbb-${local.stage}-recording-handoff-files"

  # PROBE_CHAT_MESSAGE: the one text the scaler's probe lets through to sendChatMessage (M02); the retention probe never.
  probe_environment = { for calls in ["scaler", "retention"] : calls => {
    PROBE_DOMAIN       = var.config.domain, PROBE_VPC_CIDR = var.config.vpcCidr, PROBE_CALLS = calls
    PROBE_CHAT_MESSAGE = jsonencode(calls == "scaler" ? try(var.config.maintenance.chatMessage, null) : null)
  } }
  scaler_environment = {
    STAGE                = local.stage
    PROJECT              = local.project
    DOMAIN               = var.config.domain
    PROBE_FUNCTION       = aws_lambda_function.probe.function_name
    SCALELITE_SECRET_ARN = var.data.secret_arns["scaleliteApiSecret"]
    BBB_SECRET_ARN       = var.data.secret_arns["bbbSharedSecret"]
    TOPIC_ARN            = aws_sns_topic.this.arn
    HOOK_NAME            = local.termination_hook
    LAUNCH_HOOK_NAME     = local.warm_up_hook
    METRIC_NAMESPACE     = local.metric_namespace
    OWN_HOSTS_LIST_ID    = var.network.own_hosts_prefix_list.id
    SCALER_PARAMS = jsonencode(merge(var.config.scaler, { generation = var.config.bbb.generation, minHosts = var.config.bbb.minHosts, maxHosts = var.config.bbb.maxHosts },
    try({ maintenance = var.config.maintenance }, {}), { for k, v in { recordingHoldMin = local.recording_hold_min } : k => v if local.off_host }))
  }
}

resource "aws_iam_role" "function" {
  for_each           = local.functions
  name_prefix        = "bbb-${local.stage}-${each.value.role}-"
  description        = "${local.project} ${local.stage}: ${lower(each.value.id)} function"
  assume_role_policy = local.lambda_trust
}

resource "aws_cloudwatch_log_group" "function" {
  for_each          = local.functions
  name              = "/bbb/${local.stage}/${each.value.log}"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.data.key_arn
  skip_destroy      = var.config.retainData
}

# ---- the probe

resource "aws_iam_role_policy" "probe" {
  name = "probe"
  role = aws_iam_role.function["probe"].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = concat(local.log_statements["probe"], [local.vpc_statement])
  })
}

resource "aws_lambda_function" "probe" {
  #checkov:skip=CKV_AWS_116:Called synchronously by the scaler, which gets the answer or the error; a dead-letter queue would hold nothing.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:As in the CDK app: its log group under the stage key; no X-Ray.
  #checkov:skip=CKV_AWS_173:The environment holds names, ARNs and configuration values, no secret.
  # reserved_concurrent_executions 5: the scaler asks 2 hosts at once with both their calls, 4 in flight at most
  # (automation/dist/environment.json scalerProbeCalls), and one more for a call of an earlier run still going.
  function_name                  = "bbb-${local.stage}-${local.functions.probe.log}"
  description                    = "${local.project} ${local.stage}: probe (BIG plan addendum 4)"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.probe"
  role                           = aws_iam_role.function["probe"].arn
  timeout                        = 15
  memory_size                    = 256
  reserved_concurrent_executions = 5

  # The isolated subnets and the probe group (443 to the internal ALB, 8443 to the hosts).
  vpc_config {
    subnet_ids         = var.network.isolated_subnet_ids
    security_group_ids = [var.network.security_group_ids["probe"]]
  }

  environment {
    variables = local.probe_environment.scaler
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.function["probe"].name
  }

  lifecycle {
    precondition {
      condition     = join(",", sort(keys(local.probe_environment.scaler))) == join(",", sort(keys(local.contract.probe)))
      error_message = "automation/dist/environment.json: the probe reads ${join(", ", sort(keys(local.contract.probe)))}; this function sets ${join(", ", sort(keys(local.probe_environment.scaler)))}."
    }
  }

  depends_on = [aws_iam_role_policy.probe]
}

# ---- the notification topic

resource "aws_sns_topic" "this" {
  name              = "bbb-${local.stage}-scaler"
  display_name      = "BigBlueButton ${local.stage} scaler"
  kms_master_key_id = var.data.key_arn
}

# TLS only (enforceSSL); CloudWatch publishes only for this account's scaler alarms.
resource "aws_sns_topic_policy" "this" {
  arn = aws_sns_topic.this.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AllowPublishThroughSSLOnly"
        Effect    = "Deny"
        Principal = "*"
        Action    = "sns:Publish"
        Resource  = aws_sns_topic.this.arn
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "1"
        Effect    = "Allow"
        Principal = { Service = "cloudwatch.amazonaws.com" }
        Action    = "sns:Publish"
        Resource  = aws_sns_topic.this.arn
        Condition = {
          StringEquals = { "aws:SourceAccount" = local.account }
          ArnLike      = { "aws:SourceArn" = [for family in local.alarm_families : "arn:aws:cloudwatch:${local.region}:${local.account}:alarm:bbb-${local.stage}-${family}-*"] }
        }
      },
    ]
  })
}

resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.this.arn
  protocol  = "email"
  endpoint  = var.config.alertEmail
}

# ---- the scaler

# Its rights, resource by resource: no ECS, Route 53 or IAM right. CompleteLifecycleAction covers both
# hooks (bbb-drain, bbb-warm-up): the same action on the same slot groups.
resource "aws_iam_role_policy" "scaler" {
  name = "scaler"
  role = aws_iam_role.function["scaler"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.log_statements["scaler"], [
      {
        Effect   = "Allow"
        Action   = ["autoscaling:DescribeAutoScalingGroups", "autoscaling:DescribeWarmPool", "cloudwatch:GetMetricData", "ec2:DescribeInstances", "ec2:DescribeManagedPrefixLists", "elasticloadbalancing:DescribeTargetHealth"]
        Resource = "*"
      },
      # The one prefix list the scaler keeps (landing S1-05b): its entries and their change, nothing else of EC2.
      { Effect = "Allow", Action = ["ec2:GetManagedPrefixListEntries", "ec2:ModifyManagedPrefixList"], Resource = var.network.own_hosts_prefix_list.arn },
      {
        Effect    = "Allow"
        Action    = ["autoscaling:SetDesiredCapacity", "autoscaling:CompleteLifecycleAction", "autoscaling:RecordLifecycleActionHeartbeat"]
        Resource  = local.groups_arn
        Condition = local.slot_groups
      },
      {
        Effect    = "Allow"
        Action    = ["autoscaling:CreateOrUpdateTags", "autoscaling:DeleteTags"]
        Resource  = local.groups_arn
        Condition = merge(local.slot_groups, { "ForAllValues:StringLike" = { "aws:TagKeys" = ["bbb:scaler:*"] } })
      },
      local.metrics_statement,
      { Effect = "Allow", Action = "sns:Publish", Resource = aws_sns_topic.this.arn },
      { Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = [var.data.secret_arns["scaleliteApiSecret"], var.data.secret_arns["bbbSharedSecret"]] },
      local.secrets_key_statement,
      local.topic_key_statement,
      { Effect = "Allow", Action = "lambda:InvokeFunction", Resource = concat([aws_lambda_function.probe.arn], local.off_host ? [local.handoff_files_arn] : []) },
    ])
  })
}

resource "aws_lambda_function" "scaler" {
  #checkov:skip=CKV_AWS_116:Started by the schedule every minute and by lifecycle events; a lost run is repaired by the next one (decide() is idempotent), a dead-letter queue would hold stale events.
  #checkov:skip=CKV_AWS_117:Outside the VPC on purpose: it calls Auto Scaling, ELB, EC2, CloudWatch, SNS, Secrets Manager and Lambda, which a VPC without NAT gateway or interface endpoints cannot reach; everything inside the VPC goes through the probe.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:As in the CDK app: its log group under the stage key; no X-Ray.
  #checkov:skip=CKV_AWS_173:The environment holds names, ARNs and configuration values, no secret; the scaler reads both secrets from Secrets Manager at each run.
  function_name                  = "bbb-${local.stage}-${local.functions.scaler.log}"
  description                    = "${local.project} ${local.stage}: scaler (BIG plan addendum 4)"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.scaler"
  role                           = aws_iam_role.function["scaler"].arn
  timeout                        = 50
  memory_size                    = 256
  reserved_concurrent_executions = 1

  environment {
    variables = local.scaler_environment
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.function["scaler"].name
  }

  lifecycle {
    precondition {
      condition     = join(",", sort(keys(local.scaler_environment))) == join(",", sort(keys(local.contract.scaler)))
      error_message = "automation/dist/environment.json: the scaler reads ${join(", ", sort(keys(local.contract.scaler)))}; this function sets ${join(", ", sort(keys(local.scaler_environment)))}."
    }
    # SCALER_PARAMS_MAX_BYTES of cdk/lib/scaler-stack.ts: Lambda refuses an environment above
    # 4 KB; the schedule is the only part that grows, and the other ten variables take under 1 KB. ASCII only (schema).
    precondition {
      condition     = length(local.scaler_environment.SCALER_PARAMS) <= 3072
      error_message = "SCALER_PARAMS of the scaler function takes ${length(local.scaler_environment.SCALER_PARAMS)} bytes, more than 3072: Lambda refuses an environment above 4 KB; use fewer scaler.minHostsSchedule windows."
    }
  }

  depends_on = [aws_iam_role_policy.scaler]
}

# Never two runs at once (reserved concurrency 1), no retry: the next run is the retry.
resource "aws_lambda_function_event_invoke_config" "scaler" {
  function_name                = aws_lambda_function.scaler.function_name
  qualifier                    = "$LATEST"
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 60
}

# ---- every minute

resource "aws_scheduler_schedule_group" "this" {
  name = "bbb-${local.stage}-scaler"
}

# Only EventBridge Scheduler of this account, for schedules of this group.
locals {
  schedule_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "scheduler.amazonaws.com" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = local.account }
        ArnEquals    = { "aws:SourceArn" = aws_scheduler_schedule_group.this.arn }
      }
    }]
  })
}

resource "aws_iam_role" "schedule" {
  name_prefix        = "bbb-${local.stage}-schedule-"
  description        = "${local.project} ${local.stage}: EventBridge Scheduler starts the scaler"
  assume_role_policy = local.schedule_trust
}

resource "aws_iam_role_policy" "schedule" {
  name = "schedule"
  role = aws_iam_role.schedule.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.scaler.arn }]
  })
}

resource "aws_scheduler_schedule" "scaler" {
  #checkov:skip=CKV_AWS_297:As in the CDK app: the schedule's only data is its input {"source":"schedule"}; EventBridge Scheduler encrypts it with an AWS owned key.
  name                = "bbb-${local.stage}-scaler"
  group_name          = aws_scheduler_schedule_group.this.name
  description         = "${local.project} ${local.stage}: the scaler, every minute"
  schedule_expression = "rate(1 minute)"
  # EventBridge Scheduler's default, written out as in the CDK app.
  schedule_expression_timezone = "UTC"
  state                        = "ENABLED"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.scaler.arn
    role_arn = aws_iam_role.schedule.arn
    input    = jsonencode({ source = "schedule" })

    retry_policy {
      maximum_retry_attempts       = 0
      maximum_event_age_in_seconds = 60
    }
  }

  # The role is referenced already; the schedule must also wait for the role's policy.
  depends_on = [aws_scheduler_schedule_group.this, aws_iam_role_policy.schedule]
}

# ---- one more run when a slot host enters a lifecycle hook

# The termination hook (by the scaler or by anyone else), or the warm-up hook, so that a host leaving the warm pool
# goes on within seconds, not at the next minute (an instance entering the pool also starts a run, which leaves it alone).
resource "aws_cloudwatch_event_rule" "lifecycle" {
  name        = "bbb-${local.stage}-scaler-lifecycle"
  description = "${local.project} ${local.stage}: run the scaler when a BigBlueButton host enters a lifecycle hook"
  state       = "ENABLED"
  event_pattern = jsonencode({
    source        = ["aws.autoscaling"]
    "detail-type" = ["EC2 Instance-terminate Lifecycle Action", "EC2 Instance-launch Lifecycle Action"]
    detail = {
      LifecycleHookName    = [local.termination_hook, local.warm_up_hook]
      AutoScalingGroupName = [{ prefix = local.slot_group_prefix }]
    }
  })
}

resource "aws_cloudwatch_event_target" "lifecycle" {
  rule      = aws_cloudwatch_event_rule.lifecycle.name
  target_id = "Target0"
  arn       = aws_lambda_function.scaler.arn

  retry_policy {
    maximum_retry_attempts       = 0
    maximum_event_age_in_seconds = 60
  }
}

resource "aws_lambda_permission" "lifecycle" {
  statement_id  = "AllowLifecycleRule"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.scaler.arn
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.lifecycle.arn
}

# ---- one more run when an EC2 instance starts or stops (landing S1-05b)

# So that the prefix list bbb-<stage>-own-hosts follows a host within seconds, not at the next minute. The event names
# no tag, so it cannot be held to this stage; a run for another instance only finds the list unchanged. Runs beyond the
# one at a time are throttled and dropped after a minute (no retry): the minute run is the retry.
resource "aws_cloudwatch_event_rule" "instance_state" {
  name        = "bbb-${local.stage}-scaler-instance-state"
  description = "${local.project} ${local.stage}: run the scaler when an EC2 instance starts or stops (prefix list bbb-${local.stage}-own-hosts)"
  state       = "ENABLED"
  event_pattern = jsonencode({
    source        = ["aws.ec2"]
    "detail-type" = ["EC2 Instance State-change Notification"]
    # INSTANCE_STATES of scaler-stack.ts: an address comes with running and goes with stopping or shutting-down.
    detail = { state = ["running", "stopping", "shutting-down"] }
  })
}

resource "aws_cloudwatch_event_target" "instance_state" {
  rule      = aws_cloudwatch_event_rule.instance_state.name
  target_id = "Target0"
  arn       = aws_lambda_function.scaler.arn

  retry_policy {
    maximum_retry_attempts       = 0
    maximum_event_age_in_seconds = 60
  }
}

resource "aws_lambda_permission" "instance_state" {
  statement_id  = "AllowInstanceStateRule"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.scaler.arn
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.instance_state.arn
}

# Read only by terraform/tests/scaler-moved.tftest.hcl (landing D1, F10 verification N2): a log group that keeps its id
# across the moved block of the root module is one that was not created again.
output "log_group_ids" {
  description = "The ids of the functions' log groups, by function."
  value       = { for k, g in aws_cloudwatch_log_group.function : k => g.id }
}
