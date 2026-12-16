# Aurora PostgreSQL Serverless v2: a writer and a reader in the isolated subnets, TLS forced, the admin password
# managed by RDS in Secrets Manager (never in the state), the RDS Data API on for the db-users helper.

locals {
  # AURORA_VERSION of data-stack.ts: the repository's pin (BBBDBEngineVersion of the CloudFormation line, tag v7.0.0-rc.5).
  aurora_version     = "17.7"
  cluster_identifier = "bbb-${local.stage}"
}

resource "aws_rds_cluster_parameter_group" "this" {
  name_prefix = "bbb-${local.stage}-"
  family      = "aurora-postgresql17"
  description = "${local.project} ${local.stage}: TLS required"

  # pending-reboot is what RDS reports for it; a new cluster starts with the value, so TLS is forced from its
  # first boot. A later change of the value would wait for a reboot of the instances.
  parameter {
    name         = "rds.force_ssl"
    value        = "1"
    apply_method = "pending-reboot"
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_db_subnet_group" "this" {
  name_prefix = "bbb-${local.stage}-"
  description = "Subnets for Database database"
  subnet_ids  = var.network.isolated_subnet_ids
}

resource "aws_rds_cluster" "this" {
  #checkov:skip=CKV_AWS_162:Greenlight and Scalelite take a fixed password and cannot renew IAM auth tokens; reachable only from the task group in isolated subnets, own user per application, rds.force_ssl 1
  #checkov:skip=CKV2_AWS_8:Backups are RDS automated backups for backupRetentionDays (as in the CDK app); no AWS Backup plan, which would outlive a sandbox stage's teardown
  #checkov:skip=CKV2_AWS_27:Only the postgresql error log is exported, no query log: SQL of Greenlight and Scalelite carries names and e-mail addresses of users
  cluster_identifier              = local.cluster_identifier
  engine                          = "aurora-postgresql"
  engine_version                  = local.aurora_version
  allow_major_version_upgrade     = false
  db_cluster_parameter_group_name = aws_rds_cluster_parameter_group.this.name
  db_subnet_group_name            = aws_db_subnet_group.this.name
  vpc_security_group_ids          = [var.network.security_group_ids.database]
  port                            = var.network.ports.postgres

  serverlessv2_scaling_configuration {
    min_capacity = var.config.aurora.minCapacity
    max_capacity = var.config.aurora.maxCapacity
  }

  master_username               = "bbbadmin"
  manage_master_user_password   = true
  master_user_secret_kms_key_id = aws_kms_key.this.arn
  # The RDS Data API: the db-users helper runs SQL from outside the VPC, without a NAT gateway or an endpoint.
  enable_http_endpoint                = true
  iam_database_authentication_enabled = false
  storage_encrypted                   = true
  kms_key_id                          = aws_kms_key.this.arn
  # Aurora standard storage, as in the CDK app (the provider keeps "aurora" equal to the "" the API returns).
  storage_type = "aurora"

  backup_retention_period      = var.config.backupRetentionDays
  preferred_backup_window      = "01:00-02:00"
  preferred_maintenance_window = "sun:03:00-sun:04:00"
  copy_tags_to_snapshot        = true
  # The postgresql log (errors), no query log (logs without unnecessary personal data).
  enabled_cloudwatch_logs_exports = ["postgresql"]

  # retainData: protected and with a final snapshot when kept; deleted without one in a sandbox stage.
  deletion_protection       = local.retain
  skip_final_snapshot       = !local.retain
  final_snapshot_identifier = local.retain ? "${local.cluster_identifier}-final" : null

  depends_on = [aws_cloudwatch_log_group.this]
}

resource "aws_rds_cluster_instance" "writer" {
  #checkov:skip=CKV_AWS_118:Enhanced Monitoring adds OS metrics only; it needs an extra IAM role and a log group RDS creates itself, which a teardown would leave behind. Standard RDS metrics and Performance Insights stay on.
  identifier                            = "${local.cluster_identifier}-writer"
  cluster_identifier                    = aws_rds_cluster.this.id
  engine                                = aws_rds_cluster.this.engine
  instance_class                        = "db.serverless"
  publicly_accessible                   = false
  auto_minor_version_upgrade            = true
  performance_insights_enabled          = true
  performance_insights_kms_key_id       = aws_kms_key.this.arn
  performance_insights_retention_period = 7
  promotion_tier                        = 0
}

# The reader scales with the writer (promotion tier 1) and follows it.
resource "aws_rds_cluster_instance" "reader" {
  #checkov:skip=CKV_AWS_118:Enhanced Monitoring adds OS metrics only; it needs an extra IAM role and a log group RDS creates itself, which a teardown would leave behind. Standard RDS metrics and Performance Insights stay on.
  identifier                            = "${local.cluster_identifier}-reader"
  cluster_identifier                    = aws_rds_cluster.this.id
  engine                                = aws_rds_cluster.this.engine
  instance_class                        = "db.serverless"
  publicly_accessible                   = false
  auto_minor_version_upgrade            = true
  performance_insights_enabled          = true
  performance_insights_kms_key_id       = aws_kms_key.this.arn
  performance_insights_retention_period = 7
  promotion_tier                        = 1

  depends_on = [aws_rds_cluster_instance.writer]
}
