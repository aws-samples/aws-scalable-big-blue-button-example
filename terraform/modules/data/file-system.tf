# EFS: recording spool, recordings and Greenlight's files, encrypted with the key. Mounts only with TLS, through an
# access point that enforces its POSIX user, by IAM principals of this account through the mount targets.

locals {
  # RECORDING_OWNER of data-stack.ts: the identity every access point enforces.
  recording_owner = 1000

  # published sits inside recordings (Scalelite moves recordings within one mount); unpublished only while
  # recording_services (a generation records, or bbb.recordingsDeleted is not true), for the recording
  # files function alone.
  access_points = merge(
    {
      spool      = "/spool"
      recordings = "/recordings"
      published  = "/recordings/published"
      greenlight = "/greenlight"
    },
    var.recording_services ? { unpublished = "/recordings/unpublished" } : {},
    # recording.offHost (recordingOffHost() of cdk/lib/config.ts, landing S1-06b): the slot hosts' base tasks hand
    # archived recordings off here (assets/bbb-host/recording-handoff.rb).
    try(var.config.recording.offHost, false) ? { handoff = "/handoff" } : {},
  )

  nfs_client = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientRootAccess", "elasticfilesystem:ClientWrite"]
}

resource "aws_efs_file_system" "this" {
  encrypted        = true
  kms_key_id       = aws_kms_key.this.arn
  performance_mode = "generalPurpose"
  throughput_mode  = "elastic"

  lifecycle_policy {
    transition_to_ia = "AFTER_30_DAYS"
  }
}

# Set in both states, so that the configuration says what it means (AWS Backup only for a kept stage).
resource "aws_efs_backup_policy" "this" {
  file_system_id = aws_efs_file_system.this.id

  backup_policy {
    status = local.retain ? "ENABLED" : "DISABLED"
  }
}

# Only IAM principals of this account whose role grants it may mount, never anonymous NFS clients: the policy names the
# account and no wildcard principal. Each statement names the file system as its Resource, as EFS stores it.
resource "aws_efs_file_system_policy" "this" {
  file_system_id = aws_efs_file_system.this.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "MountThroughTheMountTargets"
        Effect    = "Allow"
        Principal = { AWS = local.root }
        Resource  = aws_efs_file_system.this.arn
        Action    = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
        Condition = { Bool = { "elasticfilesystem:AccessedViaMountTarget" = "true" } }
      },
      {
        Sid       = "MountOnlyThroughAnAccessPoint"
        Effect    = "Deny"
        Principal = { AWS = local.root }
        Resource  = aws_efs_file_system.this.arn
        Action    = local.nfs_client
        Condition = { Null = { "elasticfilesystem:AccessPointArn" = "true" } }
      },
      {
        Sid       = "MountOnlyWithTls"
        Effect    = "Deny"
        Principal = { AWS = local.root }
        Resource  = aws_efs_file_system.this.arn
        Action    = local.nfs_client
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
    ]
  })
}

resource "aws_efs_mount_target" "this" {
  count           = length(var.network.isolated_subnet_ids)
  file_system_id  = aws_efs_file_system.this.id
  subnet_id       = var.network.isolated_subnet_ids[count.index]
  security_groups = [var.network.security_group_ids.fileSystem]
}

resource "aws_efs_access_point" "this" {
  for_each       = local.access_points
  file_system_id = aws_efs_file_system.this.id

  posix_user {
    uid = local.recording_owner
    gid = local.recording_owner
  }

  root_directory {
    path = each.value

    creation_info {
      owner_uid   = local.recording_owner
      owner_gid   = local.recording_owner
      permissions = "750"
    }
  }
}
