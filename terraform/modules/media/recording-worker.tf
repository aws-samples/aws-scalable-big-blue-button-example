# The recording processing off the hosts (RecordingWorker of cdk/lib/recording-worker.ts, landing S1-06c), only with
# recording.offHost (local.off_host of slots.tf):
# - the task definition bbb-<stage>-recording-worker on Fargate: the bbb-recordings image of bbb.generation's host image
#   set with our entry point (assets/recording-worker/recording-worker.rb) and Scalelite's post-publish hook (AGPL-3.0,
#   fetched at plan by the root module and checked by SHA-256) in its environment, Valkey beside it on 127.0.0.1, the
#   access points /handoff and /spool (TLS, IAM); no secret, no port. The function starts one task per recording.
# - a FIFO queue and its FIFO dead-letter queue (SQS-managed encryption, TLS only); the dead-letter alarm is in
#   modules/scaler, beside its topic.
# - function recording-handoff outside the VPC (the scan of ready/ every minute, the stopped worker tasks), function
#   recording-start outside the VPC for the queue alone (landing S1-06f; reserved and maximum concurrency 5), both with
#   handler index.recordingHandoff, and function recording-handoff-files in the isolated subnets with /handoff mounted
#   (NFS only).

locals {
  # Platform eks has no recording worker yet (landing E09).
  rw       = local.off_host && !local.eks ? 1 : 0
  rw_set   = var.generations[var.config.bbb.generation].images
  rw_size  = try(var.config.recording.worker, { cpu = 2048, memoryMiB = 4096, storageGiB = 50 })
  rw_repos = distinct(compact([for i in ["bbb-recordings", "redis"] : var.registry.repository_arns["${local.rw_set}/${i}"]]))
  rw_hook  = var.upstream_files["scalelite-post-publish"]
  rw_mount = { handoff = "/mnt/handoff", spool = "/mnt/spool" }
  # The queues' names; modules/scaler names the dead-letter queue in its alarm the same way.
  rw_queues   = { queue = "bbb-${local.stage}-recordings.fifo", dead = "bbb-${local.stage}-recording-dead-letters.fifo" }
  rw_family   = "bbb-${local.stage}-recording-worker"
  rw_contract = jsondecode(file("${path.module}/../../../automation/dist/environment.json"))
  rw_functions = local.rw == 1 ? {
    handoff = { id = "RecordingHandoff", log = "recording-handoff", handler = "index.recordingHandoff", role = "rhandoff" }
    start   = { id = "RecordingStart", log = "recording-start", handler = "index.recordingHandoff", role = "rstart" }
    files   = { id = "HandoffFiles", log = "recording-handoff-files", handler = "index.handoffFiles", role = "hfiles" }
  } : {}
  # START_CONCURRENCY of cdk/lib/recording-worker.ts: the start function's reserved concurrency and its queue's maximum.
  rw_start_concurrency = 5
  rw_log_statements = { for k, f in local.rw_functions : k => [
    { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.recording_worker_function[k].arn}:*" },
    local.log_key_statement,
  ] }
  rw_on_cluster = { ArnEquals = { "ecs:cluster" = var.cluster.cluster_arn } }
  # The scaler's namespace (modules/scaler metric_namespace): StaleRecordings with the dimension Stage.
  rw_namespace = "BBB/Cluster"
}

resource "aws_cloudwatch_log_group" "recording_worker" {
  count             = local.rw
  name              = "/bbb/${local.stage}/recording-worker"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.data.key_arn
  skip_destroy      = var.config.retainData
}

resource "aws_iam_role" "recording_worker_task" {
  count              = local.rw
  name_prefix        = "bbb-${local.stage}-rworker-t-"
  description        = "scalable-bigbluebutton ${local.stage}: recording worker tasks"
  assume_role_policy = local.task_trust
}

# EFS through the two access points only.
resource "aws_iam_role_policy" "recording_worker_task" {
  count = local.rw
  name  = "task"
  role  = aws_iam_role.recording_worker_task[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [for p in ["handoff", "spool"] : {
      Effect    = "Allow"
      Action    = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
      Resource  = var.data.file_system.arn
      Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = var.data.file_system.access_points[p].arn } }
    }]
  })
}

resource "aws_iam_role" "recording_worker_execution" {
  count              = local.rw
  name_prefix        = "bbb-${local.stage}-rworker-x-"
  description        = "scalable-bigbluebutton ${local.stage}: ECS task execution role (bbb-recordings, redis)"
  assume_role_policy = local.task_trust
}

