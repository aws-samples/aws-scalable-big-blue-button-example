# terraform test, offline (owner-order: 2026-11-12 (Terraform network and data; CDK leads,
# Terraform follows)): modules/data with the mock AWS provider, applied against the mock (no AWS call), on the outputs
# of modules/network. The assertions are those of cdk/test/network-data.test.ts for the Data stack
# and the database users' secrets; in addition, no secret value is in the state.

mock_provider "aws" {
  source = "./tests/mocks"
}

override_resource {
  target = aws_cloudwatch_log_group.this["database"]
  values = {
    arn = "arn:aws:logs:eu-central-1:123456789012:log-group:mock-database"
  }
}

run "example_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "example"
    config_dir = "../config"
  }
}

run "example_network" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.example_config.config
    recording_services = run.example_config.recording_services
  }
}

run "example" {
  module {
    source = "./modules/data"
  }

  variables {
    config             = run.example_config.config
    recording_services = run.example_config.recording_services
    network = {
      vpc_id              = run.example_network.vpc_id
      availability_zones  = run.example_network.availability_zones
      isolated_subnet_ids = run.example_network.isolated_subnet_ids
      security_group_ids  = run.example_network.security_group_ids
      ports               = run.example_network.ports
    }
  }

  assert {
    condition     = aws_kms_key.this.enable_key_rotation && aws_kms_key.this.deletion_window_in_days == 7 && aws_kms_alias.this.name == "alias/bbb-example"
    error_message = "One KMS key with rotation, 7 days to deletion, alias/bbb-<stage>."
  }

  assert {
    condition = alltrue([for s in jsondecode(aws_kms_key.this.policy).Statement : s.Action == "kms:*" || try(s.Condition.ArnLike, s.Condition.StringEquals) != null]) && length([
      for s in jsondecode(aws_kms_key.this.policy).Statement : s if s.Principal == { AWS = "arn:aws:iam::123456789012:root" } && s.Action == "kms:*"
    ]) == 1
    error_message = "The key policy: the account administers the key; every service statement is bound to this account by a condition."
  }

  # CloudWatch Logs asks KMS with the writer's identity, too.
  assert {
    condition = length([
      for s in jsondecode(aws_kms_key.this.policy).Statement : s if s.Principal == { AWS = "arn:aws:iam::123456789012:role/aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS" }
      && s.Action == ["kms:Decrypt", "kms:GenerateDataKey"] && s.Condition == { StringEquals = { "kms:ViaService" = "logs.eu-central-1.amazonaws.com" } }
      ]) == 1 && length([
      for s in jsondecode(aws_iam_role_policy.flow_log.policy).Statement : s if s.Action == ["kms:Decrypt", "kms:GenerateDataKey"]
      && s.Resource == aws_kms_key.this.arn && s.Condition == { StringEquals = { "kms:ViaService" = "logs.eu-central-1.amazonaws.com" } }
    ]) == 1
    error_message = "The stage key for the writers of its log groups, only through CloudWatch Logs: the ECS service-linked role (key policy) and the flow log's role."
  }

  assert {
    condition = (
      aws_rds_cluster.this.engine == "aurora-postgresql" && aws_rds_cluster.this.engine_version == "17.7" &&
      aws_rds_cluster.this.storage_encrypted && aws_rds_cluster.this.kms_key_id == aws_kms_key.this.arn &&
      aws_rds_cluster.this.manage_master_user_password && aws_rds_cluster.this.master_user_secret_kms_key_id == aws_kms_key.this.arn &&
      aws_rds_cluster.this.master_password == null && aws_rds_cluster.this.master_password_wo == null &&
      aws_rds_cluster.this.serverlessv2_scaling_configuration[0].min_capacity == 0.5 && aws_rds_cluster.this.serverlessv2_scaling_configuration[0].max_capacity == 2 &&
      aws_rds_cluster.this.backup_retention_period == 7
    )
    error_message = "Aurora PostgreSQL 17.7 Serverless v2: encrypted with the key, admin password managed by RDS (its secret under the key, no password in the state)."
  }

  assert {
    condition = (
      aws_rds_cluster.this.db_cluster_parameter_group_name == aws_rds_cluster_parameter_group.this.name &&
      [for p in aws_rds_cluster_parameter_group.this.parameter : "${p.name}=${p.value}/${p.apply_method}"] == ["rds.force_ssl=1/pending-reboot"]
    )
    error_message = "TLS is forced: the cluster's parameter group sets rds.force_ssl to 1, with the apply method RDS reports (pending-reboot, PT1)."
  }

  assert {
    condition     = aws_rds_cluster.this.enable_http_endpoint && !aws_rds_cluster.this.iam_database_authentication_enabled
    error_message = "Owner decision F3: the RDS Data API is on (the db-users helper); IAM authentication stays off as in the CDK app."
  }

  assert {
    condition = alltrue([for i in [aws_rds_cluster_instance.writer, aws_rds_cluster_instance.reader] :
    i.instance_class == "db.serverless" && !i.publicly_accessible && i.performance_insights_enabled && i.performance_insights_kms_key_id == aws_kms_key.this.arn && i.cluster_identifier == aws_rds_cluster.this.id])
    error_message = "A writer and a reader, db.serverless, not publicly accessible, Performance Insights encrypted with the key."
  }

  assert {
    condition     = !aws_rds_cluster.this.deletion_protection && aws_rds_cluster.this.skip_final_snapshot && aws_efs_backup_policy.this.backup_policy[0].status == "DISABLED"
    error_message = "retainData false: no deletion protection, no final snapshot, no EFS backup."
  }

  assert {
    condition = (
      aws_elasticache_replication_group.this.engine == "valkey" && aws_elasticache_replication_group.this.engine_version == "8.1" &&
      aws_elasticache_replication_group.this.transit_encryption_enabled && aws_elasticache_replication_group.this.transit_encryption_mode == "required" &&
      aws_elasticache_replication_group.this.at_rest_encryption_enabled && aws_elasticache_replication_group.this.kms_key_id == aws_kms_key.this.arn &&
      aws_elasticache_replication_group.this.num_cache_clusters == 2 && aws_elasticache_replication_group.this.multi_az_enabled && aws_elasticache_replication_group.this.automatic_failover_enabled
    )
    error_message = "Valkey 8.1: TLS required, encrypted at rest with the key, two nodes in two zones with failover."
  }

  assert {
    condition     = aws_elasticache_replication_group.this.auth_token == null && aws_elasticache_replication_group.this.auth_token_wo == null && aws_elasticache_replication_group.this.auth_token_wo_version == 1
    error_message = "The Valkey AUTH token is set only through the write-only argument: it is not in the state."
  }

  assert {
    condition     = aws_efs_file_system.this.encrypted && aws_efs_file_system.this.kms_key_id == aws_kms_key.this.arn
    error_message = "EFS is encrypted with the key."
  }

  assert {
    condition = (
      length([for s in jsondecode(aws_efs_file_system_policy.this.policy).Statement : s if s.Effect == "Deny" && s.Condition == { Bool = { "aws:SecureTransport" = "false" } }]) == 1 &&
      length([for s in jsondecode(aws_efs_file_system_policy.this.policy).Statement : s if s.Effect == "Deny" && contains(s.Action, "elasticfilesystem:ClientMount") && s.Condition == { Null = { "elasticfilesystem:AccessPointArn" = "true" } }]) == 1 &&
      alltrue([for s in jsondecode(aws_efs_file_system_policy.this.policy).Statement : s.Principal == { AWS = "arn:aws:iam::123456789012:root" }]) &&
      alltrue([for s in jsondecode(aws_efs_file_system_policy.this.policy).Statement : !contains(s.Action, "elasticfilesystem:ClientRootAccess") if s.Effect == "Allow"]) &&
      alltrue([for s in jsondecode(aws_efs_file_system_policy.this.policy).Statement : s.Resource == aws_efs_file_system.this.arn])
    )
    error_message = "EFS mounts only with TLS and through an access point, only by principals of this account, never with root access; each statement names the file system, as EFS stores it (PT1)."
  }

  assert {
    condition = (
      sort([for p in aws_efs_access_point.this : p.root_directory[0].path]) == tolist(["/greenlight", "/recordings", "/recordings/published", "/recordings/unpublished", "/spool"]) &&
      alltrue([for p in aws_efs_access_point.this : p.posix_user[0].uid == 1000 && p.posix_user[0].gid == 1000 && p.root_directory[0].creation_info[0].permissions == "750"])
    )
    error_message = "The access points enforce uid and gid 1000; /recordings/unpublished exists with bbb.recording (landing B12b)."
  }

  assert {
    condition     = length(aws_secretsmanager_secret.generated) + length(aws_secretsmanager_secret.redis_url) + 1 + length(aws_secretsmanager_secret.database_user) == 14 && alltrue([for s in concat(values(aws_secretsmanager_secret.generated), values(aws_secretsmanager_secret.redis_url), [aws_secretsmanager_secret.livekit_keys], values(aws_secretsmanager_secret.database_user)) : s.kms_key_id == aws_kms_key.this.arn])
    error_message = "Nine generated secrets, two REDIS_URL, LIVEKIT_KEYS and one database user per application, each encrypted with the key."
  }

  assert {
    condition = alltrue([for v in concat(values(aws_secretsmanager_secret_version.generated), values(aws_secretsmanager_secret_version.redis_url), [aws_secretsmanager_secret_version.livekit_keys], values(aws_secretsmanager_secret_version.database_user)) :
    v.secret_string == null && v.secret_binary == null && v.secret_string_wo == null && v.secret_string_wo_version != null])
    error_message = "No secret value is in the state: every value is written through secret_string_wo."
  }

  # FIX10: a version written in the same apply is not readable at once (PT3). Every read-back of such a version, in
  # any module, waits for a resource that takes minutes: the two of the Data module, and no other.
  assert {
    condition = length(aws_efs_mount_target.this) == 2 && length(regexall("ephemeral \"aws_secretsmanager_secret_version\" \"\\w+\" \\{\\n  secret_id\\s+= aws_secretsmanager_secret_version\\.", join("\n", [for f in fileset("modules", "**/*.tf") : file("modules/${f}")]))) == 2 && length(regexall(
      "ephemeral \"aws_secretsmanager_secret_version\" \"\\w+\" \\{\\n  secret_id\\s+= aws_secretsmanager_secret_version\\.[^\\n]+\\n  depends_on = \\[aws_(efs_mount_target|elasticache_replication_group)\\.this\\]\\n\\}",
    join("\n", [for f in fileset("modules", "**/*.tf") : file("modules/${f}")]))) == 2
    error_message = "Each of the two read-backs (Valkey AUTH token, LiveKit API secret) waits for the EFS mount targets or Valkey; no other read-back of a version written in this configuration."
  }

  assert {
    condition = alltrue([for g in aws_cloudwatch_log_group.this : g.kms_key_id == aws_kms_key.this.arn && g.retention_in_days > 0 && g.retention_in_days <= 7]) && sort([for g in aws_cloudwatch_log_group.this : g.name]) == tolist([
      "/aws/rds/cluster/bbb-example/postgresql", "/bbb/example/vpc-flow-log",
    ])
    error_message = "Every log group is encrypted with the key and keeps logs at most logRetentionDays (never forever)."
  }

  assert {
    condition     = aws_flow_log.this.vpc_id == run.example_network.vpc_id && aws_flow_log.this.traffic_type == "ALL" && aws_flow_log.this.log_destination == aws_cloudwatch_log_group.this["flowLog"].arn
    error_message = "The flow log records all traffic of the VPC into its log group."
  }

  # PE2c-F6: on the group ARN alone (the provider's arn, no :*) CreateLogStream and PutLogEvents are refused and the
  # flow log stands on "Access error". The stream form is what CDK's grantWrite writes (Fn::GetAtt Arn).
  assert {
    condition = [
      for s in jsondecode(aws_iam_role_policy.flow_log.policy).Statement : s.Resource if contains(s.Action, "logs:PutLogEvents")
    ] == ["${aws_cloudwatch_log_group.this["flowLog"].arn}:*"]
    error_message = "The flow log's role writes to the streams of its log group (<log group arn>:*), not to the group ARN."
  }

  assert {
    condition = (
      aws_db_subnet_group.this.subnet_ids == toset(run.example_network.isolated_subnet_ids) &&
      aws_elasticache_subnet_group.this.subnet_ids == toset(run.example_network.isolated_subnet_ids) &&
      sort(aws_efs_mount_target.this[*].subnet_id) == sort(run.example_network.isolated_subnet_ids) &&
      aws_rds_cluster.this.vpc_security_group_ids == toset([run.example_network.security_group_ids.database]) &&
      aws_elasticache_replication_group.this.security_group_ids == toset([run.example_network.security_group_ids.cache]) &&
      alltrue([for m in aws_efs_mount_target.this : m.security_groups == toset([run.example_network.security_group_ids.fileSystem])])
    )
    error_message = "Aurora, Valkey and EFS sit only in the isolated subnets, each behind its own security group."
  }

  assert {
    condition = output.app_databases == {
      greenlight = { user = "greenlight", database = "greenlight", createDb = false, secret_arn = aws_secretsmanager_secret.database_user["greenlight"].arn }
      scalelite  = { user = "scalelite", database = "scalelite", createDb = true, secret_arn = aws_secretsmanager_secret.database_user["scalelite"].arn }
    }
    error_message = "Owner decision F3: per application its own user, database and secret; CREATEDB only for Scalelite."
  }
}

