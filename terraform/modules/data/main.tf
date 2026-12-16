# The Data layer, the counterpart of the CDK stack Bbb-<stage>-Data (cdk/lib/data-stack.ts): one KMS key
# with rotation for everything below, the VPC flow log, the generated and derived secrets, Aurora PostgreSQL
# Serverless v2 (database.tf), Valkey (cache.tf) and EFS with its access points (file-system.tf).
#
# No secret value is in the state or the plan: every value is an ephemeral random_password (hashicorp/random, made
# afresh in each run and never stored) written through a write-only argument (secret_string_wo, auth_token_wo), and
# Aurora's admin password is managed by RDS. A value derived from a secret (REDIS_URL, LIVEKIT_KEYS) and the Valkey
# AUTH token read the stored secret back through the ephemeral aws_secretsmanager_secret_version, so that a replaced
# replication group or a new endpoint takes the value already stored, never a new random one.
#
# retainData: CDK sets RETAIN or DESTROY on every resource with state. Terraform's lifecycle takes no variables, so
# the switches here are the resources' own (deletion protection and final snapshot of Aurora, final snapshot of
# Valkey, recovery window of the secrets, skip_destroy of the log groups); the gaps are listed in tools/parity-check.mjs.

locals {
  stage   = var.config.stage
  region  = var.config.region
  account = var.config.account
  retain  = var.config.retainData
  # PROJECT_TAG of cdk/lib/config.ts, the head of every description.
  project = "scalable-bigbluebutton"
  root    = "arn:aws:iam::${local.account}:root"

  # GENERATED_SECRETS of data-stack.ts: generated at deploy, letters and digits only.
  generated = {
    valkeyAuth              = { length = 64, description = "Valkey AUTH token" }
    bbbSharedSecret         = { length = 64, description = "BigBlueButton API shared secret" }
    livekitApiSecret        = { length = 64, description = "LiveKit API secret" }
    turnSharedSecret        = { length = 64, description = "TURN shared secret (coturn static-auth-secret)" }
    scaleliteApiSecret      = { length = 64, description = "Scalelite API secret (LOADBALANCER_SECRET)" }
    scaleliteSecretKeyBase  = { length = 128, description = "Scalelite Rails SECRET_KEY_BASE" }
    greenlightSecretKeyBase = { length = 128, description = "Greenlight Rails SECRET_KEY_BASE" }
    bbbPostgresPassword     = { length = 64, description = "PostgreSQL on the BigBlueButton hosts (POSTGRES_PASSWORD)" }
    hasuraAdminSecret       = { length = 64, description = "Hasura admin secret of bbb-graphql-server on the BigBlueButton hosts" }
  }

  # VALKEY_DATABASES: Scalelite and Greenlight each keep their keys in their own logical database.
  valkey_databases = { scalelite = 0, greenlight = 1 }

  # APP_DATABASES: per application its own login role, secret and database. CREATEDB only for
  # Scalelite, whose bin/start needs it (data-stack.ts gives the reason).
  app_databases = {
    greenlight = { user = "greenlight", database = "greenlight", createDb = false }
    scalelite  = { user = "scalelite", database = "scalelite", createDb = true }
  }

  # A secret deleted with the stage (retainData false) goes at once, as CloudFormation deletes it; a retained stage
  # keeps a deleted secret recoverable for 30 days (Terraform cannot leave it in place, see the header).
  recovery_window = local.retain ? 30 : 0

  # platformOf() of cdk/lib/config.ts: platform eks gets the EKS cluster role and its key statements (landing E02).
  eks = try(var.config.platform, "ecs") == "eks"
}