resource "aws_iam_role_policy" "recording_worker_execution" {
  count = local.rw
  name  = "execution"
  role  = aws_iam_role.recording_worker_execution[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      slice([
        { Effect = "Allow", Action = var.registry.pull.repository_actions, Resource = local.rw_repos },
        { Effect = "Allow", Action = var.registry.pull.authorization_actions, Resource = "*" },
      ], 0, length(local.rw_repos) == 0 ? 0 : 2),
      [
        { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.recording_worker[0].arn}:*" },
        local.log_key_statement,
      ],
    )
  })
}

resource "aws_ecs_task_definition" "recording_worker" {
  count                    = local.rw
  family                   = local.rw_family
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(local.rw_size.cpu)
  memory                   = tostring(local.rw_size.memoryMiB)
  execution_role_arn       = aws_iam_role.recording_worker_execution[0].arn
  task_role_arn            = aws_iam_role.recording_worker_task[0].arn
  container_definitions = jsonencode([
    {
      name        = "redis"
      image       = var.registry.images["${local.rw_set}/redis"]
      essential   = true
      command     = ["valkey-server", "--bind", "127.0.0.1", "--protected-mode", "yes", "--save", "", "--appendonly", "no"]
      healthCheck = { command = ["CMD", "valkey-cli", "-h", "127.0.0.1", "ping"], interval = 10, timeout = 5, retries = 6, startPeriod = 10 }
      logConfiguration = {
        logDriver = "awslogs"
        options   = merge({ "awslogs-group" = aws_cloudwatch_log_group.recording_worker[0].name, "awslogs-stream-prefix" = "redis", "awslogs-region" = local.region }, local.log_mode)
      }
      linuxParameters = { initProcessEnabled = true }
      environment     = []
      mountPoints     = []
      portMappings    = []
      systemControls  = []
      volumesFrom     = []
    },
    {
      name       = "worker"
      image      = var.registry.images["${local.rw_set}/bbb-recordings"]
      essential  = true
      entryPoint = ["ruby", "-e", file("${path.module}/../../../assets/recording-worker/recording-worker.rb")]
      # RECORDING_ID and ATTEMPT come with each RunTask (container override). Keys in the order jsonencode writes them.
      environment = [
        { name = "PLAYBACK_HOST", value = "scalelite.${var.config.domain}" },
        { name = "SCALELITE_POST_PUBLISH", value = local.rw_hook },
        { name = "SCALELITE_POST_PUBLISH_SHA256", value = sha256(local.rw_hook) },
      ]
      dependsOn = [{ containerName = "redis", condition = "HEALTHY" }]
      mountPoints = [
        { sourceVolume = "handoff", containerPath = local.rw_mount.handoff, readOnly = false },
        { sourceVolume = "spool", containerPath = local.rw_mount.spool, readOnly = false },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options   = merge({ "awslogs-group" = aws_cloudwatch_log_group.recording_worker[0].name, "awslogs-stream-prefix" = "worker", "awslogs-region" = local.region }, local.log_mode)
      }
      linuxParameters = { initProcessEnabled = true }
      portMappings    = []
      systemControls  = []
      volumesFrom     = []
    },
  ])

  ephemeral_storage {
    size_in_gib = local.rw_size.storageGiB
  }

  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }

  dynamic "volume" {
    for_each = ["handoff", "spool"]
    content {
      name = volume.value
      efs_volume_configuration {
        file_system_id     = var.data.file_system.id
        transit_encryption = "ENABLED"
        authorization_config {
          access_point_id = var.data.file_system.access_points[volume.value].id
          iam             = "ENABLED"
        }
      }
    }
  }

  lifecycle {
    precondition {
      condition     = contains(keys(var.data.file_system.access_points), "handoff") && contains(keys(var.network.security_group_ids), "recordingWorker")
      error_message = "recording.offHost: modules/data has no handoff access point or modules/network no recordingWorker group."
    }
  }
}

# ---- the queues

resource "aws_sqs_queue" "recording_dead" {
  #checkov:skip=CKV_AWS_27:Encrypted at rest with SQS-managed keys (SSE-SQS); a message holds only a record id and an attempt count, so the stage key would add grants to every sender and reader for no gain.
  count                     = local.rw
  name                      = local.rw_queues.dead
  fifo_queue                = true
  sqs_managed_sse_enabled   = true
  message_retention_seconds = 1209600
}

resource "aws_sqs_queue" "recording" {
  #checkov:skip=CKV_AWS_27:Encrypted at rest with SQS-managed keys (SSE-SQS); a message holds only a record id and an attempt count, so the stage key would add grants to every sender and reader for no gain.
  count                      = local.rw
  name                       = local.rw_queues.queue
  fifo_queue                 = true
  sqs_managed_sse_enabled    = true
  message_retention_seconds  = 1209600
  visibility_timeout_seconds = 360
}

