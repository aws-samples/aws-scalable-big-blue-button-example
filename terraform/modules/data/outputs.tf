# What the CDK Data stack hands to later stacks (DataStack's readonly fields). ARNs, ids, names and endpoints only,
# never a secret value.

output "key_arn" {
  description = "The stage's KMS key: EFS, Aurora, Valkey, secrets and logs."
  value       = aws_kms_key.this.arn
}

output "database" {
  description = "Aurora PostgreSQL: cluster ARN and identifier, writer and reader endpoint, port, and the admin secret RDS manages (only the db-users helper reads it, owner decision F3)."
  value = {
    cluster_arn      = aws_rds_cluster.this.arn
    cluster_id       = aws_rds_cluster.this.id
    endpoint         = aws_rds_cluster.this.endpoint
    reader_endpoint  = aws_rds_cluster.this.reader_endpoint
    port             = aws_rds_cluster.this.port
    admin_secret_arn = aws_rds_cluster.this.master_user_secret[0].secret_arn
    # The dimension DBClusterIdentifier of the Scaler layer's alarms and dashboard.
    cluster_identifier = aws_rds_cluster.this.cluster_identifier
  }
}

output "app_databases" {
  description = "Per application its database user secret (JSON username, password), user, database and whether the role may create databases (APP_DATABASES)."
  value = { for app, names in local.app_databases : app => merge(names, {
    secret_arn = aws_secretsmanager_secret.database_user[app].arn
  }) }
}

output "cache" {
  description = "Valkey: primary endpoint address and port (TLS and AUTH required)."
  value = {
    primary_endpoint_address = aws_elasticache_replication_group.this.primary_endpoint_address
    port                     = aws_elasticache_replication_group.this.port
    # The replication group id; its nodes are <id>-001 (and <id>-002 cross-az), the dimension CacheClusterId.
    id = aws_elasticache_replication_group.this.id
  }
}

output "file_system" {
  description = "EFS: id, ARN and the access points by name (spool, recordings, published, greenlight; unpublished while recording_services; handoff with recording.offHost), each with id and ARN."
  value = {
    id            = aws_efs_file_system.this.id
    arn           = aws_efs_file_system.this.arn
    access_points = { for name, point in aws_efs_access_point.this : name => { id = point.id, arn = point.arn } }
  }
}

output "secret_arns" {
  description = "The generated secrets by their CDK names (GENERATED_SECRETS)."
  value       = { for name, secret in aws_secretsmanager_secret.generated : name => secret.arn }
}

output "redis_url_secret_arns" {
  description = "REDIS_URL per Valkey client (scalelite, greenlight)."
  value       = { for client, secret in aws_secretsmanager_secret.redis_url : client => secret.arn }
}

output "livekit_keys_secret_arn" {
  description = "LIVEKIT_KEYS of LiveKit on the BigBlueButton hosts."
  value       = aws_secretsmanager_secret.livekit_keys.arn
}

output "eks_cluster_role_arn" {
  description = "Only with platform eks, else null: the role of the EKS cluster (DataStack.eksClusterRole), named in the key policy."
  value       = one(aws_iam_role.eks_cluster[*].arn)
}