resource "aws_kms_key" "this" {
  description             = "${local.project} ${local.stage}: EFS, Aurora, Valkey, secrets and logs"
  enable_key_rotation     = true
  deletion_window_in_days = 7
  # The CDK key policy, statement for statement: the account administers the key; CloudWatch Logs encrypts only log
  # groups of this account; CloudWatch alarms publish to topics of this account that the key encrypts; Secrets Manager
  # uses it for principals of the account (the grant CDK adds for secrets with this key).
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Effect    = "Allow"
        Principal = { AWS = local.root }
        Action    = "kms:*"
        Resource  = "*"
      },
      {
        Effect    = "Allow"
        Principal = { Service = "logs.${local.region}.amazonaws.com" }
        Action    = ["kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:GenerateDataKey", "kms:GenerateDataKeyWithoutPlaintext", "kms:ReEncryptFrom", "kms:ReEncryptTo"]
        Resource  = "*"
        Condition = { ArnLike = { "kms:EncryptionContext:aws:logs:arn" = "arn:aws:logs:${local.region}:${local.account}:log-group:*" } }
      },
      {
        Effect    = "Allow"
        Principal = { Service = "cloudwatch.amazonaws.com" }
        Action    = ["kms:Decrypt", "kms:GenerateDataKey*"]
        Resource  = "*"
        Condition = { ArnLike = { "kms:EncryptionContext:aws:sns:topicArn" = "arn:aws:sns:${local.region}:${local.account}:*" } }
      },
      ], local.eks ? [] : [
      # Container Insights: Amazon ECS writes with its service-linked role, whose policy
      # cannot be extended. KMS refuses a policy naming a role that does not exist: the role must exist before the first
      # apply (cdk/README.md, Deploy and tear down). Only with platform ecs (landing E04): eks has no ECS cluster.
      {
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${local.account}:role/aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS" }
        Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource  = "*"
        Condition = { StringEquals = { "kms:ViaService" = "logs.${local.region}.amazonaws.com" } }
      },
      ], [
      {
        Effect    = "Allow"
        Principal = { AWS = local.root }
        Action    = ["kms:CreateGrant", "kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:GenerateDataKey*", "kms:ReEncrypt*"]
        Resource  = "*"
        Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.${local.region}.amazonaws.com" } }
      },
      ], flatten([for r in aws_iam_role.eks_cluster : [
        # Platform eks: the two statements of the EKS User Guide for Auto Mode ("Enable EBS Volume Encryption with Customer
        # Managed KMS Keys for EKS Auto Mode"): the cluster role uses the key (root volumes, envelope encryption of the
        # Kubernetes API data) and creates grants only for AWS resources.
        {
          Effect    = "Allow"
          Principal = { AWS = r.arn }
          Action    = ["kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:GenerateDataKey*", "kms:ReEncrypt*"]
          Resource  = "*"
        },
        {
          Effect    = "Allow"
          Principal = { AWS = r.arn }
          Action    = ["kms:CreateGrant", "kms:ListGrants", "kms:RevokeGrant"]
          Resource  = "*"
          Condition = { Bool = { "kms:GrantIsForAWSResource" = "true" } }
        },
    ]]))
  })
}

# Platform eks (landing E02): the role the EKS cluster runs with, here because the key policy above names it and KMS
# refuses a policy naming a role that does not exist (eksClusterRole() of data-stack.ts). The managed policies are
# EKS_CLUSTER_POLICIES there: the cluster and the compute, block storage, load balancing and networking parts of Auto Mode.
resource "aws_iam_role" "eks_cluster" {
  count       = local.eks ? 1 : 0
  name_prefix = "bbb-${local.stage}-eks-cluster-"
  description = "${local.project} ${local.stage}: EKS cluster with Auto Mode"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "eks.amazonaws.com" }, Action = ["sts:AssumeRole", "sts:TagSession"] }]
  })
}

resource "aws_iam_role_policy_attachment" "eks_cluster" {
  for_each   = toset(local.eks ? ["AmazonEKSClusterPolicy", "AmazonEKSComputePolicy", "AmazonEKSBlockStoragePolicy", "AmazonEKSLoadBalancingPolicy", "AmazonEKSNetworkingPolicy"] : [])
  role       = aws_iam_role.eks_cluster[0].name
  policy_arn = "arn:aws:iam::aws:policy/${each.key}"
}

resource "aws_kms_alias" "this" {
  name          = "alias/bbb-${local.stage}"
  target_key_id = aws_kms_key.this.arn
}

