provider "aws" {
  region              = local.config.region
  allowed_account_ids = [local.config.account]

  default_tags {
    tags = local.tags
  }
}
