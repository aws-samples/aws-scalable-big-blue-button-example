# The stage's copy of BigBlueButton's default.pdf (DefaultPresentation of cdk/lib/deploy-helpers.ts; landing RC4):
# a secret under the stage key that the default-presentation helper fills at apply time from the pinned commit URL
# (automation dist/environment.json, defaultPresentation), after checking size and SHA-256. The hosts never fetch it
# from the internet: the ECS agent hands it to the meet task's one-off container default-presentation, which writes
# nginx's /www/default.pdf. An unchanged pin fetches nothing; a failed fetch fails the apply and leaves the stored copy.

locals {
  default_presentation = jsondecode(file("${path.module}/../../../automation/dist/environment.json")).defaultPresentation
  # DEFAULT_PRESENTATION_START of bbb-slot-generation.ts: the stored file into the host file nginx serves, checked by
  # its SHA-256; on failure the file is emptied (meetings start without the default slide) and the container ends with 1.
  default_presentation_start = chomp(<<-EOT
    if printf '%s' "$DEFAULT_PRESENTATION" | base64 -d 2> /dev/null > /out/default.pdf && printf '%s  %s\n' ${local.default_presentation.sha256} /out/default.pdf | sha256sum -c -s; then
      echo "default-presentation: /www/default.pdf written (${local.default_presentation.bytes} bytes, SHA-256 ${local.default_presentation.sha256})"
    else
      : > /out/default.pdf
      echo "default-presentation: the stored default.pdf is missing or its SHA-256 is not ${local.default_presentation.sha256}; meetings start without the default slide" >&2
      exit 1
    fi
    EOT
  )
}

# Only the helper writes this secret. Unlike CloudFormation, no placeholder value: a version Terraform wrote would come
# back on a later apply over the helper's file (as the SMTP secret of the Frontend module).
resource "aws_secretsmanager_secret" "default_presentation" {
  #checkov:skip=CKV2_AWS_57:A copy of a public, pinned file (BigBlueButton's default.pdf), not a credential; nothing to rotate.
  name_prefix             = "bbb-${local.stage}-default-presentation-"
  description             = "scalable-bigbluebutton ${local.stage}: BigBlueButton's default.pdf as base64 (written by the default-presentation helper), no secret"
  kms_key_id              = var.data.key_arn
  recovery_window_in_days = 0
}

resource "aws_iam_role" "default_presentation" {
  name_prefix = "bbb-${local.stage}-presentation-"
  description = "scalable-bigbluebutton ${local.stage}: deploy helper default-presentation"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
}

resource "aws_cloudwatch_log_group" "default_presentation" {
  name              = "/bbb/${local.stage}/default-presentation-helper"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.data.key_arn
  skip_destroy      = var.config.retainData
}

# Read and write only this secret, the stage key only through Secrets Manager, and its log group.
resource "aws_iam_role_policy" "default_presentation" {
  name = "default-presentation"
  role = aws_iam_role.default_presentation.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.default_presentation.arn}:*" },
      { Effect = "Allow", Action = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"], Resource = aws_secretsmanager_secret.default_presentation.arn },
      {
        Effect    = "Allow"
        Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource  = var.data.key_arn
        Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.${local.region}.amazonaws.com" } }
      },
      local.log_key_statement,
    ]
  })
}

resource "aws_lambda_function" "default_presentation" {
  #checkov:skip=CKV_AWS_116:Terraform invokes the helper and receives its answer or its failure; a dead-letter queue would hold events nobody waits for.
  #checkov:skip=CKV_AWS_117:The helper fetches the pinned file from GitHub and calls Secrets Manager; without a NAT gateway a VPC would cut it off from both.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:A deploy helper that runs once per apply; its log group under the stage key is enough, as in the CDK app.
  #checkov:skip=CKV_AWS_173:The function has no environment variables.
  function_name                  = "bbb-${local.stage}-default-presentation"
  description                    = "scalable-bigbluebutton ${local.stage}: deploy helper default-presentation"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.defaultPresentation"
  role                           = aws_iam_role.default_presentation.arn
  timeout                        = 900
  memory_size                    = 256
  reserved_concurrent_executions = 1

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.default_presentation.name
  }

  # No call before the rights exist.
  depends_on = [aws_iam_role_policy.default_presentation]
}

resource "aws_lambda_function_event_invoke_config" "default_presentation" {
  function_name          = aws_lambda_function.default_presentation.function_name
  qualifier              = "$LATEST"
  maximum_retry_attempts = 0
}

# The input as the CDK custom resource's properties: a new pin is a new input and so an update, which fetches again.
resource "aws_lambda_invocation" "default_presentation" {
  function_name   = aws_lambda_function.default_presentation.function_name
  lifecycle_scope = "CRUD"
  input = jsonencode({
    SecretId = aws_secretsmanager_secret.default_presentation.arn
    Url      = local.default_presentation.url
    Sha256   = local.default_presentation.sha256
    Bytes    = tostring(local.default_presentation.bytes)
  })
}