# MAX_RECEIVES of cdk/lib/recording-worker.ts: after 5 receives the dead-letter queue (at least 5, as Lambda advises). A resource of its own, so that
# the policy is a value Terraform knows (a property of the queue in CloudFormation).
resource "aws_sqs_queue_redrive_policy" "recording" {
  count          = local.rw
  queue_url      = aws_sqs_queue.recording[0].url
  redrive_policy = jsonencode({ deadLetterTargetArn = aws_sqs_queue.recording_dead[0].arn, maxReceiveCount = 5 })
}

# TLS only, as CDK's enforceSSL writes it.
resource "aws_sqs_queue_policy" "recording" {
  for_each  = local.rw == 1 ? { queue = aws_sqs_queue.recording[0], dead = aws_sqs_queue.recording_dead[0] } : {}
  queue_url = each.value.url
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Deny"
      Principal = { AWS = "*" }
      Action    = "sqs:*"
      Resource  = each.value.arn
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
}

# ---- the two functions

resource "aws_iam_role" "recording_worker_function" {
  for_each           = local.rw_functions
  name_prefix        = "bbb-${local.stage}-${each.value.role}-"
  description        = "scalable-bigbluebutton ${local.stage}: ${each.value.log} function"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }] })
}

resource "aws_cloudwatch_log_group" "recording_worker_function" {
  for_each          = local.rw_functions
  name              = "/bbb/${local.stage}/${each.value.log}"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.data.key_arn
  skip_destroy      = var.config.retainData
}

# The /handoff access point and the network interfaces Lambda attaches in the VPC (AWSLambdaVPCAccessExecutionRole).
resource "aws_iam_role_policy" "recording_worker_files" {
  count = local.rw
  name  = "handoff-files"
  role  = aws_iam_role.recording_worker_function["files"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.rw_log_statements["files"], [
      {
        Effect    = "Allow"
        Action    = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
        Resource  = var.data.file_system.arn
        Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = var.data.file_system.access_points["handoff"].arn } }
      },
      {
        Effect   = "Allow"
        Action   = ["ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:DeleteNetworkInterface", "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"]
        Resource = "*"
      },
    ])
  })
}

resource "aws_lambda_function" "recording_worker_files" {
  #checkov:skip=CKV_AWS_116:Called synchronously by the recording hand-off function, which gets the answer or the error; a dead-letter queue would hold nothing.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:As in the CDK app: its log group under the stage key; no X-Ray.
  #checkov:skip=CKV_AWS_173:The environment holds one path, no secret.
  count                          = local.rw
  function_name                  = "bbb-${local.stage}-recording-handoff-files"
  description                    = "scalable-bigbluebutton ${local.stage}: recording-handoff-files (landing S1-06c)"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.handoffFiles"
  role                           = aws_iam_role.recording_worker_function["files"].arn
  timeout                        = 60
  memory_size                    = 256
  reserved_concurrent_executions = 1

  # Nothing but NFS to EFS: no AWS API, no internet.
  vpc_config {
    subnet_ids         = var.network.isolated_subnet_ids
    security_group_ids = [lookup(var.network.security_group_ids, "handoffFiles", null)]
  }

  file_system_config {
    arn              = var.data.file_system.access_points["handoff"].arn
    local_mount_path = local.rw_mount.handoff
  }

  environment {
    variables = { HANDOFF_ROOT = local.rw_mount.handoff }
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.recording_worker_function["files"].name
  }

  lifecycle {
    precondition {
      condition     = join(",", sort(keys(local.rw_contract.handoffFiles))) == "HANDOFF_ROOT"
      error_message = "automation/dist/environment.json: the hand-off files function reads ${join(", ", sort(keys(local.rw_contract.handoffFiles)))}; this function sets HANDOFF_ROOT."
    }
  }
  depends_on = [aws_iam_role_policy.recording_worker_files]
}

# The hand-off function: SendMessage only to the two queues, the files function, StaleRecordings into BBB/Cluster.
resource "aws_iam_role_policy" "recording_worker_handoff" {
  count = local.rw
  name  = "recording-handoff"
  role  = aws_iam_role.recording_worker_function["handoff"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.rw_log_statements["handoff"], [
      { Effect = "Allow", Action = "sqs:SendMessage", Resource = [aws_sqs_queue.recording_dead[0].arn, aws_sqs_queue.recording[0].arn] },
      { Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.recording_worker_files[0].arn },
      # PutMetricData has no resource-level form; held to the namespace.
      { Effect = "Allow", Action = "cloudwatch:PutMetricData", Resource = "*", Condition = { StringEquals = { "cloudwatch:namespace" = local.rw_namespace } } },
    ])
  })
}

