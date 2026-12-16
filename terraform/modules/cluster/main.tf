# The Cluster layer, the counterpart of the CDK stack Bbb-<stage>-Cluster (cdk/lib/cluster-stack.ts):
# the one ECS cluster with Container Insights and the FARGATE and FARGATE_SPOT capacity providers, the Cloud Map
# namespace for task-to-task names (ECS Service Connect) and the pre-created Container Insights log group.
# As in CDK (slot model): no EC2 capacity provider, launch template or instance role here. The
# BigBlueButton and TURN hosts join the cluster through ECS_CLUSTER in their cloud-config (modules/media).

locals {
  stage        = var.config.stage
  cluster_name = "bbb-${local.stage}"
  # platformOf() of cdk/lib/config.ts: platform ecs builds the resources of this file, platform eks those of eks.tf.
  ecs = try(var.config.platform, "ecs") != "eks"
}

# Container Insights writes here; made up front so that it has a retention and the stage key.
# Landing FIX8: ECS still writes once after the cluster is gone (proof run PT2: 19 s after its deletion) and then
# creates the group again, outside the state, so that the next apply fails with "already exists". The namespace depends
# on the group and the cluster on the namespace (as in cluster-stack.ts), so a destroy deletes the cluster, then the
# namespace (43 and 44 s in PT1b and PT2), and only then this group, after that write.
resource "aws_cloudwatch_log_group" "insights" {
  count             = local.ecs ? 1 : 0
  name              = "/aws/ecs/containerinsights/${local.cluster_name}/performance"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.key_arn
  skip_destroy      = var.config.retainData
}

# A private DNS namespace: only resolvable inside the VPC.
resource "aws_service_discovery_private_dns_namespace" "this" {
  count       = local.ecs ? 1 : 0
  name        = "${local.cluster_name}.internal"
  vpc         = var.vpc_id
  description = "scalable-bigbluebutton ${local.stage}: task-to-task names (ECS Service Connect)"

  depends_on = [aws_cloudwatch_log_group.insights]
}

resource "aws_ecs_cluster" "this" {
  #checkov:skip=CKV_AWS_224:ECS Exec is off unless debugAccess; with it, the sessions are encrypted with the stage key and logged (as in the CDK stack).
  count = local.ecs ? 1 : 0
  name  = local.cluster_name

  setting {
    name  = "containerInsights"
    value = "enabled"
  }

  # ECS Exec sessions are encrypted with the stage key and logged by default, only when the config allows them.
  dynamic "configuration" {
    for_each = var.config.debugAccess ? [1] : []
    content {
      execute_command_configuration {
        kms_key_id = var.key_arn
        logging    = "DEFAULT"
      }
    }
  }

  depends_on = [aws_cloudwatch_log_group.insights, aws_service_discovery_private_dns_namespace.this]
}

# Every Fargate service names its capacity provider explicitly (FARGATE_STRATEGY of cluster-stack.ts).
resource "aws_ecs_cluster_capacity_providers" "this" {
  count              = local.ecs ? 1 : 0
  cluster_name       = aws_ecs_cluster.this[0].name
  capacity_providers = ["FARGATE", "FARGATE_SPOT"]

  default_capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
    base              = 0
  }

  depends_on = [aws_cloudwatch_log_group.insights, aws_service_discovery_private_dns_namespace.this]
}

# Platform eks makes the four resources above optional (count); an existing ECS state keeps their addresses' objects.
moved {
  from = aws_cloudwatch_log_group.insights
  to   = aws_cloudwatch_log_group.insights[0]
}

moved {
  from = aws_service_discovery_private_dns_namespace.this
  to   = aws_service_discovery_private_dns_namespace.this[0]
}

moved {
  from = aws_ecs_cluster.this
  to   = aws_ecs_cluster.this[0]
}

moved {
  from = aws_ecs_cluster_capacity_providers.this
  to   = aws_ecs_cluster_capacity_providers.this[0]
}
