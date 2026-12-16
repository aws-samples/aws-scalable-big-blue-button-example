# The Terraform counterpart of `cdk bootstrap`: once per stage, before the first
# `terraform init` of the root module, the bucket that holds its state. Run it with the deploy role:
#   terraform -chdir=terraform/bootstrap init
#   terraform -chdir=terraform/bootstrap apply -var config=<stage> -var deploy_role_arn=arn:aws:iam::<account>:role/<role>
#   terraform -chdir=terraform/bootstrap output -raw backend_config > config/<stage>.s3.tfbackend
# This is a write step in an AWS account; it runs only on the owner's word.
#
# The state holds no secret value (write-only arguments and ephemeral passwords; the smtp-password helper writes the
# SES SMTP password into its secret, terraform/README.md), but account details and endpoints in clear text, so:
# its own KMS key, versioning, all four Block Public Access settings, owner-enforced objects, TLS only, the objects
# readable and writable by the deploy role alone, access logs in a second bucket, old versions gone after 90 days.

module "config" {
  source     = "../modules/config"
  name       = var.config
  config_dir = var.config_dir
  # The state bucket is the same for both platforms: a stage with platform eks gets it too (landing F10, PE2 finding
  # P1-F1); the root module keeps its own refusal without -var eks_preview=true.
  eks_preview = true
}

locals {
  config  = module.config.config
  tags    = module.config.tags
  account = local.config.account
  # Bucket names are global; account and region make them unique. At most 63 characters with a 20-character stage.
  state_bucket = "bbb-${local.config.stage}-tfstate-${local.account}-${local.config.region}"
  log_bucket   = "bbb-${local.config.stage}-tfstate-logs-${local.account}-${local.config.region}"
  state_arn    = "arn:aws:s3:::${local.state_bucket}"
  log_arn      = "arn:aws:s3:::${local.log_bucket}"
  deny_plain_http = {
    Sid       = "DenyInsecureTransport"
    Effect    = "Deny"
    Principal = "*"
    Action    = "s3:*"
    Condition = { Bool = { "aws:SecureTransport" = "false" } }
  }
}

resource "aws_kms_key" "state" {
  description             = "Terraform state of the scalable-bigbluebutton stage ${local.config.stage}"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # The account manages the key through IAM (no lock-out), but its policies cannot use it for data.
        Sid       = "KeyAdministration"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${local.account}:root" }
        Action = [
          "kms:Create*", "kms:Describe*", "kms:Enable*", "kms:List*", "kms:Put*", "kms:Update*", "kms:Revoke*",
          "kms:Disable*", "kms:Get*", "kms:Delete*", "kms:TagResource", "kms:UntagResource", "kms:ScheduleKeyDeletion",
          "kms:CancelKeyDeletion",
        ]
        Resource = "*"
      },
      {
        Sid       = "StateEncryptionByTheDeployRole"
        Effect    = "Allow"
        Principal = { AWS = var.deploy_role_arn }
        Action    = ["kms:Encrypt", "kms:Decrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:DescribeKey"]
        Resource  = "*"
      },
    ]
  })
}

resource "aws_kms_alias" "state" {
  name          = "alias/bbb-${local.config.stage}-tfstate"
  target_key_id = aws_kms_key.state.key_id
}

# ---- The state bucket

resource "aws_s3_bucket" "state" {
  #checkov:skip=CKV_AWS_144:One region by design (config region eu-central-1 only, data stays there); versions and the 90-day history are the recovery path.
  #checkov:skip=CKV2_AWS_62:Nothing consumes events of the state objects; access is in the access logs.
  bucket = local.state_bucket
}

resource "aws_s3_bucket_ownership_controls" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket                  = aws_s3_bucket.state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.state.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    id     = "old-state-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 90
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
  depends_on = [aws_s3_bucket_versioning.state]
}

resource "aws_s3_bucket_logging" "state" {
  bucket        = aws_s3_bucket.state.id
  target_bucket = aws_s3_bucket.logs.id
  target_prefix = "state-access/"
}

resource "aws_s3_bucket_policy" "state" {
  bucket = aws_s3_bucket.state.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      merge(local.deny_plain_http, { Resource = [local.state_arn, "${local.state_arn}/*"] }),
      {
        # The state objects (and the lock file next to them) belong to the deploy role alone. The bucket's own
        # settings stay with the account's administrators, so that bootstrap can run again.
        Sid       = "StateObjectsOnlyForTheDeployRole"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = "${local.state_arn}/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = var.deploy_role_arn } }
      },
    ]
  })

  lifecycle {
    precondition {
      condition     = split(":", var.deploy_role_arn)[4] == local.account
      error_message = "deploy_role_arn must be a role in account ${local.account}, the account of config/${var.config}.json."
    }
  }

  # A bucket policy is refused while Block Public Access is still being set; and the policy must not lock out
  # the encryption settings.
  depends_on = [aws_s3_bucket_public_access_block.state, aws_s3_bucket_server_side_encryption_configuration.state]
}

# ---- The access log bucket of the state bucket

resource "aws_s3_bucket" "logs" {
  #checkov:skip=CKV_AWS_144:One region by design (config region eu-central-1 only); access logs need no copy elsewhere.
  #checkov:skip=CKV_AWS_145:S3 server access logs can only be delivered to a bucket with SSE-S3 (AES256) default encryption, not SSE-KMS.
  #checkov:skip=CKV2_AWS_62:Nothing consumes events of the log objects.
  bucket = local.log_bucket
}

resource "aws_s3_bucket_ownership_controls" "logs" {
  bucket = aws_s3_bucket.logs.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "logs" {
  bucket                  = aws_s3_bucket.logs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "logs" {
  bucket = aws_s3_bucket.logs.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "logs" {
  bucket = aws_s3_bucket.logs.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "logs" {
  bucket = aws_s3_bucket.logs.id
  rule {
    id     = "access-logs"
    status = "Enabled"
    filter {}
    # Access logs carry client addresses: kept as long as the stage keeps its other logs.
    expiration {
      days = local.config.logRetentionDays
    }
    noncurrent_version_expiration {
      noncurrent_days = 1
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
  depends_on = [aws_s3_bucket_versioning.logs]
}

resource "aws_s3_bucket_policy" "logs" {
  bucket = aws_s3_bucket.logs.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      merge(local.deny_plain_http, { Resource = [local.log_arn, "${local.log_arn}/*"] }),
      {
        Sid       = "AccessLogsOfTheStateBucket"
        Effect    = "Allow"
        Principal = { Service = "logging.s3.amazonaws.com" }
        Action    = "s3:PutObject"
        Resource  = "${local.log_arn}/state-access/*"
        Condition = {
          ArnLike      = { "aws:SourceArn" = local.state_arn }
          StringEquals = { "aws:SourceAccount" = local.account }
        }
      },
    ]
  })
  depends_on = [aws_s3_bucket_public_access_block.logs]
}