# The start function: the queue; RunTask only for the worker on this cluster; PassRole only for its two roles.
resource "aws_iam_role_policy" "recording_worker_start" {
  count = local.rw
  name  = "recording-start"
  role  = aws_iam_role.recording_worker_function["start"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.rw_log_statements["start"], [
      { Effect = "Allow", Action = ["sqs:ChangeMessageVisibility", "sqs:DeleteMessage", "sqs:GetQueueAttributes", "sqs:GetQueueUrl", "sqs:ReceiveMessage"], Resource = aws_sqs_queue.recording[0].arn },
      { Effect = "Allow", Action = "ecs:RunTask", Resource = aws_ecs_task_definition.recording_worker[0].arn, Condition = local.rw_on_cluster },
      # ListTasks has no resource-level permission; the condition holds it to the cluster.
      { Effect = "Allow", Action = "ecs:ListTasks", Resource = "*", Condition = local.rw_on_cluster },
      # The tags the task takes from its task definition at RunTask (propagateTags), only then.
      { Effect = "Allow", Action = "ecs:TagResource", Resource = "arn:aws:ecs:${local.region}:${local.account}:task/*", Condition = { StringEquals = { "ecs:CreateAction" = "RunTask" } } },
      {
        Effect    = "Allow"
        Action    = "iam:PassRole"
        Resource  = [aws_iam_role.recording_worker_execution[0].arn, aws_iam_role.recording_worker_task[0].arn]
        Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      },
    ])
  })
}

resource "aws_lambda_function" "recording_worker_handoff" {
  #checkov:skip=CKV_AWS_116:The schedule's next minute repeats a lost scan, and EventBridge retries a task state change; a dead-letter queue would hold nothing to act on.
  #checkov:skip=CKV_AWS_117:Outside the VPC on purpose: it calls ECS, SQS, Lambda and CloudWatch, which a VPC without NAT gateway or interface endpoints cannot reach; the hand-off files are reached only through the hand-off files function.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:As in the CDK app: its log group under the stage key; no X-Ray.
  #checkov:skip=CKV_AWS_173:The environment holds names, ARNs and paths, no secret.
  count                          = local.rw
  function_name                  = "bbb-${local.stage}-recording-handoff"
  description                    = "scalable-bigbluebutton ${local.stage}: recording-handoff (landing S1-06c)"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.recordingHandoff"
  role                           = aws_iam_role.recording_worker_function["handoff"].arn
  timeout                        = 60
  memory_size                    = 256
  reserved_concurrent_executions = 1

  environment {
    variables = {
      CLUSTER_ARN         = var.cluster.cluster_arn
      TASK_DEFINITION_ARN = aws_ecs_task_definition.recording_worker[0].arn
      SUBNETS             = join(",", var.network.public_subnet_ids)
      SECURITY_GROUP      = lookup(var.network.security_group_ids, "recordingWorker", null)
      QUEUE_URL           = aws_sqs_queue.recording[0].url
      DEAD_LETTER_URL     = aws_sqs_queue.recording_dead[0].url
      FILES_FUNCTION      = aws_lambda_function.recording_worker_files[0].function_name
      STAGE               = local.stage
      METRIC_NAMESPACE    = local.rw_namespace
    }
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.recording_worker_function["handoff"].name
  }

  lifecycle {
    precondition {
      condition     = join(",", sort(keys(local.rw_contract.recordingHandoff))) == "CLUSTER_ARN,DEAD_LETTER_URL,FILES_FUNCTION,METRIC_NAMESPACE,QUEUE_URL,SECURITY_GROUP,STAGE,SUBNETS,TASK_DEFINITION_ARN"
      error_message = "automation/dist/environment.json: the recording hand-off function reads ${join(", ", sort(keys(local.rw_contract.recordingHandoff)))}; this function sets another list."
    }
  }
  depends_on = [aws_iam_role_policy.recording_worker_handoff]
}