# retainData true, single-az, no recording (bbb.recordingsDeleted absent, so the recording parts stay).
run "retained_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "retained"
    config_dir = "../config/valid"
  }
}

run "retained_network" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.retained_config.config
    recording_services = run.retained_config.recording_services
  }
}

run "retained" {
  module {
    source = "./modules/data"
  }

  variables {
    config             = run.retained_config.config
    recording_services = run.retained_config.recording_services
    network = {
      vpc_id              = run.retained_network.vpc_id
      availability_zones  = run.retained_network.availability_zones
      isolated_subnet_ids = run.retained_network.isolated_subnet_ids
      security_group_ids  = run.retained_network.security_group_ids
      ports               = run.retained_network.ports
    }
  }

  assert {
    condition     = aws_rds_cluster.this.deletion_protection && !aws_rds_cluster.this.skip_final_snapshot && aws_rds_cluster.this.final_snapshot_identifier == "bbb-retained-final"
    error_message = "retainData true: Aurora has deletion protection and leaves a final snapshot."
  }

  assert {
    condition     = aws_efs_backup_policy.this.backup_policy[0].status == "ENABLED" && alltrue([for g in aws_cloudwatch_log_group.this : g.skip_destroy && g.retention_in_days == 30])
    error_message = "retainData true: EFS is backed up, the log groups stay after a destroy (kept logRetentionDays)."
  }

  assert {
    condition     = alltrue([for s in values(aws_secretsmanager_secret.generated) : s.recovery_window_in_days == 30]) && aws_elasticache_replication_group.this.final_snapshot_identifier == "bbb-retained-final" && aws_rds_cluster.this.backup_retention_period == 14
    error_message = "retainData true: a deleted secret stays recoverable, Valkey leaves a final snapshot; backups keep backupRetentionDays."
  }

  assert {
    condition     = aws_elasticache_replication_group.this.num_cache_clusters == 1 && !aws_elasticache_replication_group.this.multi_az_enabled && !aws_elasticache_replication_group.this.automatic_failover_enabled && aws_elasticache_replication_group.this.preferred_cache_cluster_azs == tolist(["eu-central-1a"])
    error_message = "cacheAzMode single-az: one Valkey node in the first zone."
  }

  assert {
    condition     = try(aws_efs_access_point.this["unpublished"].root_directory[0].path, "none") == "/recordings/unpublished"
    error_message = "bbb.recording false without bbb.recordingsDeleted keeps the access point /recordings/unpublished (landing B11e)."
  }
}

