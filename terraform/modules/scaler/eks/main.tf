# The Scaler layer of platform eks (landing E07), the counterpart of the CDK stack EksScalerStack
# (cdk/lib/eks-scaler-stack.ts): the scaler and its probe as in modules/scaler, and the kube function through which the
# scaler reads and changes the slot Deployments (automation src/kube.ts).
# - Function scaler (index.scalerEks), outside the VPC, every minute from EventBridge Scheduler, one run at a time.
#   No Auto Scaling, EC2 instance or warm pool right; no lifecycle or instance state rule.
# - Function probe as in modules/scaler.
# - Function kube (index.kube, KUBE_CALLS=scaler) in the isolated subnets with the applier's group eksApplier (HTTPS to
#   the private Kubernetes API and the S3 gateway endpoint only). Its role has its log stream and its network interfaces,
#   nothing else in AWS; its access entry gives it the Kubernetes group bbb-scaler and no access policy (the RBAC of
#   assets/k8s/rbac.json decides).
# - The scaler's own alarms: errors, heartbeat-missing, probe-errors, kube-errors, host-too-old; the others and the
#   dashboard in operations.tf (landing E09).
# Called by the root module as module.scaler_eks with platform eks (landing E06c; module.scaler has no instance
# then, landing F10); tests/scaler-eks.tftest.hcl checks it on its own, tools/parity-check.mjs in the root plan.

