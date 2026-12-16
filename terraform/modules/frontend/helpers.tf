# The deploy helpers of the Frontend layer (cdk/lib/deploy-helpers.ts):
# the same functions from the shared automation build (automation/dist), called by Terraform
# through aws_lambda_invocation with lifecycle_scope CRUD instead of CloudFormation custom resources
# (automation/src/lifecycle.ts). Each has its own role with nothing but its statements and its log stream rights, its own
# log group (/bbb/<stage>/<name>-helper), one invocation at a time and no retry of a failed event.
# - db-users: per application a login role with the password of its own secret and the database it owns, through the
#   RDS Data API with the admin secret; no service and no task reads the admin secret.
# - smtp-password: an IAM access key for the SES sending user and its SMTP password in a secret; the key never reaches
#   the state (the provider's ses_smtp_password_v4 would put it there).
# - greenlight-setup: runs the setup task (database, site settings, administrator) before the Greenlight service.

locals {
  # The address Greenlight sends from (smtpSender()); the sending user may use no other.
  sender = "noreply@${var.config.domain}"

  task_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
    }]
  })
  lambda_trust = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
  # The stage key for a writer of a log group under it, only through CloudWatch Logs.
  log_key_statement = {
    Effect    = "Allow"
    Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
    Resource  = var.data.key_arn
    Condition = { StringEquals = { "kms:ViaService" = "logs.${local.region}.amazonaws.com" } }
  }
  # The stage key for a helper that reads or writes secrets, only through Secrets Manager.
  secrets_key_statement = {
    Effect    = "Allow"
    Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
    Resource  = var.data.key_arn
    Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.${local.region}.amazonaws.com" } }
  }
  # ECS Exec (debugAccess only), as CDK adds it to a service's task role with enableExecuteCommand.
  exec_statements = [
    {
      Effect   = "Allow"
      Action   = ["ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel", "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel"]
      Resource = "*"
    },
    { Effect = "Allow", Action = ["kms:Decrypt", "kms:GenerateDataKey"], Resource = var.data.key_arn },
  ]

  # Each helper by its name and the export of automation/src/index.ts it runs.
  # Platform eks (landing E05): no greenlight-setup helper; the cluster's applier runs the Job greenlight-setup (eks.tf).
  helpers = { for k, v in {
    "db-users" = "dbUsers"
    # checkov:skip=CKV_SECRET_6:The name of a deploy helper and of its handler export (smtpPassword), no secret value.
    "smtp-password"    = "smtpPassword"
    "greenlight-setup" = "greenlightSetup"
  } : k => v if local.ecs || k != "greenlight-setup" }
  automation_zip = "${local.automation_dir}/automation.zip"
  app_secrets    = [for app in sort(keys(var.data.app_databases)) : var.data.app_databases[app].secret_arn]
  tasks_arn      = local.ecs ? "arn:aws:ecs:${local.region}:${local.account}:task/${var.cluster.cluster_name}/*" : null
  in_cluster     = { ArnEquals = { "ecs:cluster" = var.cluster.cluster_arn } }
  helper_statements = {
    # SQL only on this cluster; read only the admin secret and the two application secrets, write only the latter.
    "db-users" = [
      { Effect = "Allow", Action = "rds-data:ExecuteStatement", Resource = var.data.database.cluster_arn },
      { Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = concat([var.data.database.admin_secret_arn], local.app_secrets) },
      { Effect = "Allow", Action = "secretsmanager:PutSecretValue", Resource = local.app_secrets },
      local.secrets_key_statement,
    ]
    # Keys only of the sending user; only its secret.
    "smtp-password" = [
      { Effect = "Allow", Action = ["iam:CreateAccessKey", "iam:DeleteAccessKey", "iam:ListAccessKeys"], Resource = aws_iam_user.smtp.arn },
      { Effect = "Allow", Action = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"], Resource = aws_secretsmanager_secret.smtp.arn },
      local.secrets_key_statement,
    ]
    # Start only the setup task definition in this cluster, pass only its two roles, read or stop only this cluster's
    # tasks; a task id exists only after RunTask, so the resource is every task of this cluster.
    "greenlight-setup" = [
      { Effect = "Allow", Action = "ecs:RunTask", Resource = one(aws_ecs_task_definition.setup[*].arn), Condition = local.in_cluster },
      {
        Effect    = "Allow"
        Action    = "iam:PassRole"
        Resource  = [for r in [aws_iam_role.task, aws_iam_role.execution] : try(r["greenlight-setup"].arn, null)]
        Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      },
      { Effect = "Allow", Action = ["ecs:DescribeTasks", "ecs:StopTask"], Resource = local.tasks_arn, Condition = local.in_cluster },
      # RunTask with propagateTags tags the new task; allowed only as part of RunTask.
      { Effect = "Allow", Action = "ecs:TagResource", Resource = local.tasks_arn, Condition = { StringEquals = { "ecs:CreateAction" = "RunTask" } } },
    ]
  }
}