# owner-order: 2026-11-15: bbb.recording false and bbb.recordingsDeleted true: no access point
# /recordings/unpublished.
run "recordings_deleted_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "recordings-deleted"
    config_dir = "../config/valid"
  }
}

run "recordings_deleted_network" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.recordings_deleted_config.config
    recording_services = run.recordings_deleted_config.recording_services
  }
}

run "recordings_deleted" {
  module {
    source = "./modules/data"
  }

  variables {
    config             = run.recordings_deleted_config.config
    recording_services = run.recordings_deleted_config.recording_services
    network = {
      vpc_id              = run.recordings_deleted_network.vpc_id
      availability_zones  = run.recordings_deleted_network.availability_zones
      isolated_subnet_ids = run.recordings_deleted_network.isolated_subnet_ids
      security_group_ids  = run.recordings_deleted_network.security_group_ids
      ports               = run.recordings_deleted_network.ports
    }
  }

  assert {
    condition     = !contains(keys(aws_efs_access_point.this), "unpublished")
    error_message = "With bbb.recording false and bbb.recordingsDeleted true there is no access point /recordings/unpublished."
  }
}

# owner-order: 2026-11-15: bbb.recording false, but the retiring g1 still records. The recording files
# group and the access point /recordings/unpublished stay, so that g1's recordings are still deleted.
run "retiring_records_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name             = "retiring-records"
    config_dir       = "../config/valid"
    generations_lock = "../config/valid/generations.lock.json"
  }
}