locals {
  stage            = var.config.stage
  account          = var.config.account
  region           = var.config.region
  project          = "scalable-bigbluebutton"
  automation_dir   = "${path.module}/../../../../automation/dist"
  automation_zip   = "${local.automation_dir}/automation.zip"
  contract         = jsondecode(file("${local.automation_dir}/environment.json"))
  metric_namespace = "BBB/Cluster"

  functions = {
    scaler = { id = "Scaler", log = "scaler", role = "scaler" }
    probe  = { id = "Probe", log = "scaler-probe", role = "probe" }
    kube   = { id = "Kube", log = "scaler-kube", role = "kube" }
  }
  lambda_trust = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
  log_statements = { for k, f in local.functions : k => [
    { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.function[k].arn}:*" },
    { Effect = "Allow", Action = ["kms:Decrypt", "kms:GenerateDataKey"], Resource = var.data.key_arn, Condition = { StringEquals = { "kms:ViaService" = "logs.${local.region}.amazonaws.com" } } },
  ] }
  vpc_statement = {
    Effect   = "Allow"
    Action   = ["ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:DeleteNetworkInterface", "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"]
    Resource = "*"
  }
  off_host           = try(var.config.recording.offHost, false)
  recording_hold_min = local.off_host ? try(var.config.recording.handoffHoldMin, 60) : null
  handoff_files_arn  = "arn:aws:lambda:${local.region}:${local.account}:function:bbb-${local.stage}-recording-handoff-files"
  # eks.nodeMaxAgeHours minus scaler.drainNotifyHours (eks-design.md 16.3): from this age a node is replaced outside a window too.
  urgent_age_hours = var.config.eks.nodeMaxAgeHours - var.config.scaler.drainNotifyHours

  probe_environment = {
    PROBE_DOMAIN       = var.config.domain, PROBE_VPC_CIDR = var.config.vpcCidr, PROBE_CALLS = "scaler"
    PROBE_CHAT_MESSAGE = jsonencode(try(var.config.maintenance.chatMessage, null))
  }
  kube_environment = {
    CLUSTER_NAME = var.cluster.name, CLUSTER_ENDPOINT = var.cluster.endpoint, CLUSTER_CA = var.cluster.certificate_authority, KUBE_CALLS = "scaler"
  }
  scaler_environment = {
    STAGE                = local.stage
    DOMAIN               = var.config.domain
    PROBE_FUNCTION       = aws_lambda_function.probe.function_name
    KUBE_FUNCTION        = aws_lambda_function.kube.function_name
    SCALELITE_SECRET_ARN = var.data.secret_arns["scaleliteApiSecret"]
    BBB_SECRET_ARN       = var.data.secret_arns["bbbSharedSecret"]
    TOPIC_ARN            = aws_sns_topic.this.arn
    METRIC_NAMESPACE     = local.metric_namespace
    OWN_HOSTS_LIST_ID    = var.network.own_hosts_prefix_list.id
    SCALER_PARAMS = jsonencode(merge(var.config.scaler, { generation = var.config.bbb.generation, minHosts = var.config.bbb.minHosts, maxHosts = var.config.bbb.maxHosts },
      { maintenance = var.config.maintenance }, { for k, v in { recordingHoldMin = local.recording_hold_min } : k => v if local.off_host },
    { urgentAgeHours = local.urgent_age_hours }))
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

# ---- the probe and the kube function, inside the VPC

resource "aws_iam_role_policy" "probe" {
  name   = "probe"
  role   = aws_iam_role.function["probe"].id
  policy = jsonencode({ Version = "2012-10-17", Statement = concat(local.log_statements["probe"], [local.vpc_statement]) })
}

resource "aws_lambda_function" "probe" {
  #checkov:skip=CKV_AWS_116:Called synchronously by the scaler, which gets the answer or the error; a dead-letter queue would hold nothing.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:As in the CDK app: its log group under the stage key; no X-Ray.
  #checkov:skip=CKV_AWS_173:The environment holds names, ARNs and configuration values, no secret.
  function_name                  = "bbb-${local.stage}-${local.functions.probe.log}"
  description                    = "${local.project} ${local.stage}: probe (platform eks)"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.probe"
  role                           = aws_iam_role.function["probe"].arn
  timeout                        = 15
  memory_size                    = 256
  reserved_concurrent_executions = 5

  vpc_config {
    subnet_ids         = var.network.isolated_subnet_ids
    security_group_ids = [var.network.security_group_ids["probe"]]
  }
  environment {
    variables = local.probe_environment
  }
  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.function["probe"].name
  }
  lifecycle {
    precondition {
      condition     = join(",", sort(keys(local.probe_environment))) == join(",", sort(keys(local.contract.probe)))
      error_message = "automation/dist/environment.json: the probe reads ${join(", ", sort(keys(local.contract.probe)))}."
    }
  }
  depends_on = [aws_iam_role_policy.probe]
}

resource "aws_iam_role_policy" "kube" {
  name   = "kube"
  role   = aws_iam_role.function["kube"].id
  policy = jsonencode({ Version = "2012-10-17", Statement = concat(local.log_statements["kube"], [local.vpc_statement]) })
}

# Its Kubernetes identity: the group bbb-scaler, no access policy association.
resource "aws_eks_access_entry" "kube" {
  cluster_name      = var.cluster.name
  principal_arn     = aws_iam_role.function["kube"].arn
  type              = "STANDARD"
  kubernetes_groups = ["bbb-scaler"]
}

resource "aws_lambda_function" "kube" {
  #checkov:skip=CKV_AWS_116:Called synchronously by the scaler, which gets the answer or the error; a dead-letter queue would hold nothing.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:As in the CDK app: its log group under the stage key; no X-Ray.
  #checkov:skip=CKV_AWS_173:The environment holds the cluster name, its endpoint and its public CA certificate, no secret.
  # reserved_concurrent_executions 2: one call of the scaler at a time, and one of an earlier run still going.
  function_name                  = "bbb-${local.stage}-${local.functions.kube.log}"
  description                    = "${local.project} ${local.stage}: kube (platform eks)"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.kube"
  role                           = aws_iam_role.function["kube"].arn
  timeout                        = 30
  memory_size                    = 256
  reserved_concurrent_executions = 2

  vpc_config {
    subnet_ids         = var.network.isolated_subnet_ids
    security_group_ids = [var.network.security_group_ids["eksApplier"]]
  }
  environment {
    variables = local.kube_environment
  }
  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.function["kube"].name
  }
  lifecycle {
    precondition {
      condition     = join(",", sort(keys(local.kube_environment))) == join(",", sort(keys(local.contract.kube)))
      error_message = "automation/dist/environment.json: the kube function reads ${join(", ", sort(keys(local.contract.kube)))}."
    }
  }
  depends_on = [aws_iam_role_policy.kube, aws_eks_access_entry.kube]
}

# ---- the notification topic

resource "aws_sns_topic" "this" {
  name              = "bbb-${local.stage}-scaler"
  display_name      = "BigBlueButton ${local.stage} scaler"
  kms_master_key_id = var.data.key_arn
}