resource "aws_iam_role" "helper" {
  for_each           = local.helpers
  name_prefix        = "bbb-${local.stage}-helper-"
  description        = "${local.project} ${local.stage}: deploy helper ${each.key}"
  assume_role_policy = local.lambda_trust
}

resource "aws_cloudwatch_log_group" "helper" {
  for_each          = local.helpers
  name              = "/bbb/${local.stage}/${each.key}-helper"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.data.key_arn
  skip_destroy      = var.config.retainData
}

resource "aws_iam_role_policy" "helper" {
  for_each = local.helpers
  name     = each.key
  role     = aws_iam_role.helper[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.helper[each.key].arn}:*" },
      local.log_key_statement,
    ], local.helper_statements[each.key])
  })
}

resource "aws_lambda_function" "helper" {
  #checkov:skip=CKV_AWS_116:Terraform invokes the helper and receives its answer or its failure; a dead-letter queue would hold events nobody waits for.
  #checkov:skip=CKV_AWS_117:The helper only calls AWS APIs (ECS, IAM, Secrets Manager, RDS Data API); without a NAT gateway a VPC would cut it off from them.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:A deploy helper that runs once per apply; its log group under the stage key is enough, as in the CDK app.
  for_each                       = local.helpers
  function_name                  = "bbb-${local.stage}-${each.key}"
  description                    = "${local.project} ${local.stage}: deploy helper ${each.key}"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.${each.value}"
  role                           = aws_iam_role.helper[each.key].arn
  timeout                        = 900
  memory_size                    = 256
  reserved_concurrent_executions = 1

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.helper[each.key].name
  }

  # No call before the rights exist. IAM applies them only eventually; a helper repeats a call IAM refuses
  # (automation/src/iam-wait.ts), so a first apply does not fail on that delay.
  depends_on = [aws_iam_role_policy.helper]
}

resource "aws_lambda_function_event_invoke_config" "helper" {
  for_each               = local.helpers
  function_name          = aws_lambda_function.helper[each.key].function_name
  qualifier              = "$LATEST"
  maximum_retry_attempts = 0
}

# The db-users helper on every create and update; its result names, per role, the version id of that role's secret.
# The input has the names of the helper's contract (automation dist/environment.json, dbUsers), as the CDK app passes.
resource "aws_lambda_invocation" "db_users" {
  function_name   = aws_lambda_function.helper["db-users"].function_name
  lifecycle_scope = "CRUD"
  input = jsonencode({
    ClusterArn       = var.data.database.cluster_arn
    MasterSecretArn  = var.data.database.admin_secret_arn
    PasswordRotation = tostring(try(var.config.aurora.passwordRotation, 0))
    Users = [for app in sort(keys(var.data.app_databases)) : {
      Role      = var.data.app_databases[app].user
      Database  = var.data.app_databases[app].database
      SecretArn = var.data.app_databases[app].secret_arn
      CreateDb  = tostring(var.data.app_databases[app].createDb)
    }]
  })

  lifecycle {
    precondition {
      condition     = join(",", sort(keys(jsondecode(file("${local.automation_dir}/environment.json")).dbUsers))) == "ClusterArn,MasterSecretArn,PasswordRotation,Users"
      error_message = "automation/dist/environment.json: the db-users helper's contract changed; pass its properties here as the CDK app does (DbUsers, cdk/lib/deploy-helpers.ts)."
    }
  }
}

# SMTP credentials for Greenlight's mail through SES: a dedicated user that may send only from the sender address of
# the domain identity. The group carries the permission (the SES guide's advice since 2024), the user only the key.
# While the account is in the SES sandbox, SES also authorizes the send against the recipient's verified address
# identity; the administrator's address is the one recipient the stage itself configures.
resource "aws_iam_group" "smtp" {
  name = "bbb-${local.stage}-smtp-sending"
}

