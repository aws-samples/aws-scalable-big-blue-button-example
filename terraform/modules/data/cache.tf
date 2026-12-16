# Valkey: TLS required, the AUTH token from Secrets Manager through a write-only argument (never in the state),
# encrypted at rest with the key. cross-az: a primary and a replica in two zones with automatic failover; single-az:
# one node.

locals {
  # VALKEY_VERSION and VALKEY_PARAMETER_GROUP of data-stack.ts: the pin of the CloudFormation line's cache template (tag v7.0.0-rc.5).
  valkey_version = "8.1"
  cross_az       = var.config.cacheAzMode == "cross-az"
}

resource "aws_elasticache_subnet_group" "this" {
  name        = "bbb-${local.stage}-cache"
  description = "${local.project} ${local.stage}: Valkey in the isolated subnets"
  subnet_ids  = var.network.isolated_subnet_ids
}

resource "aws_elasticache_replication_group" "this" {
  #checkov:skip=CKV_AWS_31:Transit encryption is required and the AUTH token is set, through auth_token_wo (write-only, kept out of the state); checkov 3.3.16 looks only for auth_token.
  replication_group_id = "bbb-${local.stage}"
  description          = "${local.project} ${local.stage}: Valkey for Scalelite and Greenlight"
  engine               = "valkey"
  engine_version       = local.valkey_version
  # tflint-ignore: aws_elasticache_replication_group_default_parameter_group # nothing is changed in it, as in the CDK app
  parameter_group_name        = "default.valkey8"
  node_type                   = var.config.cacheNodeType
  port                        = var.network.ports.valkey
  subnet_group_name           = aws_elasticache_subnet_group.this.name
  security_group_ids          = [var.network.security_group_ids.cache]
  network_type                = "ipv4"
  ip_discovery                = "ipv4"
  num_cache_clusters          = local.cross_az ? 2 : 1
  preferred_cache_cluster_azs = local.cross_az ? var.network.availability_zones : [var.network.availability_zones[0]]
  automatic_failover_enabled  = local.cross_az
  multi_az_enabled            = local.cross_az
  at_rest_encryption_enabled  = true
  kms_key_id                  = aws_kms_key.this.arn
  transit_encryption_enabled  = true
  transit_encryption_mode     = "required"
  # The token stored in Secrets Manager, sent only when the group is created or the version changes.
  auth_token_wo              = ephemeral.aws_secretsmanager_secret_version.valkey_auth.secret_string
  auth_token_wo_version      = 1
  snapshot_retention_limit   = var.config.backupRetentionDays
  snapshot_window            = "02:00-03:00"
  maintenance_window         = "sun:04:00-sun:05:00"
  auto_minor_version_upgrade = true
  # retainData: CDK keeps the group; Terraform cannot, so a kept stage leaves a final snapshot instead.
  final_snapshot_identifier = local.retain ? "bbb-${local.stage}-final" : null
}