# Every log group of the layer: encrypted with the key, kept logRetentionDays. The Aurora one exists before the
# cluster, else RDS would create it without a retention.
resource "aws_cloudwatch_log_group" "this" {
  for_each = {
    flowLog  = "/bbb/${local.stage}/vpc-flow-log"
    database = "/aws/rds/cluster/bbb-${local.stage}/postgresql"
  }
  name              = each.value
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = aws_kms_key.this.arn
  skip_destroy      = local.retain
}

# The VPC flow log, here rather than in Network because its log group needs the key (as in the CDK app).
resource "aws_iam_role" "flow_log" {
  name_prefix = "bbb-${local.stage}-flow-log-"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "vpc-flow-logs.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "flow_log" {
  name = "flow-log"
  role = aws_iam_role.flow_log.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      # The streams of the group (<arn>:*), as CDK's grantWrite (Fn::GetAtt Arn of a log group). The provider's arn
      # has no :*, and on the group ARN alone CreateLogStream and PutLogEvents are refused: the flow log stood on
      # "Access error" (stage pe2, PE2c-F6).
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:DescribeLogStreams", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.this["flowLog"].arn}:*"
      }, {
      # CloudWatch Logs asks KMS with the writer's identity too.
      Effect    = "Allow"
      Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
      Resource  = aws_kms_key.this.arn
      Condition = { StringEquals = { "kms:ViaService" = "logs.${local.region}.amazonaws.com" } }
    }]
  })
}

resource "aws_flow_log" "this" {
  vpc_id                   = var.network.vpc_id
  traffic_type             = "ALL"
  max_aggregation_interval = 600
  log_destination_type     = "cloud-watch-logs"
  log_destination          = aws_cloudwatch_log_group.this["flowLog"].arn
  iam_role_arn             = aws_iam_role.flow_log.arn
}

# ---- Secrets, encrypted with the key. The values never reach a template, the plan, the state or a log.

ephemeral "random_password" "generated" {
  for_each = local.generated
  length   = each.value.length
  # Letters and digits only (CDK excludePunctuation, requireEachIncludedType): valid as Valkey AUTH token, in URLs and
  # in every config file.
  special     = false
  min_upper   = 1
  min_lower   = 1
  min_numeric = 1
}

resource "aws_secretsmanager_secret" "generated" {
  #checkov:skip=CKV2_AWS_57:Generated at deploy and shared between services that read it only at start; none can take a rotated value without a coordinated restart, which a later landing would have to add (as in the CDK app, cdk-nag SMG4). Encrypted with the stage key.
  for_each                = local.generated
  name_prefix             = "bbb-${local.stage}-${each.key}-"
  description             = "${local.project} ${local.stage}: ${each.value.description}"
  kms_key_id              = aws_kms_key.this.arn
  recovery_window_in_days = local.recovery_window
}

# Written once, when the secret is created (version 1); a later run never writes again, so a run's fresh random value
# replaces nothing.
resource "aws_secretsmanager_secret_version" "generated" {
  for_each                 = local.generated
  secret_id                = aws_secretsmanager_secret.generated[each.key].id
  secret_string_wo         = ephemeral.random_password.generated[each.key].result
  secret_string_wo_version = 1
}

# The stored AUTH token and LiveKit API secret, read back for the values derived from them (only during apply on a
# new stage: the secret does not exist at plan time, so nothing is read then).
#
# On a new stage the version is written in the same apply, and GetSecretValue may not find it yet (eventual
# consistency): PT3's first apply failed with "couldn't find resource" when the read opened 0 s after the write. The
# provider retries neither the read nor, for a write-only version, waits for GetSecretValue (it checks
# ListSecretVersionIds). So each read waits for a resource that takes minutes and starts with the secrets, once the
# stage key exists: the EFS mount targets (83 s in PT3) before the AUTH token, which Valkey needs at its creation;
# Valkey itself (11.2 min) before the LiveKit API secret. In PT3 neither wait would have lengthened the apply: Aurora's
# cluster and two instances took 15.6 min, and the next modules wait for the whole Data module.
# shortcut: a wait, not a retry; if a first apply still stops here, run the apply again (terraform/README.md,
# Troubleshooting).
ephemeral "aws_secretsmanager_secret_version" "valkey_auth" {
  secret_id  = aws_secretsmanager_secret_version.generated["valkeyAuth"].secret_id
  depends_on = [aws_efs_mount_target.this]
}

