# Landing E09: the alarms of what serves participants on platform eks and the dashboard bbb-<stage>, the counterpart
# of eksOperations() in cdk/lib/operations.ts (eks-design.md 9.3). Each alarm is named bbb-<stage>-<key> and notifies
# the topic of main.tf, whose policy lets CloudWatch publish for the families scaler, frontend, data and media.
# As modules/scaler/operations.tf (platform ecs), with these differences:
# - frontend-<workload>-pods in place of frontend-<service>-tasks: one running pod of each Frontend Deployment
#   (assets/k8s/frontend-deployment.json replicas 1), counted from Container Insights (the add-on
#   amazon-cloudwatch-observability of modules/frontend/eks.tf): pod_cpu_utilization, one sample per pod and minute.
# - media-turn-targets: no Auto Scaling group, so the lower of the NLB's two healthy counts against turn.hosts for
#   eks_turn_missing_minutes minutes in a row; no data (before the NLB exists) does not breach.
# - media-turn-cpu: coturn's share of its node's CPU from Container Insights.
# - media-node-age: the scaler's oldest node (HostAgeHours) at the urgent age or older for 30 minutes.
# shortcut: Container Insights' PodName of a Deployment's pods and one sample per pod and minute are read from the
# CloudWatch documentation, not measured; E10 reads the metrics on a stage.

