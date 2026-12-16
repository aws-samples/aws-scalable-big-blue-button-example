# The Media layer, the counterpart of the CDK stack Bbb-<stage>-Media (cdk/lib/media-stack.ts):
# TURN behind its Network Load Balancer (turn.tf, turn-service.ts) with turn.hosts above 0, the BigBlueButton slot
# generations (slots.tf), the generation guard (guard.tf), and with collabora.enabled the office conversion (collabora.tf).
# What the CDK Cluster stack offers as methods (instanceRole, executionRole, ecsSecret, logGroup) is written out here
# per role; the shared parts are the locals below. No data source: every ARN is built from the configuration.

locals {
  # Platform eks (landing E06b): the slots as pods (eks.tf), TURN since landing E08 (turn-eks.tf), the generation guard
  # since landing E06c (guard.tf); no host, ECS task, office conversion or recording worker yet.
  eks     = try(var.config.platform, "ecs") == "eks"
  stage   = var.config.stage
  account = var.config.account
  region  = var.config.region
  ports   = var.network.ports

  # LOG_MODE of cdk/lib/cluster-stack.ts: awslogs never blocks a container; 25 MiB buffer.
  log_mode = { mode = "non-blocking", "max-buffer-size" = "26214400b" }
  # The ECS-optimized Amazon Linux 2023 AMI. CloudFormation resolves {{resolve:ssm:...}} at each deploy; a launch
  # template resolves resolve:ssm:... at each launch (EC2 Auto Scaling user guide).
  ecs_ami = "resolve:ssm:/aws/service/ecs/optimized-ami/amazon-linux-2023/recommended/image_id"

  # ClusterStack.instanceRole(): the ECS agent's calls for this cluster only.
  # Platform eks has no ECS cluster (cluster_name null); these then serve no resource.
  cluster_arn   = "arn:aws:ecs:${local.region}:${local.account}:cluster/${coalesce(var.cluster.cluster_name, "none")}"
  instances_arn = "arn:aws:ecs:${local.region}:${local.account}:container-instance/${coalesce(var.cluster.cluster_name, "none")}/*"
  ecs_agent_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["ec2:DescribeTags", "ecs:DiscoverPollEndpoint"], Resource = "*" },
      {
        Effect   = "Allow"
        Action   = ["ecs:DeregisterContainerInstance", "ecs:Poll", "ecs:RegisterContainerInstance", "ecs:StartTelemetrySession", "ecs:Submit*", "ecs:UpdateContainerInstancesState"]
        Resource = [local.cluster_arn, local.instances_arn]
      },
      {
        Effect    = "Allow"
        Action    = "ecs:TagResource"
        Resource  = [local.cluster_arn, local.instances_arn]
        Condition = { StringEquals = { "ecs:CreateAction" = "RegisterContainerInstance" } }
      },
    ]
  })
  ec2_trust = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ec2.amazonaws.com" } }]
  })
  # hostMetrics, absent false (hostMetricsOn() of cdk/lib/config.ts): the CloudWatch agent of assets/host-metrics on the
  # slot and TURN hosts. host_metrics_part is withHostMetrics() of cdk/lib/bbb-host.ts, appended to both cloud-configs:
  # the agent's file as a JSON string, as JSON.stringify writes it. The hosts' role may put metrics into the namespace
  # of that file only (ClusterStack.instanceRole()), in a policy of its own beside ecs-agent.
  host_metrics           = try(var.config.hostMetrics, false)
  host_metrics_dir       = "${path.module}/../../../assets/host-metrics"
  host_metrics_namespace = jsondecode(file("${local.host_metrics_dir}/cloudwatch-agent.json")).metrics.namespace
  host_metrics_part = !local.host_metrics ? "" : replace(file("${local.host_metrics_dir}/cloud-config-part.yaml"), "$${agent_config}",
  replace(replace(replace(jsonencode(file("${local.host_metrics_dir}/cloudwatch-agent.json")), "\\u003c", "<"), "\\u003e", ">"), "\\u0026", "&"))
  host_metrics_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "cloudwatch:PutMetricData"
      Resource  = "*"
      Condition = { StringEquals = { "cloudwatch:namespace" = local.host_metrics_namespace } }
    }]
  })
  # The end of the hosts' role descriptions.
  instance_role_rights = local.host_metrics ? "ECS agent and CloudWatch agent only" : "ECS agent only"
  # Task and execution roles: only ECS tasks of this account.
  task_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
    }]
  })
  # The stage key for a principal that writes to a log group under it, only through CloudWatch Logs (logKeyStatement of
  # cdk/lib/data-stack.ts): every execution role and the guard's role.
  log_key_statement = {
    Effect    = "Allow"
    Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
    Resource  = var.data.key_arn
    Condition = { StringEquals = { "kms:ViaService" = "logs.${local.region}.amazonaws.com" } }
  }
  # ECS Exec (debugAccess only), as CDK adds it to the task role with enableExecuteCommand: the ssmmessages channel,
  # and the stage key that encrypts the sessions (the cluster's executeCommandConfiguration).
  exec_statements = var.config.debugAccess ? [
    {
      Effect   = "Allow"
      Action   = ["ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel", "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel"]
      Resource = "*"
    },
    { Effect = "Allow", Action = ["kms:Decrypt", "kms:GenerateDataKey"], Resource = var.data.key_arn },
  ] : []
}
