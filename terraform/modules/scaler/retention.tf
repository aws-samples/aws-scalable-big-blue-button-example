# The recording parts of the Scaler layer, only while recording_services (not bbb.recording
# alone, so that a draining generation's recordings are still deleted; and after that until
# bbb.recordingsDeleted, so that recordings stored before are deleted too).
# - Function retention (automation src/handlers/retention.ts), outside the VPC like the scaler, every night from its own
#   schedule: it deletes recordings after bbb.recordingRetentionDays through its own probe and touches no host and no
#   Scalelite server; its own concurrency, so it never holds up a minute run.
# - Function retention-probe: the probe in the same subnets and group, PROBE_CALLS=retention (Scalelite's getRecordings
#   and deleteRecordings only).
# - Function recording-files: in the isolated subnets with only the access point /recordings/unpublished
#   mounted and the recordingFiles group of modules/network (NFS to EFS only); the retention run calls it after its
#   deletions to remove the directories Scalelite leaves of recordings deleted while unpublished.

locals {
  recording   = var.recording_services ? 1 : 0
  files_mount = "/mnt/unpublished"
  # The recording files function's mount; null without recording_services.
  unpublished = try(var.data.file_system.access_points["unpublished"].arn, null)
  # one(): null without recording_services, when no function reads it.
  retention_environment = {
    STAGE                = local.stage
    DOMAIN               = var.config.domain
    PROBE_FUNCTION       = one(aws_lambda_function.retention_probe[*].function_name)
    FILES_FUNCTION       = one(aws_lambda_function.recording_files[*].function_name)
    SCALELITE_SECRET_ARN = var.data.secret_arns["scaleliteApiSecret"]
    TOPIC_ARN            = aws_sns_topic.this.arn
    METRIC_NAMESPACE     = local.metric_namespace
    RETENTION_PARAMS     = jsonencode({ days = var.config.bbb.recordingRetentionDays, maxPerRun = var.config.bbb.recordingRetentionMaxPerRun })
  }
}

# ---- the retention probe

resource "aws_iam_role_policy" "retention_probe" {
  count = local.recording
  name  = "retention-probe"
  role  = aws_iam_role.function["retention-probe"].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = concat(local.log_statements["retention-probe"], [local.vpc_statement])
  })
}

resource "aws_lambda_function" "retention_probe" {
  #checkov:skip=CKV_AWS_116:Called synchronously by the retention run, which gets the answer or the error; a dead-letter queue would hold nothing.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:As in the CDK app: its log group under the stage key; no X-Ray.
  #checkov:skip=CKV_AWS_173:The environment holds names, ARNs and configuration values, no secret.
  count                          = local.recording
  function_name                  = "bbb-${local.stage}-${local.functions.retention-probe.log}"
  description                    = "${local.project} ${local.stage}: retentionprobe (BIG plan addendum 4)"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.probe"
  role                           = aws_iam_role.function["retention-probe"].arn
  timeout                        = 15
  memory_size                    = 256
  reserved_concurrent_executions = 2

  # The probe's subnets and group: Lambda shares the network interfaces of functions with the same subnets and group.
  vpc_config {
    subnet_ids         = var.network.isolated_subnet_ids
    security_group_ids = [var.network.security_group_ids["probe"]]
  }

  environment {
    variables = local.probe_environment.retention
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.function["retention-probe"].name
  }

  lifecycle {
    precondition {
      condition     = join(",", sort(keys(local.probe_environment.retention))) == join(",", sort(keys(local.contract.probe)))
      error_message = "automation/dist/environment.json: the probe reads ${join(", ", sort(keys(local.contract.probe)))}; this function sets ${join(", ", sort(keys(local.probe_environment.retention)))}."
    }
  }

  depends_on = [aws_iam_role_policy.retention_probe]
}

# ---- the recording files function

# Mount and write only through the one access point (not ClientMount on "*" or ClientWrite without the condition).
resource "aws_iam_role_policy" "recording_files" {
  count = local.recording
  name  = "recording-files"
  role  = aws_iam_role.function["recording-files"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.log_statements["recording-files"], [
      {
        Effect    = "Allow"
        Action    = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
        Resource  = var.data.file_system.arn
        Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = local.unpublished } }
      },
      local.vpc_statement,
    ])
  })
}