# The queue alone (landing S1-06f): its own concurrency, so that a scan never throttles a start.
resource "aws_lambda_function" "recording_worker_start" {
  #checkov:skip=CKV_AWS_116:Its queue has a dead-letter queue.
  #checkov:skip=CKV_AWS_117:Outside the VPC on purpose: it calls ECS, SQS, Lambda and CloudWatch, which a VPC without NAT gateway or interface endpoints cannot reach; the hand-off files are reached only through the hand-off files function.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:As in the CDK app: its log group under the stage key; no X-Ray.
  #checkov:skip=CKV_AWS_173:The environment holds names, ARNs and paths, no secret.
  count                          = local.rw
  function_name                  = "bbb-${local.stage}-recording-start"
  description                    = "scalable-bigbluebutton ${local.stage}: recording-start (landing S1-06f)"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.recordingHandoff"
  role                           = aws_iam_role.recording_worker_function["start"].arn
  timeout                        = 60
  memory_size                    = 256
  reserved_concurrent_executions = local.rw_start_concurrency

  environment {
    variables = {
      CLUSTER_ARN         = var.cluster.cluster_arn
      TASK_DEFINITION_ARN = aws_ecs_task_definition.recording_worker[0].arn
      SUBNETS             = join(",", var.network.public_subnet_ids)
      SECURITY_GROUP      = lookup(var.network.security_group_ids, "recordingWorker", null)
      QUEUE_URL           = aws_sqs_queue.recording[0].url
      DEAD_LETTER_URL     = aws_sqs_queue.recording_dead[0].url
      FILES_FUNCTION      = aws_lambda_function.recording_worker_files[0].function_name
      STAGE               = local.stage
      METRIC_NAMESPACE    = local.rw_namespace
    }
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.recording_worker_function["start"].name
  }

  lifecycle {
    precondition {
      condition     = join(",", sort(keys(local.rw_contract.recordingHandoff))) == "CLUSTER_ARN,DEAD_LETTER_URL,FILES_FUNCTION,METRIC_NAMESPACE,QUEUE_URL,SECURITY_GROUP,STAGE,SUBNETS,TASK_DEFINITION_ARN"
      error_message = "automation/dist/environment.json: the recording hand-off function reads ${join(", ", sort(keys(local.rw_contract.recordingHandoff)))}; this function sets another list."
    }
  }
  depends_on = [aws_iam_role_policy.recording_worker_start]
}

# One message at a time, failures reported per message.
resource "aws_lambda_event_source_mapping" "recording_worker" {
  count                   = local.rw
  event_source_arn        = aws_sqs_queue.recording[0].arn
  function_name           = aws_lambda_function.recording_worker_start[0].arn
  batch_size              = 1
  function_response_types = ["ReportBatchItemFailures"]

  # Never more at once than the function may run: a batch is never throttled.
  scaling_config {
    maximum_concurrency = local.rw_start_concurrency
  }
}

# ---- the rules

resource "aws_cloudwatch_event_rule" "recording_worker_scan" {
  count               = local.rw
  name_prefix         = "bbb-${local.stage}-rscan-"
  description         = "scalable-bigbluebutton ${local.stage}: scan the recording hand-off every minute"
  schedule_expression = "rate(1 minute)"
  state               = "ENABLED"
}

resource "aws_cloudwatch_event_target" "recording_worker_scan" {
  count     = local.rw
  rule      = aws_cloudwatch_event_rule.recording_worker_scan[0].name
  target_id = "Target0"
  arn       = aws_lambda_function.recording_worker_handoff[0].arn
  input     = jsonencode({ source = "schedule" })

  retry_policy {
    maximum_retry_attempts       = 0
    maximum_event_age_in_seconds = 60
  }
}

resource "aws_cloudwatch_event_rule" "recording_worker_stopped" {
  count       = local.rw
  name_prefix = "bbb-${local.stage}-rstopped-"
  description = "scalable-bigbluebutton ${local.stage}: a recording worker task stopped"
  state       = "ENABLED"
  event_pattern = jsonencode({
    source        = ["aws.ecs"]
    "detail-type" = ["ECS Task State Change"]
    detail        = { clusterArn = [var.cluster.cluster_arn], lastStatus = ["STOPPED"], group = ["family:${local.rw_family}"] }
  })
}

# A lost end would leave the recording in queued/: retried for six hours.
resource "aws_cloudwatch_event_target" "recording_worker_stopped" {
  count     = local.rw
  rule      = aws_cloudwatch_event_rule.recording_worker_stopped[0].name
  target_id = "Target0"
  arn       = aws_lambda_function.recording_worker_handoff[0].arn

  retry_policy {
    maximum_retry_attempts       = 8
    maximum_event_age_in_seconds = 21600
  }
}

resource "aws_lambda_permission" "recording_worker" {
  for_each      = local.rw == 1 ? { scan = aws_cloudwatch_event_rule.recording_worker_scan[0].arn, stopped = aws_cloudwatch_event_rule.recording_worker_stopped[0].arn } : {}
  statement_id  = "events-${each.key}"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.recording_worker_handoff[0].arn
  principal     = "events.amazonaws.com"
  source_arn    = each.value
}