resource "aws_sns_topic_policy" "this" {
  arn = aws_sns_topic.this.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "AllowPublishThroughSSLOnly", Effect = "Deny", Principal = "*", Action = "sns:Publish", Resource = aws_sns_topic.this.arn, Condition = { Bool = { "aws:SecureTransport" = "false" } } },
      {
        Sid       = "1", Effect = "Allow", Principal = { Service = "cloudwatch.amazonaws.com" }, Action = "sns:Publish", Resource = aws_sns_topic.this.arn
        Condition = { StringEquals = { "aws:SourceAccount" = local.account }, ArnLike = { "aws:SourceArn" = [for f in ["scaler", "frontend", "data", "media"] : "arn:aws:cloudwatch:${local.region}:${local.account}:alarm:bbb-${local.stage}-${f}-*"] } }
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

# Statement by statement as EksScalerStack.grantScaler: no Auto Scaling, no EC2 instance read, no IAM, no EKS API.
resource "aws_iam_role_policy" "scaler" {
  name = "scaler"
  role = aws_iam_role.function["scaler"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.log_statements["scaler"], [
      { Effect = "Allow", Action = ["cloudwatch:GetMetricData", "ec2:DescribeManagedPrefixLists", "elasticloadbalancing:DescribeTargetHealth"], Resource = "*" },
      { Effect = "Allow", Action = ["ec2:GetManagedPrefixListEntries", "ec2:ModifyManagedPrefixList"], Resource = var.network.own_hosts_prefix_list.arn },
      { Effect = "Allow", Action = "cloudwatch:PutMetricData", Resource = "*", Condition = { StringEquals = { "cloudwatch:namespace" = local.metric_namespace } } },
      { Effect = "Allow", Action = "sns:Publish", Resource = aws_sns_topic.this.arn },
      { Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = [var.data.secret_arns["scaleliteApiSecret"], var.data.secret_arns["bbbSharedSecret"]] },
      { Effect = "Allow", Action = "kms:Decrypt", Resource = var.data.key_arn, Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.${local.region}.amazonaws.com" } } },
      { Effect = "Allow", Action = ["kms:Decrypt", "kms:GenerateDataKey*"], Resource = var.data.key_arn, Condition = { StringEquals = { "kms:ViaService" = "sns.${local.region}.amazonaws.com" } } },
      { Effect = "Allow", Action = "lambda:InvokeFunction", Resource = concat([aws_lambda_function.probe.arn, aws_lambda_function.kube.arn], local.off_host ? [local.handoff_files_arn] : []) },
    ])
  })
}

resource "aws_lambda_function" "scaler" {
  #checkov:skip=CKV_AWS_116:Started by the schedule every minute; a lost run is repaired by the next one (decide() is idempotent), a dead-letter queue would hold stale events.
  #checkov:skip=CKV_AWS_117:Outside the VPC on purpose: it calls ELB, EC2 (the prefix list), CloudWatch, SNS, Secrets Manager and Lambda, which a VPC without NAT gateway or interface endpoints cannot reach; the hosts go through the probe, the Kubernetes API through the kube function.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:As in the CDK app: its log group under the stage key; no X-Ray.
  #checkov:skip=CKV_AWS_173:The environment holds names, ARNs and configuration values, no secret; the scaler reads both secrets from Secrets Manager at each run.
  function_name                  = "bbb-${local.stage}-${local.functions.scaler.log}"
  description                    = "${local.project} ${local.stage}: scaler (platform eks)"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.scalerEks"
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
      condition     = join(",", sort(keys(local.scaler_environment))) == join(",", sort(keys(local.contract.scalerEks)))
      error_message = "automation/dist/environment.json: the scaler of platform eks reads ${join(", ", sort(keys(local.contract.scalerEks)))}."
    }
    precondition {
      condition     = length(local.scaler_environment.SCALER_PARAMS) <= 3072
      error_message = "SCALER_PARAMS of the scaler function takes ${length(local.scaler_environment.SCALER_PARAMS)} bytes, more than 3072."
    }
  }
  depends_on = [aws_iam_role_policy.scaler]
}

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

resource "aws_iam_role" "schedule" {
  name_prefix = "bbb-${local.stage}-schedule-"
  description = "${local.project} ${local.stage}: EventBridge Scheduler starts the scaler"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow", Action = "sts:AssumeRole", Principal = { Service = "scheduler.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = local.account }, ArnEquals = { "aws:SourceArn" = aws_scheduler_schedule_group.this.arn } }
    }]
  })
}