locals {
  # The constants of operations.ts (ECS and eks alike, and EKS_TURN_MISSING_MINUTES, NODE_AGE_PERIODS).
  min_requests             = 50
  error_rate_percent       = 5
  database_cpu_percent     = 90
  cache_cpu_percent        = 80
  cache_memory_percent     = 80
  turn_cpu_percent         = 80
  eks_turn_missing_minutes = 10
  node_age_periods         = 6

  cluster_name = var.cluster.name
  alb          = var.frontend.load_balancers.public
  database     = { DBClusterIdentifier = var.data.database.cluster_identifier, Role = "WRITER" }
  # The Valkey nodes: <id>-001, and <id>-002 with cacheAzMode cross-az (cacheNodes() of operations.ts).
  cache_nodes = { for n in(var.config.cacheAzMode == "cross-az" ? ["001", "002"] : ["001"]) : n => "${var.data.cache.id}-${n}" }
  turn        = var.media.turn
  # EKS_FRONTEND_WORKLOADS of operations.ts: the Deployments of bbb-frontend; EKS_TURN: coturn in bbb-turn.
  workloads = ["greenlight", "scalelite-api", "scalelite-nginx", "scalelite-poller", "scalelite-recording-importer"]
  pod_cpu   = { namespace = "ContainerInsights", metric = "pod_cpu_utilization" }

  one = { queries = [] }
  healthy = { for k, v in {
    frontend-greenlight-targets         = { what = "Greenlight (public ALB)", lb = local.alb, tg = var.frontend.target_groups["greenlight"] }
    frontend-scalelite-targets          = { what = "Scalelite (public ALB: recordings, API)", lb = local.alb, tg = var.frontend.target_groups["scalelite-nginx"] }
    frontend-scalelite-internal-targets = { what = "Scalelite (internal ALB: the poller and the scaler's probe)", lb = var.frontend.load_balancers.internal, tg = var.frontend.target_groups["scalelite-nginx-internal"] }
    } : k => merge(local.one, {
      description = "No healthy target behind ${v.what} for 3 minutes: its users get 502 or 503. Look at the service's events and log (cdk/README.md, Operations); Kubernetes replaces a failed pod by itself."
      namespace   = "AWS/ApplicationELB", metric = "HealthyHostCount", dimensions = { LoadBalancer = v.lb, TargetGroup = v.tg }, statistic = "Minimum", period = 60
      threshold   = 1, periods = 3, datapoints = 3, operator = "LessThanThreshold", missing = "breaching"
  }) }
  pods = { for name in local.workloads : "frontend-${name}-pods" => merge(local.one, local.pod_cpu, {
    description = "Fewer than 1 pod of ${name} ran for 5 minutes. Kubernetes keeps restarting it; look at its events (kubectl -n bbb-frontend describe deployment ${name}) and its log in /aws/containerinsights/${local.cluster_name}/application."
    dimensions  = { ClusterName = local.cluster_name, Namespace = "bbb-frontend", PodName = name }, statistic = "SampleCount", period = 60
    threshold   = 1, periods = 5, datapoints = 5, operator = "LessThanThreshold", missing = "breaching"
  }) }
  valkey = merge([for n, id in local.cache_nodes : {
    "data-valkey-cpu-${n}" = merge(local.one, {
      description = "The Valkey engine on node ${n} averaged above ${local.cache_cpu_percent} % CPU for 15 minutes. Choose a larger cacheNodeType in config/${local.stage}.json."
      namespace   = "AWS/ElastiCache", metric = "EngineCPUUtilization", dimensions = { CacheClusterId = id }, statistic = "Average", period = 300
      threshold   = local.cache_cpu_percent, periods = 3, datapoints = 3, operator = "GreaterThanThreshold", missing = "notBreaching"
    })
    "data-valkey-memory-${n}" = merge(local.one, {
      description = "Valkey node ${n} used more than ${local.cache_memory_percent} % of its memory for 15 minutes; at 100 % it evicts keys or refuses writes. Choose a larger cacheNodeType in config/${local.stage}.json."
      namespace   = "AWS/ElastiCache", metric = "DatabaseMemoryUsagePercentage", dimensions = { CacheClusterId = id }, statistic = "Maximum", period = 300
      threshold   = local.cache_memory_percent, periods = 3, datapoints = 3, operator = "GreaterThanThreshold", missing = "notBreaching"
    })
  }]...)
  alb_sum = { requests = "RequestCount", elb = "HTTPCode_ELB_5XX_Count", target = "HTTPCode_Target_5XX_Count" }
  ops_alarms = merge(local.healthy, local.pods, local.valkey, {
    frontend-5xx = {
      description = "More than ${local.error_rate_percent} % of the requests to Greenlight and Scalelite were answered with a 5xx (by the public ALB or a target) in 2 of 3 periods of 5 minutes, counted from ${local.min_requests} requests on. Look at the target groups' health and the Greenlight and Scalelite logs."
      namespace   = null, metric = null, dimensions = null, statistic = null, period = null
      queries = concat(
        [{ id = "expr_1", expression = "IF(requests >= ${local.min_requests}, 100 * (FILL(elb, 0) + FILL(target, 0)) / requests, 0)", metric = null, return_data = true }],
        [for id, m in local.alb_sum : { id = id, expression = null, metric = { namespace = "AWS/ApplicationELB", metric = m, dimensions = { LoadBalancer = local.alb }, statistic = "Sum", period = 300 }, return_data = false }],
      )
      threshold = local.error_rate_percent, periods = 3, datapoints = 2, operator = "GreaterThanThreshold", missing = "notBreaching"
    }
    data-aurora-capacity = merge(local.one, {
      description = "The Aurora writer ran at aurora.maxCapacity (${var.config.aurora.maxCapacity} ACU) for 15 minutes: it cannot scale further. Raise aurora.maxCapacity in config/${local.stage}.json and deploy."
      namespace   = "AWS/RDS", metric = "ServerlessDatabaseCapacity", dimensions = local.database, statistic = "Minimum", period = 300
      threshold   = var.config.aurora.maxCapacity, periods = 3, datapoints = 3, operator = "GreaterThanOrEqualToThreshold", missing = "notBreaching"
    })
    data-aurora-cpu = merge(local.one, {
      description = "The Aurora writer's CPU averaged above ${local.database_cpu_percent} % for 15 minutes. If data-aurora-capacity mails too, raise aurora.maxCapacity; otherwise look at Performance Insights for the query."
      namespace   = "AWS/RDS", metric = "CPUUtilization", dimensions = local.database, statistic = "Average", period = 300
      threshold   = local.database_cpu_percent, periods = 3, datapoints = 3, operator = "GreaterThanThreshold", missing = "notBreaching"
    })
    # eks-design.md 9.3: a node at the scaler's urgent age that still holds meetings 30 minutes later.
    media-node-age = merge(local.one, {
      description = "A BigBlueButton node has been ${local.urgent_age_hours} hours old or older (eks.nodeMaxAgeHours ${var.config.eks.nodeMaxAgeHours} minus scaler.drainNotifyHours) for 30 minutes and still holds meetings: EKS Auto Mode ends it at ${var.config.eks.nodeMaxAgeHours + var.config.eks.forcedDrainHours} hours (eks.nodeMaxAgeHours plus eks.forcedDrainHours) whatever it holds. Raise bbb.maxHosts so that the scaler can move new meetings to a new node (cdk/README.md, Operations)."
      namespace   = local.metric_namespace, metric = "HostAgeHours", dimensions = { Stage = local.stage }, statistic = "Maximum", period = 300
      threshold   = local.urgent_age_hours, periods = local.node_age_periods, datapoints = local.node_age_periods, operator = "GreaterThanOrEqualToThreshold", missing = "notBreaching"
    })
    }, local.turn == null ? {} : {
    media-turn-targets = {
      description = "Fewer TURN pods were healthy behind the NLB, on TLS 443 or on UDP 3478, than turn.hosts (${var.config.turn.hosts}) for ${local.eks_turn_missing_minutes} minutes: participants behind strict firewalls may get no media. Kubernetes replaces a failed pod and EKS Auto Mode its node; look at the coturn log in /aws/containerinsights/${local.cluster_name}/application."
      namespace   = null, metric = null, dimensions = null, statistic = null, period = null
      queries = concat(
        [{ id = "expr_1", expression = "MIN([tls, udp])", metric = null, return_data = true }],
        [for id, tg in { tls = "tcp", udp = "udp" } : { id = id, expression = null, metric = { namespace = "AWS/NetworkELB", metric = "HealthyHostCount", dimensions = { LoadBalancer = local.turn.load_balancer, TargetGroup = local.turn.target_groups[tg] }, statistic = "Minimum", period = 60 }, return_data = false }],
      )
      threshold = var.config.turn.hosts, periods = local.eks_turn_missing_minutes, datapoints = local.eks_turn_missing_minutes, operator = "LessThanThreshold", missing = "notBreaching"
    }
    # One conditional per TURN alarm: each map then has a single type, which the empty map converts to.
    }, local.turn == null ? {} : {
    media-turn-cpu = merge(local.one, local.pod_cpu, {
      description = "A coturn pod used more than ${local.turn_cpu_percent} % of its node's CPU for 15 minutes: coturn may drop relayed media. Choose a larger turn.instanceType or more turn.hosts in config/${local.stage}.json (cdk/README.md, TURN); on a burstable type the network baseline can limit first."
      dimensions  = { ClusterName = local.cluster_name, Namespace = "bbb-turn", PodName = "coturn" }, statistic = "Maximum", period = 300
      threshold   = local.turn_cpu_percent, periods = 3, datapoints = 3, operator = "GreaterThanThreshold", missing = "notBreaching"
    })
  })
}