run "retiring_records_network" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.retiring_records_config.config
    recording_services = run.retiring_records_config.recording_services
  }

  assert {
    condition     = contains(keys(aws_security_group.this), "recordingFiles") && length([for r in aws_vpc_security_group_ingress_rule.link : r if strcontains(r.description, "Recording files")]) == 1
    error_message = "A retiring generation that records keeps the recording files group and its one rule, also with bbb.recording false."
  }
}

run "retiring_records" {
  module {
    source = "./modules/data"
  }

  variables {
    config             = run.retiring_records_config.config
    recording_services = run.retiring_records_config.recording_services
    network = {
      vpc_id              = run.retiring_records_network.vpc_id
      availability_zones  = run.retiring_records_network.availability_zones
      isolated_subnet_ids = run.retiring_records_network.isolated_subnet_ids
      security_group_ids  = run.retiring_records_network.security_group_ids
      ports               = run.retiring_records_network.ports
    }
  }

  assert {
    condition     = try(aws_efs_access_point.this["unpublished"].root_directory[0].path, "none") == "/recordings/unpublished"
    error_message = "A retiring generation that records keeps the access point /recordings/unpublished, also with bbb.recording false."
  }
}

# recording.offHost (landing S1-06b, as cdk/test/recording-handoff.test.ts). modules/config refuses the flag until
# landing S1-06c, so the example configuration is given with it set: one more access point /handoff, with the POSIX
# identity and the permissions of the others; without it (run example) there is none.
run "recording_off_host" {
  module {
    source = "./modules/data"
  }

  variables {
    config             = merge(run.example_config.config, { recording = { offHost = true } })
    recording_services = run.example_config.recording_services
    network = {
      vpc_id              = run.example_network.vpc_id
      availability_zones  = run.example_network.availability_zones
      isolated_subnet_ids = run.example_network.isolated_subnet_ids
      security_group_ids  = run.example_network.security_group_ids
      ports               = run.example_network.ports
    }
  }

  assert {
    condition = (
      sort([for p in aws_efs_access_point.this : p.root_directory[0].path]) == tolist(["/greenlight", "/handoff", "/recordings", "/recordings/published", "/recordings/unpublished", "/spool"]) &&
      aws_efs_access_point.this["handoff"].root_directory[0].path == "/handoff" &&
      aws_efs_access_point.this["handoff"].posix_user[0].uid == 1000 && aws_efs_access_point.this["handoff"].posix_user[0].gid == 1000 &&
      aws_efs_access_point.this["handoff"].root_directory[0].creation_info[0].permissions == "750" &&
      output.file_system.access_points["handoff"].id == aws_efs_access_point.this["handoff"].id
    )
    error_message = "With recording.offHost the file system has the access point /handoff, owned by 1000:1000, mode 750, in output file_system."
  }
}

