# terraform test, offline: the state bucket's protections, under a mock AWS provider (no AWS call; apply here only
# fills in the mock's values). Plus the two refusals of the deploy role.

mock_provider "aws" {}

variables {
  config          = "example"
  deploy_role_arn = "arn:aws:iam::123456789012:role/deploy"
}

run "state_bucket" {
  command = apply

  assert {
    condition     = aws_s3_bucket.state.bucket == "bbb-example-tfstate-123456789012-eu-central-1" && length(aws_s3_bucket.logs.bucket) <= 63
    error_message = "The bucket names come from stage, account and region and fit S3's 63 characters."
  }

  assert {
    condition = alltrue([for b in [aws_s3_bucket_public_access_block.state, aws_s3_bucket_public_access_block.logs] :
    b.block_public_acls && b.block_public_policy && b.ignore_public_acls && b.restrict_public_buckets])
    error_message = "All four Block Public Access settings are on for both buckets."
  }

  assert {
    condition     = aws_s3_bucket_ownership_controls.state.rule[0].object_ownership == "BucketOwnerEnforced" && aws_s3_bucket_ownership_controls.logs.rule[0].object_ownership == "BucketOwnerEnforced"
    error_message = "ACLs are off on both buckets."
  }

  assert {
    condition     = aws_s3_bucket_versioning.state.versioning_configuration[0].status == "Enabled"
    error_message = "The state bucket keeps versions."
  }

  assert {
    condition = (
      one(aws_s3_bucket_server_side_encryption_configuration.state.rule).apply_server_side_encryption_by_default[0].sse_algorithm == "aws:kms" &&
      one(aws_s3_bucket_server_side_encryption_configuration.state.rule).apply_server_side_encryption_by_default[0].kms_master_key_id == aws_kms_key.state.arn &&
      aws_kms_key.state.enable_key_rotation
    )
    error_message = "The state is encrypted with its own rotated KMS key."
  }

  assert {
    condition     = one(aws_s3_bucket_lifecycle_configuration.state.rule).noncurrent_version_expiration[0].noncurrent_days == 90
    error_message = "Old state versions, which hold old secrets, go after 90 days."
  }

  assert {
    condition     = aws_s3_bucket_logging.state.target_bucket == aws_s3_bucket.logs.id
    error_message = "Access to the state bucket is logged into the log bucket."
  }

  assert {
    condition = anytrue([for s in jsondecode(aws_s3_bucket_policy.state.policy).Statement :
    s.Effect == "Deny" && s.Action == "s3:*" && try(s.Condition.Bool["aws:SecureTransport"], "") == "false"])
    error_message = "The state bucket refuses requests without TLS."
  }

  assert {
    condition = anytrue([for s in jsondecode(aws_s3_bucket_policy.state.policy).Statement :
      s.Effect == "Deny" && s.Principal == "*" && s.Resource == "arn:aws:s3:::bbb-example-tfstate-123456789012-eu-central-1/*" &&
    try(s.Condition.ArnNotEquals["aws:PrincipalArn"], "") == "arn:aws:iam::123456789012:role/deploy"])
    error_message = "Only the deploy role reaches the state objects."
  }

  assert {
    condition = [for s in jsondecode(aws_kms_key.state.policy).Statement :
    s.Principal.AWS if contains(flatten([s.Action]), "kms:Decrypt")] == ["arn:aws:iam::123456789012:role/deploy"]
    error_message = "The deploy role, and only it, may decrypt with the state key."
  }

  assert {
    condition     = alltrue([for s in jsondecode(aws_s3_bucket_policy.logs.policy).Statement : s.Effect == "Deny" || can(s.Condition.ArnLike["aws:SourceArn"])])
    error_message = "The log bucket grants nothing but S3 log delivery for the state bucket."
  }
}

run "role_of_another_account" {
  command = plan

  variables {
    deploy_role_arn = "arn:aws:iam::210987654321:role/deploy"
  }

  expect_failures = [aws_s3_bucket_policy.state]
}

# Landing F10 (PE2 finding P1-F1): a stage with platform eks gets its state bucket as well.
run "eks_stage" {
  command = plan

  variables {
    config     = "eks-no-turn"
    config_dir = "../../config/valid"
  }

  assert {
    condition     = aws_s3_bucket.state.bucket == "bbb-eks-no-turn-tfstate-123456789012-eu-central-1"
    error_message = "config/valid/eks-no-turn.json (platform eks) plans its state bucket, named like any other stage's."
  }
}

run "not_a_role" {
  command = plan

  variables {
    deploy_role_arn = "arn:aws:iam::123456789012:user/deploy"
  }

  expect_failures = [var.deploy_role_arn]
}