resource "aws_iam_role_policy" "schedule" {
  name   = "schedule"
  role   = aws_iam_role.schedule.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.scaler.arn }] })
}

resource "aws_scheduler_schedule" "scaler" {
  #checkov:skip=CKV_AWS_297:As in the CDK app: the schedule's only data is its input {"source":"schedule"}; EventBridge Scheduler encrypts it with an AWS owned key.
  name                         = "bbb-${local.stage}-scaler"
  group_name                   = aws_scheduler_schedule_group.this.name
  description                  = "${local.project} ${local.stage}: the scaler, every minute"
  schedule_expression          = "rate(1 minute)"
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
  depends_on = [aws_scheduler_schedule_group.this, aws_iam_role_policy.schedule]
}

# ---- the scaler's own alarms (the others and the dashboard: operations.tf, landing E09)

locals {
  errors = { namespace = "AWS/Lambda", metric = "Errors", statistic = "Sum", period = 300, periods = 1, datapoints = null, operator = "GreaterThanOrEqualToThreshold", missing = "notBreaching", insufficient = false }
  alarms = {
    errors = merge(local.errors, { threshold = 1, dimensions = { FunctionName = aws_lambda_function.scaler.function_name },
    description = "A scaler run failed (a step or a read); the next run repairs it, the log says which step." })
    heartbeat-missing = {
      namespace   = local.metric_namespace, metric = "ScalerHeartbeat", statistic = "SampleCount", dimensions = { Stage = local.stage }, period = 60, threshold = 1, periods = 5, datapoints = 5
      operator    = "LessThanThreshold", missing = "missing", insufficient = true
      description = "No scaler run finished in 5 minutes: no host is started or released. Notified as INSUFFICIENT_DATA: no data point in 5 periods."
    }
    probe-errors = merge(local.errors, { threshold = 5, dimensions = { FunctionName = aws_lambda_function.probe.function_name },
    description = "The probe failed 5 times in 5 minutes: Scalelite or the hosts do not answer, or a request was refused; while Scalelite is unknown no host is released." })
    # Landing E09b: the alarms of modules/scaler/alarms.tf on the metrics decide() and the probe write here as on ECS;
    # formulas, thresholds and missing data as there, the texts where platform eks differs (EksScalerStack).
    probe-throttles = merge(local.errors, { metric = "Throttles", threshold = 3, dimensions = { FunctionName = aws_lambda_function.probe.function_name },
    description = "The probe was throttled 3 times in 5 minutes: more calls in flight than its reserved concurrency (${aws_lambda_function.probe.reserved_concurrent_executions}); a host whose call is refused after the retries is unknown for that run and is not released. Check PROBE_PARALLEL in automation src/handlers/scaler.ts against PROBE_CONCURRENCY." })
    drain-too-long = {
      namespace   = local.metric_namespace, metric = "DrainHours", statistic = "Maximum", dimensions = { Stage = local.stage }, period = 300, threshold = var.config.scaler.drainNotifyHours, periods = 1, datapoints = null
      operator    = "GreaterThanThreshold", missing = "notBreaching", insufficient = false
      description = "A host has been draining for more than ${var.config.scaler.drainNotifyHours} hours (scaler.drainNotifyHours); its meetings are reported, never ended by the scaler, and it no longer holds a scale-in back. If it holds no meeting, a recording is stuck: ask the host for getRecordings with state=processing and re-process or delete that recording (cdk/README.md, Operations)."
    }
    # RetiringHosts is written only while slots of another generation than bbb.generation exist (rules 9e, 9f).
    generation-empty = {
      namespace   = local.metric_namespace, metric = "RetiringHosts", statistic = "Maximum", dimensions = { Stage = local.stage }, period = 60, threshold = 0, periods = 3, datapoints = 3
      operator    = "LessThanOrEqualToThreshold", missing = "notBreaching", insufficient = false
      description = "No host of a generation other than bbb.generation has run for 3 minutes: that generation is empty. Remove it from bbb.retiring in config/${local.stage}.json and deploy; the generation guard refuses that deploy only while a slot of it still runs."
    }
    own-hosts-drift = {
      namespace   = local.metric_namespace, metric = "OwnHostsDrift", statistic = "Maximum", dimensions = { Stage = local.stage }, period = 60, threshold = 0, periods = 3, datapoints = 3
      operator    = "GreaterThanThreshold", missing = "notBreaching", insufficient = false
      description = "The prefix list bbb-${local.stage}-own-hosts has differed from the public addresses (ExternalIP) of the nodes of the running slot pods and of the NodePool turn for 3 minutes: TURN cannot relay to a host that is not in it. The scaler log says why (list full: raise turn.ownHostsMaxEntries and the security group rule quota; change refused: check the scaler role). A node without ExternalIP is left out of the target and does not raise this alarm (nodes-without-external-ip counts it); the scaler log names it (has no public IPv4 yet)."
    }
    # Landing E12b (E09b-verify point 2): the nodes own-hosts-drift cannot see, written by scaler-eks.ts every run; the
    # formula of own-hosts-drift.
    nodes-without-external-ip = {
      namespace   = local.metric_namespace, metric = "NodesWithoutExternalIp", statistic = "Maximum", dimensions = { Stage = local.stage }, period = 60, threshold = 0, periods = 3, datapoints = 3
      operator    = "GreaterThanThreshold", missing = "notBreaching", insufficient = false
      description = "For 3 minutes a node of a running slot pod or of the NodePool turn has had no ExternalIP: it is not in the prefix list bbb-${local.stage}-own-hosts, so TURN cannot relay to or from it. The scaler log names the node (has no public IPv4 yet); kubectl get nodes -o wide shows its addresses (column EXTERNAL-IP)."
    }
    start-failed = {
      namespace   = local.metric_namespace, metric = "BrokenSlots", statistic = "Maximum", dimensions = { Stage = local.stage }, period = 60, threshold = 0, periods = 1, datapoints = null
      operator    = "GreaterThanThreshold", missing = "notBreaching", insufficient = false
      description = "A host slot was marked BROKEN: its pod's start took longer than scaler.startTimeoutMin, or its host went offline. During a generation change the old generation serves on; if it repeats, go back to the old generation in the config."
    }
    kube-errors = merge(local.errors, { threshold = 3, dimensions = { FunctionName = aws_lambda_function.kube.function_name },
    description = "The kube function failed 3 times in 5 minutes: the Kubernetes API does not answer or refuses the scaler (its access entry, the RBAC of assets/k8s/rbac.json); a run that cannot read the slots acts on nothing." })
    host-too-old = {
      namespace   = local.metric_namespace, metric = "OverdueHosts", statistic = "Maximum", dimensions = { Stage = local.stage }, period = 3600, threshold = 0, periods = 1, datapoints = null
      operator    = "GreaterThanThreshold", missing = "notBreaching", insufficient = false
      description = "A BigBlueButton node is older than maintenance.hostMaxAgeHours plus the longest gap between two maintenance windows plus 24 hours: the scaler could not replace it in a window. EKS Auto Mode ends it at eks.nodeMaxAgeHours (${var.config.eks.nodeMaxAgeHours}) plus eks.forcedDrainHours (${var.config.eks.forcedDrainHours}) hours whatever it holds; from ${local.urgent_age_hours} hours the scaler replaces it outside a window too. Raise bbb.maxHosts or widen a window."
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "this" {
  for_each                  = local.alarms
  alarm_name                = "bbb-${local.stage}-scaler-${each.key}"
  alarm_description         = each.value.description
  namespace                 = each.value.namespace
  metric_name               = each.value.metric
  dimensions                = each.value.dimensions
  statistic                 = each.value.statistic
  period                    = each.value.period
  threshold                 = each.value.threshold
  evaluation_periods        = each.value.periods
  datapoints_to_alarm       = each.value.datapoints
  comparison_operator       = each.value.operator
  treat_missing_data        = each.value.missing
  alarm_actions             = [aws_sns_topic.this.arn]
  insufficient_data_actions = each.value.insufficient ? [aws_sns_topic.this.arn] : []
}

output "functions" {
  description = "The names of the scaler, probe and kube functions."
  value       = { scaler = aws_lambda_function.scaler.function_name, probe = aws_lambda_function.probe.function_name, kube = aws_lambda_function.kube.function_name }
}