# Landing E02 (owner-order: 2026-12-02): platform eks in its preview. The Network layer adds the control plane's group,
# the Data layer the EKS cluster role and the two statements of the stage key that name it (cdk/test/eks-cluster.test.ts).
run "eks_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name        = "eks"
    config_dir  = "../config/valid"
    eks_preview = true
  }
}

run "eks_network" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.eks_config.config
    recording_services = run.eks_config.recording_services
  }

  assert {
    condition = (
      sort([for k, r in aws_vpc_security_group_ingress_rule.link : k if strcontains(k, "eksControlPlane")]) == sort([
        "bbbHost tcp 10250 from eksControlPlane", "tasks tcp 10250 from eksControlPlane", "turnHost tcp 10250 from eksControlPlane",
        "tasks tcp 9443 from eksControlPlane",
        "eksControlPlane tcp 443 from bbbHost", "eksControlPlane tcp 443 from tasks", "eksControlPlane tcp 443 from turnHost",
        "eksControlPlane tcp 443 from eksApplier",
      ]) &&
      length([for k, r in aws_vpc_security_group_ingress_rule.cidr : k if startswith(k, "eksControlPlane ")]) == 0 &&
      # Landing E04: the applier's group, HTTPS to the control plane and to S3 (isolated subnets), nothing reaches it.
      sort([for k, r in aws_vpc_security_group_ingress_rule.link : k if strcontains(k, "eksApplier")]) == tolist(["eksControlPlane tcp 443 from eksApplier"]) &&
      sort([for k, r in aws_vpc_security_group_egress_rule.link : k if strcontains(k, "eksApplier")]) == tolist(["eksApplier tcp 443 to eksControlPlane"]) &&
      [for k, r in aws_vpc_security_group_egress_rule.world : "${r.ip_protocol} ${r.from_port}-${r.to_port} ${r.cidr_ipv4}" if startswith(k, "eksApplier ")] == ["tcp 443-443 0.0.0.0/0"]
    )
    error_message = "The control plane group admits HTTPS only from the node groups and the applier, reaches only the nodes' kubelets and the operator's webhooks (F3), and no address reaches it."
  }

  # Landing F3 (cdk/test/eks-webhooks.test.ts): every webhook server of the pinned add-ons, read from their charts. One
  # that tolerates no taint runs only on the untainted NodePool frontend, whose NodeClass takes the group tasks
  # (modules/cluster/k8s.tf frontendGroupTerms); the control plane reaches its target port there. A server with a
  # toleration fails here until this test also covers the groups of the tainted pools it can run on.
  assert {
    condition = alltrue(flatten([for a in values(jsondecode(file("../cdk/test/fixtures/addon-webhooks.json")).addons) : [
      for s in a.servers : length(s.tolerations) == 0 && contains(keys(aws_vpc_security_group_ingress_rule.link), "tasks tcp ${s.targetPort} from eksControlPlane")
    ]]))
    error_message = "The control plane group reaches the target port of every add-on webhook server on the groups its pods can run on."
  }
}