resource "aws_iam_group_policy" "smtp" {
  name  = "send"
  group = aws_iam_group.smtp.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "ses:SendRawEmail"
      Resource  = [for id in [var.config.domain, var.config.adminEmail] : "arn:aws:ses:${local.region}:${local.account}:identity/${id}"]
      Condition = { StringEquals = { "ses:FromAddress" = local.sender } }
    }]
  })
}

resource "aws_iam_user" "smtp" {
  #checkov:skip=CKV_AWS_273:SES SMTP authenticates only with an IAM access key; this user has no console access and may only send from one address (its group's policy).
  name = "bbb-${local.stage}-smtp"
}

resource "aws_iam_user_group_membership" "smtp" {
  user   = aws_iam_user.smtp.name
  groups = [aws_iam_group.smtp.name]
}

# Only the helper writes this secret (user name and SMTP password). Unlike CloudFormation, no placeholder value: a
# version Terraform wrote would come back on a later apply over the helper's credentials.
resource "aws_secretsmanager_secret" "smtp" {
  #checkov:skip=CKV2_AWS_57:Derived from an IAM access key the smtp-password helper makes; a change of the user or the secret makes a new key, and the stage deletes it. Secrets Manager rotation cannot make SES SMTP passwords.
  name_prefix             = "bbb-${local.stage}-smtp-"
  description             = "${local.project} ${local.stage}: SES SMTP user name and password of Greenlight (written by the smtp-password helper)"
  kms_key_id              = var.data.key_arn
  recovery_window_in_days = var.config.retainData ? 30 : 0
}

resource "aws_lambda_invocation" "smtp" {
  function_name   = aws_lambda_function.helper["smtp-password"].function_name
  lifecycle_scope = "CRUD"
  input           = jsonencode({ UserName = aws_iam_user.smtp.name, SecretId = aws_secretsmanager_secret.smtp.arn, Region = local.region })

  # On delete the helper removes every key of the user, so that the user can go.
  depends_on = [aws_iam_user_group_membership.smtp]
}

# The administrator's first password, read once by the setup task; Greenlight keeps its own hash. Greenlight asks for
# a lower- and an upper-case letter, a digit and a symbol (User model, 3.9.1); every character of Secrets Manager's
# punctuation set is in Greenlight's list. A new adminEmail writes a new value, as CloudFormation generates one.
ephemeral "random_password" "admin" {
  length           = 32
  special          = true
  override_special = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"
  min_upper        = 1
  min_lower        = 1
  min_numeric      = 1
  min_special      = 1
}

resource "aws_secretsmanager_secret" "admin" {
  #checkov:skip=CKV2_AWS_57:The administrator's first password, read once by the setup task; Greenlight keeps its own hash, so a rotated value would not reach it. The administrator changes it in Greenlight.
  name_prefix             = "bbb-${local.stage}-greenlight-admin-"
  description             = "${local.project} ${local.stage}: Greenlight administrator (email, password)"
  kms_key_id              = var.data.key_arn
  recovery_window_in_days = var.config.retainData ? 30 : 0
}

resource "aws_secretsmanager_secret_version" "admin" {
  secret_id                = aws_secretsmanager_secret.admin.id
  secret_string_wo         = jsonencode({ email = var.config.adminEmail, password = ephemeral.random_password.admin.result })
  secret_string_wo_version = parseint(substr(sha256(var.config.adminEmail), 0, 8), 16)
}

# The setup task on every create and on every change of its task definition (image, settings, variables) or of the
# administrator's address; the task must be able to pull its image and read its secrets when it starts.
resource "aws_lambda_invocation" "greenlight_setup" {
  count           = local.ecs ? 1 : 0
  function_name   = aws_lambda_function.helper["greenlight-setup"].function_name
  lifecycle_scope = "CRUD"
  input = jsonencode({
    Cluster        = var.cluster.cluster_arn
    TaskDefinition = aws_ecs_task_definition.setup[0].arn
    ContainerName  = "greenlight-setup"
    Subnets        = var.network.public_subnet_ids
    SecurityGroups = [var.network.security_group_ids["tasks"]]
    AssignPublicIp = "ENABLED"
    # Not read by the helper: a new address in the config runs the setup again, which then creates that administrator.
    AdminEmail = var.config.adminEmail
  })

  # The setup migrates Greenlight's database as Greenlight's user: both must exist.
  depends_on = [aws_lambda_invocation.db_users, aws_iam_role_policy.execution, aws_iam_role.task, aws_secretsmanager_secret_version.admin]
}
