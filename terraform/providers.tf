provider "aws" {
  region = local.config.region
  # The account of the configuration only; a session for another account stops before any change.
  allowed_account_ids = [local.config.account]

  # project, stage and owner on every resource that takes tags, as the CDK app tags every stack.
  default_tags {
    tags = local.tags
  }

  # The scaler's marks on the slot groups (automation/src/observe.ts TAG_PREFIX; its IAM policy allows no other key):
  # written at run time, never by Terraform, so a plan neither removes nor shows them. No configured tag starts
  # with it. Not lifecycle ignore_changes: the tag blocks of aws_autoscaling_group are a set, which it cannot address by
  # key, and ignoring all of them would leave the static tags unmanaged.
  ignore_tags {
    key_prefixes = ["bbb:scaler:"]
  }
}