# Landing F13 (stage proof PE2d, finding F3; cdk/test/eks-cluster.test.ts): with TURN hosts on platform eks, a Secrets
# Manager interface endpoint in the public subnets with private DNS, reached over HTTPS only from the three node groups,
# its policy the two reads of the pod roles on this account's secrets by principals of this account.
run "eks_secrets_endpoint" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.eks_config.config
    recording_services = run.eks_config.recording_services
  }

  assert {
    condition = (
      length(aws_vpc_endpoint.secrets_manager) == 1 &&
      aws_vpc_endpoint.secrets_manager[0].service_name == "com.amazonaws.eu-central-1.secretsmanager" &&
      aws_vpc_endpoint.secrets_manager[0].vpc_endpoint_type == "Interface" && aws_vpc_endpoint.secrets_manager[0].private_dns_enabled &&
      aws_vpc_endpoint.secrets_manager[0].subnet_ids == toset(aws_subnet.public[*].id) &&
      aws_vpc_endpoint.secrets_manager[0].security_group_ids == toset([aws_security_group.this["secretsManagerEndpoint"].id]) &&
      jsondecode(aws_vpc_endpoint.secrets_manager[0].policy) == {
        Version = "2012-10-17"
        Statement = [{
          Effect    = "Allow"
          Principal = { AWS = "arn:aws:iam::${run.eks_config.config.account}:root" }
          Action    = ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"]
          Resource  = "arn:aws:secretsmanager:eu-central-1:${run.eks_config.config.account}:secret:*"
        }]
      }
    )
    error_message = "One Secrets Manager interface endpoint: private DNS, the public subnets, its own group, the two reads of this account's secrets by this account."
  }

  assert {
    condition = (
      sort([for k, r in aws_vpc_security_group_ingress_rule.link : k if startswith(k, "secretsManagerEndpoint ")]) == tolist([
        "secretsManagerEndpoint tcp 443 from bbbHost", "secretsManagerEndpoint tcp 443 from tasks", "secretsManagerEndpoint tcp 443 from turnHost",
      ]) &&
      length([for k, r in aws_vpc_security_group_ingress_rule.cidr : k if startswith(k, "secretsManagerEndpoint ")]) == 0 &&
      length([for k, r in aws_vpc_security_group_egress_rule.world : k if startswith(k, "secretsManagerEndpoint ")]) == 0 &&
      length([for k, r in aws_vpc_security_group_egress_rule.link : k if startswith(k, "secretsManagerEndpoint ")]) == 0
    )
    error_message = "The endpoint's group admits HTTPS only from the BigBlueButton, frontend and TURN node groups, no address, and has no way out."
  }
}