resource "aws_cloudwatch_metric_alarm" "ops" {
  for_each            = local.ops_alarms
  alarm_name          = "bbb-${local.stage}-${each.key}"
  alarm_description   = each.value.description
  namespace           = each.value.namespace
  metric_name         = each.value.metric
  dimensions          = each.value.dimensions
  statistic           = each.value.statistic
  period              = each.value.period
  threshold           = each.value.threshold
  evaluation_periods  = each.value.periods
  datapoints_to_alarm = each.value.datapoints
  comparison_operator = each.value.operator
  treat_missing_data  = each.value.missing
  alarm_actions       = [aws_sns_topic.this.arn]

  dynamic "metric_query" {
    for_each = each.value.queries
    content {
      id          = metric_query.value.id
      expression  = metric_query.value.expression
      return_data = metric_query.value.return_data
      dynamic "metric" {
        for_each = metric_query.value.metric == null ? [] : [metric_query.value.metric]
        content {
          namespace   = metric.value.namespace
          metric_name = metric.value.metric
          dimensions  = metric.value.dimensions
          stat        = metric.value.statistic
          period      = metric.value.period
        }
      }
    }
  }
}

# The dashboard bbb-<stage>: the same JSON body as eksOperations() of operations.ts, two widgets of 12 x 6 per row.
locals {
  line     = { for k in ["Maximum", "Minimum", "Sum", "Average", "p50", "p99"] : k => { stat = k } }
  right    = { yAxis = "right" }
  own      = { for m in ["ActiveHosts", "StartingHosts", "CordonedHosts", "RetiringHosts", "FreeSeats", "TotalLoad"] : m => ["BBB/Cluster", m, "Stage", local.stage] }
  turn_lb  = try(local.turn.load_balancer, "")
  turn_tgs = try(local.turn.target_groups, {})
  pod_line = { for name in local.workloads : name => ["ContainerInsights", "pod_cpu_utilization", "ClusterName", local.cluster_name, "Namespace", "bbb-frontend", "PodName", name] }
  widgets = [for w in [
    { enabled = true, title = "BigBlueButton hosts and seats", period = 60, metrics = [
      concat(local.own.ActiveHosts, [local.line.Maximum]), concat(local.own.StartingHosts, [local.line.Maximum]),
      concat(local.own.CordonedHosts, [local.line.Maximum]), concat(local.own.RetiringHosts, [local.line.Maximum]),
      concat(local.own.FreeSeats, [merge(local.line.Minimum, local.right)]), concat(local.own.TotalLoad, [merge(local.line.Maximum, local.right)]),
    ] },
    { enabled = true, title = "Scaler, probe and kube function", period = 300, metrics = [
      ["AWS/Lambda", "Errors", "FunctionName", aws_lambda_function.scaler.function_name, { stat = "Sum", label = "scaler errors" }],
      ["AWS/Lambda", "Errors", "FunctionName", aws_lambda_function.probe.function_name, { stat = "Sum", label = "probe errors" }],
      ["AWS/Lambda", "Errors", "FunctionName", aws_lambda_function.kube.function_name, { stat = "Sum", label = "kube errors" }],
      ["AWS/Lambda", "Throttles", "FunctionName", aws_lambda_function.probe.function_name, { stat = "Sum", label = "probe throttles" }],
      ["AWS/Lambda", "Duration", "FunctionName", aws_lambda_function.scaler.function_name, { stat = "Maximum", label = "scaler duration", yAxis = "right" }],
    ] },
    { enabled = true, title = "Public load balancer: requests and 5xx", period = 300, metrics = [
      ["AWS/ApplicationELB", "HTTPCode_ELB_5XX_Count", "LoadBalancer", local.alb, local.line.Sum],
      ["AWS/ApplicationELB", "HTTPCode_Target_5XX_Count", "LoadBalancer", local.alb, local.line.Sum],
      ["AWS/ApplicationELB", "RequestCount", "LoadBalancer", local.alb, merge(local.line.Sum, local.right)],
    ] },
    { enabled = true, title = "Public load balancer: response time", period = 300, metrics = [
      ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", local.alb, local.line.p50],
      ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", local.alb, local.line.p99],
    ] },
    { enabled = true, title = "Frontend running pods", period = 60, metrics = [for name in local.workloads : concat(local.pod_line[name], [{ stat = "SampleCount", label = name }])] },
    { enabled = true, title = "Frontend pod CPU (% of the node)", period = 300, metrics = [for name in local.workloads : concat(local.pod_line[name], [{ stat = "Average", label = name }])] },
    { enabled = true, title = "Aurora writer: capacity (ACU), CPU % and connections", period = 300, metrics = [
      ["AWS/RDS", "ServerlessDatabaseCapacity", "DBClusterIdentifier", local.database.DBClusterIdentifier, "Role", local.database.Role, local.line.Maximum],
      ["AWS/RDS", "CPUUtilization", "DBClusterIdentifier", local.database.DBClusterIdentifier, "Role", local.database.Role, merge(local.line.Average, local.right)],
      ["AWS/RDS", "DatabaseConnections", "DBClusterIdentifier", local.database.DBClusterIdentifier, "Role", local.database.Role, merge(local.line.Maximum, local.right)],
    ] },
    { enabled = true, title = "Valkey: engine CPU and memory (%)", period = 300, metrics = concat([for n, id in local.cache_nodes : [
      ["AWS/ElastiCache", "EngineCPUUtilization", "CacheClusterId", id, { stat = "Average", label = "engine CPU ${n}" }],
      ["AWS/ElastiCache", "DatabaseMemoryUsagePercentage", "CacheClusterId", id, { stat = "Maximum", label = "memory ${n}" }],
    ]]...) },
    { enabled = local.turn != null, title = "TURN load balancer: healthy hosts and bytes", period = 60, metrics = [
      ["AWS/NetworkELB", "HealthyHostCount", "LoadBalancer", local.turn_lb, "TargetGroup", lookup(local.turn_tgs, "tcp", ""), { stat = "Minimum", label = "healthy (TLS 443)" }],
      ["AWS/NetworkELB", "HealthyHostCount", "LoadBalancer", local.turn_lb, "TargetGroup", lookup(local.turn_tgs, "udp", ""), { stat = "Minimum", label = "healthy (UDP 3478)" }],
      ["AWS/NetworkELB", "ProcessedBytes", "LoadBalancer", local.turn_lb, merge(local.line.Sum, local.right)],
    ] },
  ] : w if w.enabled]
}

resource "aws_cloudwatch_dashboard" "this" {
  dashboard_name = "bbb-${local.stage}"
  dashboard_body = jsonencode({ widgets = [for i, w in local.widgets : {
    type       = "metric", x = (i % 2) * 12, y = floor(i / 2) * 6, width = 12, height = 6
    properties = { title = w.title, region = local.region, view = "timeSeries", stacked = false, period = w.period, metrics = w.metrics }
  }] })
}