resource "aws_lambda_function" "recording_files" {
  #checkov:skip=CKV_AWS_116:Called synchronously by the retention run, which gets the answer or the error and counts it; a dead-letter queue would hold nothing.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:As in the CDK app: its log group under the stage key; no X-Ray.
  #checkov:skip=CKV_AWS_173:The environment holds one path, no secret.
  count                          = local.recording
  function_name                  = "bbb-${local.stage}-${local.functions.recording-files.log}"
  description                    = "${local.project} ${local.stage}: recordingfiles (BIG plan addendum 4)"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.recordingFiles"
  role                           = aws_iam_role.function["recording-files"].arn
  timeout                        = 300
  memory_size                    = 256
  reserved_concurrent_executions = 1

  # Nothing but NFS to EFS: no Scalelite, no internet, no AWS API.
  vpc_config {
    subnet_ids = var.network.isolated_subnet_ids
    # lookup: a missing group stops at the precondition below, with its reason.
    security_group_ids = [lookup(var.network.security_group_ids, "recordingFiles", null)]
  }

  file_system_config {
    arn              = local.unpublished
    local_mount_path = local.files_mount
  }

  environment {
    variables = { FILES_ROOT = local.files_mount }
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.function["recording-files"].name
  }

  lifecycle {
    precondition {
      condition     = local.unpublished != null && contains(keys(var.network.security_group_ids), "recordingFiles")
      error_message = "recording_services: modules/data has no unpublished access point or modules/network no recordingFiles group."
    }
    precondition {
      condition     = join(",", sort(keys(local.contract.recordingFiles))) == "FILES_ROOT"
      error_message = "automation/dist/environment.json: the recording files function reads ${join(", ", sort(keys(local.contract.recordingFiles)))}; this function sets FILES_ROOT."
    }
  }

  depends_on = [aws_iam_role_policy.recording_files]
}

# ---- the retention run

# No Auto Scaling, ELB, EC2 or BigBlueButton secret: one secret, the topic, the namespace, its probe and the files function.
resource "aws_iam_role_policy" "retention" {
  count = local.recording
  name  = "retention"
  role  = aws_iam_role.function["retention"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.log_statements["retention"], [
      local.metrics_statement,
      { Effect = "Allow", Action = "sns:Publish", Resource = aws_sns_topic.this.arn },
      { Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = var.data.secret_arns["scaleliteApiSecret"] },
      local.secrets_key_statement,
      local.topic_key_statement,
      { Effect = "Allow", Action = "lambda:InvokeFunction", Resource = [aws_lambda_function.recording_files[0].arn, aws_lambda_function.retention_probe[0].arn] },
    ])
  })
}

resource "aws_lambda_function" "retention" {
  #checkov:skip=CKV_AWS_116:Started once a night by its schedule; a failed run fails its Errors alarm and the next night repeats it (each deletion is idempotent), a dead-letter queue would hold a stale start.
  #checkov:skip=CKV_AWS_117:Outside the VPC on purpose, like the scaler: it reads a secret and writes CloudWatch and SNS, which a VPC without NAT gateway or interface endpoints cannot reach; Scalelite is reached only through the retention probe.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:As in the CDK app: its log group under the stage key; no X-Ray.
  #checkov:skip=CKV_AWS_173:The environment holds names, ARNs and configuration values, no secret; the run reads Scalelite's secret from Secrets Manager.
  count                          = local.recording
  function_name                  = "bbb-${local.stage}-${local.functions.retention.log}"
  description                    = "${local.project} ${local.stage}: retention (BIG plan addendum 4)"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.retention"
  role                           = aws_iam_role.function["retention"].arn
  timeout                        = 900
  memory_size                    = 256
  reserved_concurrent_executions = 1

  environment {
    variables = local.retention_environment
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.function["retention"].name
  }

  lifecycle {
    precondition {
      condition     = join(",", sort(keys(local.retention_environment))) == join(",", sort(keys(local.contract.retention)))
      error_message = "automation/dist/environment.json: the retention run reads ${join(", ", sort(keys(local.contract.retention)))}; this function sets ${join(", ", sort(keys(local.retention_environment)))}."
    }
  }

  depends_on = [aws_iam_role_policy.retention]
}

resource "aws_lambda_function_event_invoke_config" "retention" {
  count                        = local.recording
  function_name                = aws_lambda_function.retention[0].function_name
  qualifier                    = "$LATEST"
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 3600
}

# Every night at 03:15 in the time zone of scaler.minHostsSchedule, from the scaler's schedule group.
resource "aws_iam_role" "retention_schedule" {
  count              = local.recording
  name_prefix        = "bbb-${local.stage}-rschedule-"
  description        = "${local.project} ${local.stage}: EventBridge Scheduler starts the retention run"
  assume_role_policy = local.schedule_trust
}

resource "aws_iam_role_policy" "retention_schedule" {
  count = local.recording
  name  = "retention-schedule"
  role  = aws_iam_role.retention_schedule[0].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.retention[0].arn }]
  })
}

resource "aws_scheduler_schedule" "retention" {
  #checkov:skip=CKV_AWS_297:As in the CDK app: the schedule's only data is its input {"mode":"retention"}; EventBridge Scheduler encrypts it with an AWS owned key.
  count                        = local.recording
  name                         = "bbb-${local.stage}-retention"
  group_name                   = aws_scheduler_schedule_group.this.name
  description                  = "${local.project} ${local.stage}: the recording retention run, every night"
  schedule_expression          = "cron(15 3 * * ? *)"
  schedule_expression_timezone = var.config.scaler.minHostsSchedule.timeZone
  state                        = "ENABLED"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.retention[0].arn
    role_arn = aws_iam_role.retention_schedule[0].arn
    input    = jsonencode({ mode = "retention" })

    # Unlike the minute run, a lost start is not repaired a minute later: retry the delivery within the hour.
    retry_policy {
      maximum_retry_attempts       = 3
      maximum_event_age_in_seconds = 3600
    }
  }

  depends_on = [aws_scheduler_schedule_group.this, aws_iam_role_policy.retention_schedule]
}