run "eks_no_turn_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name        = "eks-no-turn"
    config_dir  = "../config/valid"
    eks_preview = true
  }
}

run "eks_no_turn_network" {
  command = plan

  module {
    source = "./modules/network"
  }

  variables {
    config             = run.eks_no_turn_config.config
    recording_services = run.eks_no_turn_config.recording_services
  }

  assert {
    condition     = length(aws_vpc_endpoint.secrets_manager) == 0 && !contains(keys(aws_security_group.this), "secretsManagerEndpoint")
    error_message = "Without TURN hosts no Secrets Manager endpoint and no group for it: the provider pods of the other nodes keep SNAT."
  }
}

run "eks" {
  module {
    source = "./modules/data"
  }

  variables {
    config             = run.eks_config.config
    recording_services = run.eks_config.recording_services
    network = {
      vpc_id              = run.eks_network.vpc_id
      availability_zones  = run.eks_network.availability_zones
      isolated_subnet_ids = run.eks_network.isolated_subnet_ids
      security_group_ids  = run.eks_network.security_group_ids
      ports               = run.eks_network.ports
    }
  }

  assert {
    condition = [for s in jsondecode(aws_kms_key.this.policy).Statement : s if try(s.Principal.AWS, "") == aws_iam_role.eks_cluster[0].arn] == [
      { Effect = "Allow", Principal = { AWS = aws_iam_role.eks_cluster[0].arn }, Action = ["kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:GenerateDataKey*", "kms:ReEncrypt*"], Resource = "*" },
      { Effect = "Allow", Principal = { AWS = aws_iam_role.eks_cluster[0].arn }, Action = ["kms:CreateGrant", "kms:ListGrants", "kms:RevokeGrant"], Resource = "*", Condition = { Bool = { "kms:GrantIsForAWSResource" = "true" } } },
    ]
    error_message = "The stage key gives the EKS cluster role what Auto Mode needs and nothing wider."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role.eks_cluster[0].assume_role_policy).Statement == [{ Effect = "Allow", Principal = { Service = "eks.amazonaws.com" }, Action = ["sts:AssumeRole", "sts:TagSession"] }] &&
      toset([for a in aws_iam_role_policy_attachment.eks_cluster : a.policy_arn]) == toset([for p in ["AmazonEKSClusterPolicy", "AmazonEKSComputePolicy", "AmazonEKSBlockStoragePolicy", "AmazonEKSLoadBalancingPolicy", "AmazonEKSNetworkingPolicy"] : "arn:aws:iam::aws:policy/${p}"])
    )
    error_message = "The EKS cluster role: assumed by EKS, the five managed policies of Auto Mode."
  }

  # Landing E04, findings 6 and 7 of the E02 verifier: the whole key policy with platform eks, pinned, so that the
  # same change in both forms cannot pass; no statement for the ECS service-linked role (no ECS cluster with eks).
  assert {
    condition = jsondecode(aws_kms_key.this.policy).Statement == [
      { Effect = "Allow", Principal = { AWS = "arn:aws:iam::123456789012:root" }, Action = "kms:*", Resource = "*" },
      {
        Effect    = "Allow", Principal = { Service = "logs.eu-central-1.amazonaws.com" }, Resource = "*",
        Action    = ["kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:GenerateDataKey", "kms:GenerateDataKeyWithoutPlaintext", "kms:ReEncryptFrom", "kms:ReEncryptTo"]
        Condition = { ArnLike = { "kms:EncryptionContext:aws:logs:arn" = "arn:aws:logs:eu-central-1:123456789012:log-group:*" } }
      },
      {
        Effect    = "Allow", Principal = { Service = "cloudwatch.amazonaws.com" }, Action = ["kms:Decrypt", "kms:GenerateDataKey*"], Resource = "*",
        Condition = { ArnLike = { "kms:EncryptionContext:aws:sns:topicArn" = "arn:aws:sns:eu-central-1:123456789012:*" } }
      },
      {
        Effect    = "Allow", Principal = { AWS = "arn:aws:iam::123456789012:root" }, Resource = "*",
        Action    = ["kms:CreateGrant", "kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:GenerateDataKey*", "kms:ReEncrypt*"]
        Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.eu-central-1.amazonaws.com" } }
      },
      { Effect = "Allow", Principal = { AWS = aws_iam_role.eks_cluster[0].arn }, Action = ["kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:GenerateDataKey*", "kms:ReEncrypt*"], Resource = "*" },
      { Effect = "Allow", Principal = { AWS = aws_iam_role.eks_cluster[0].arn }, Action = ["kms:CreateGrant", "kms:ListGrants", "kms:RevokeGrant"], Resource = "*", Condition = { Bool = { "kms:GrantIsForAWSResource" = "true" } } },
    ]
    error_message = "The stage key's whole policy with platform eks: no ECS service-linked role, the two Auto Mode statements of the cluster role, nothing else."
  }
}