ephemeral "aws_secretsmanager_secret_version" "livekit_api_secret" {
  secret_id  = aws_secretsmanager_secret_version.generated["livekitApiSecret"].secret_id
  depends_on = [aws_elasticache_replication_group.this]
}

# REDIS_URL per client: rediss://:<AUTH token>@<primary endpoint>:6379/<database>. Greenlight and Scalelite read the URL
# whole. Written again when the endpoint changes (the version follows it), with the token already stored.
resource "aws_secretsmanager_secret" "redis_url" {
  #checkov:skip=CKV2_AWS_57:Derived from the Valkey AUTH token at deploy; rotating it means rotating the token with a coordinated restart, which a later landing would have to add (as in the CDK app). Encrypted with the stage key.
  for_each                = local.valkey_databases
  name_prefix             = "bbb-${local.stage}-redis-url-${each.key}-"
  description             = "${local.project} ${local.stage}: REDIS_URL of ${each.key} (Valkey with TLS and AUTH)"
  kms_key_id              = aws_kms_key.this.arn
  recovery_window_in_days = local.recovery_window
}

resource "aws_secretsmanager_secret_version" "redis_url" {
  for_each                 = local.valkey_databases
  secret_id                = aws_secretsmanager_secret.redis_url[each.key].id
  secret_string_wo         = "rediss://:${ephemeral.aws_secretsmanager_secret_version.valkey_auth.secret_string}@${aws_elasticache_replication_group.this.primary_endpoint_address}:${var.network.ports.valkey}/${each.value}"
  secret_string_wo_version = parseint(substr(sha256(aws_elasticache_replication_group.this.primary_endpoint_address), 0, 8), 16)
}

# LIVEKIT_KEYS of LiveKit on the BigBlueButton hosts: "bbb: <LiveKit API secret>".
resource "aws_secretsmanager_secret" "livekit_keys" {
  #checkov:skip=CKV2_AWS_57:Derived from the LiveKit API secret at deploy; rotating it means rotating that secret with a coordinated restart, which a later landing would have to add (as in the CDK app). Encrypted with the stage key.
  name_prefix             = "bbb-${local.stage}-livekit-keys-"
  description             = "${local.project} ${local.stage}: LIVEKIT_KEYS of LiveKit on the BigBlueButton hosts"
  kms_key_id              = aws_kms_key.this.arn
  recovery_window_in_days = local.recovery_window
}

resource "aws_secretsmanager_secret_version" "livekit_keys" {
  secret_id                = aws_secretsmanager_secret.livekit_keys.id
  secret_string_wo         = "bbb: ${ephemeral.aws_secretsmanager_secret_version.livekit_api_secret.secret_string}"
  secret_string_wo_version = 1
}

# The database users: {"username": <user>, "password": <64 letters and digits>}. The db-users
# helper (Frontend layer) applies them; a rotation it stores is never overwritten here (version 1).
ephemeral "random_password" "database_user" {
  for_each    = local.app_databases
  length      = 64
  special     = false
  min_upper   = 1
  min_lower   = 1
  min_numeric = 1
}

resource "aws_secretsmanager_secret" "database_user" {
  #checkov:skip=CKV2_AWS_57:Rotated on purpose, never on a timer: a new aurora.passwordRotation makes the db-users helper store and apply a new password and the services restart with it (cdk/README.md). Encrypted with the stage key.
  for_each                = local.app_databases
  name_prefix             = "bbb-${local.stage}-database-user-${each.key}-"
  description             = "${local.project} ${local.stage}: Aurora PostgreSQL user ${each.value.user} (username, password), applied by the db-users helper"
  kms_key_id              = aws_kms_key.this.arn
  recovery_window_in_days = local.recovery_window
}

resource "aws_secretsmanager_secret_version" "database_user" {
  for_each                 = local.app_databases
  secret_id                = aws_secretsmanager_secret.database_user[each.key].id
  secret_string_wo         = jsonencode({ username = each.value.user, password = ephemeral.random_password.database_user[each.key].result })
  secret_string_wo_version = 1
}
