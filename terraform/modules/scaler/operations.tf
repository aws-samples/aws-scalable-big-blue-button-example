# The alarms of what serves participants, beside the scaler's own (alarms.tf), and one dashboard
# per stage; the counterpart of cdk/lib/operations.ts. Each alarm is named bbb-<stage>-<key> and notifies the topic.
#
# Missing data, per kind:
# - A target group's or a service's count (frontend-*-targets, frontend-*-tasks, media-turn-targets) breaches: the load
#   balancer and Container Insights write it each minute while the group or service exists, so no data means nothing
#   is reported (no target, no task). The groups and services exist before this layer, so a new alarm has data at once.
# - A rate or a load (frontend-5xx, data-*, media-turn-cpu) does not breach: no request is no error, and a gap never means a full store.

locals {
  # MIN_REQUESTS, ERROR_RATE_PERCENT, DATABASE_CPU_PERCENT, CACHE_CPU_PERCENT, CACHE_MEMORY_PERCENT, TURN_CPU_PERCENT of operations.ts.
  min_requests         = 50
  error_rate_percent   = 5
  database_cpu_percent = 90
  cache_cpu_percent    = 80
  cache_memory_percent = 80
  turn_cpu_percent     = 80
  # TURN_MISSING_MINUTES, TURN_START_MINUTES of operations.ts.
  turn_missing_minutes = 5
  turn_start_minutes   = 6

  cluster_name = "bbb-${local.stage}"
  alb          = var.frontend.load_balancers.public
  database     = { DBClusterIdentifier = var.data.database.cluster_identifier, Role = "WRITER" }
  # The Valkey nodes: <id>-001, and <id>-002 with cacheAzMode cross-az (cacheNodes() of operations.ts).
  cache_nodes = { for n in(var.config.cacheAzMode == "cross-az" ? ["001", "002"] : ["001"]) : n => "${var.data.cache.id}-${n}" }
  turn        = var.media.turn

  # Every alarm in one form: a metric, or (queries) a metric math expression with its metrics.
  one = { queries = [] }
  healthy = { for k, v in {
    frontend-greenlight-targets         = { what = "Greenlight (public ALB)", lb = local.alb, tg = var.frontend.target_groups["greenlight"] }
    frontend-scalelite-targets          = { what = "Scalelite (public ALB: recordings, API)", lb = local.alb, tg = var.frontend.target_groups["scalelite-nginx"] }
    frontend-scalelite-internal-targets = { what = "Scalelite (internal ALB: the poller and the scaler's probe)", lb = var.frontend.load_balancers.internal, tg = var.frontend.target_groups["scalelite-nginx-internal"] }
    } : k => merge(local.one, {
      description = "No healthy target behind ${v.what} for 3 minutes: its users get 502 or 503. Look at the service's events and log (cdk/README.md, Operations); ECS replaces a failed task by itself."
      namespace   = "AWS/ApplicationELB", metric = "HealthyHostCount", dimensions = { LoadBalancer = v.lb, TargetGroup = v.tg }, statistic = "Minimum", period = 60
      threshold   = 1, periods = 3, datapoints = 3, operator = "LessThanThreshold", missing = "breaching"
  }) }
  tasks = { for name, service in var.frontend.services : "frontend-${name}-tasks" => merge(local.one, {
    description = "Fewer than ${var.frontend.desired_counts[name]} task(s) of ${name} ran for 5 minutes. ECS keeps restarting it; look at the service's events (stopped reason) and its log /bbb/${local.stage}/${name}."
    namespace   = "ECS/ContainerInsights", metric = "RunningTaskCount", dimensions = { ClusterName = local.cluster_name, ServiceName = service }, statistic = "Maximum", period = 60
    threshold   = var.frontend.desired_counts[name], periods = 5, datapoints = 5, operator = "LessThanThreshold", missing = "breaching"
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
  alb_sum = { for id, m in { requests = "RequestCount", elb = "HTTPCode_ELB_5XX_Count", target = "HTTPCode_Target_5XX_Count" } : id => m }
  ops_alarms = merge(local.healthy, local.tasks, local.valkey, {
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
    }, local.turn == null ? {} : {
    # The lower of the two target groups' counts: a host whose coturn fails on TLS 443 or on UDP 3478 is missing.
    # Desired capacity minus healthy, not turn.hosts as a fixed threshold (operations.ts; landing RC5, finding D14): a
    # raised threshold breached at once over the datapoints of the old count after every scale-out. No desired capacity
    # data is 0 wanted hosts (landing S1-06k): the minutes before a new stage's group and NLB existed do not breach.
    # A minute counts only from the group's turn_start_minutes-th minute with desired capacity data on (landing S1-06l,
    # TF-REC: the first host was healthy 5 minutes after the group and the alarm mailed); with turn_missing_minutes of
    # turn_missing_minutes + turn_start_minutes - 1 periods an outage in operation breaches as early as before.
    media-turn-targets = {
      description = "Fewer TURN hosts were healthy behind the NLB, on TLS 443 or on UDP 3478, than the TURN group wants (turn.hosts, ${var.config.turn.hosts}), for ${local.turn_missing_minutes} minutes, counted from the group's ${local.turn_start_minutes}th minute on: participants behind strict firewalls may get no media. The Auto Scaling group replaces a failed host; look at the coturn log /bbb/${local.stage}/turn."
      namespace   = null, metric = null, dimensions = null, statistic = null, period = null
      queries = concat(
        [{ id = "expr_1", expression = "IF(RUNNING_SUM(FILL(desired, 0) > 0) >= ${local.turn_start_minutes}, FILL(desired, 0) - MIN([FILL(tls, 0), FILL(udp, 0)]), 0)", metric = null, return_data = true }],
        [{ id = "desired", expression = null, metric = { namespace = "AWS/AutoScaling", metric = "GroupDesiredCapacity", dimensions = { AutoScalingGroupName = local.turn.group }, statistic = "Maximum", period = 60 }, return_data = false }],
        [for id, tg in { tls = "tcp", udp = "udp" } : { id = id, expression = null, metric = { namespace = "AWS/NetworkELB", metric = "HealthyHostCount", dimensions = { LoadBalancer = local.turn.load_balancer, TargetGroup = local.turn.target_groups[tg] }, statistic = "Minimum", period = 60 }, return_data = false }],
      )
      threshold = 0, periods = local.turn_missing_minutes + local.turn_start_minutes - 1, datapoints = local.turn_missing_minutes, operator = "GreaterThanThreshold", missing = "breaching"
    }
    # One conditional per TURN alarm: each map then has a single type, which the empty map converts to.
    }, local.turn == null ? {} : {
    # TURN_CPU_PERCENT of operations.ts: a host's CPU from EC2's per-group metric; no data is no load.
    media-turn-cpu = merge(local.one, {
      description = "A TURN host used more than ${local.turn_cpu_percent} % CPU for 15 minutes: coturn may drop relayed media. Choose a larger turn.instanceType or more turn.hosts in config/${local.stage}.json (cdk/README.md, TURN); on a burstable type the network baseline can limit first."
      namespace   = "AWS/EC2", metric = "CPUUtilization", dimensions = { AutoScalingGroupName = local.turn.group }, statistic = "Maximum", period = 300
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

# The dashboard bbb-<stage>: the same JSON body as operations.ts, two widgets of 12 x 6 per row.
locals {
  line     = { for k in ["Maximum", "Minimum", "Sum", "Average", "p50", "p99"] : k => { stat = k } }
  right    = { yAxis = "right" }
  own      = { for m in ["ActiveHosts", "StartingHosts", "CordonedHosts", "RetiringHosts", "FreeSeats", "TotalLoad", "RecordingsStored", "RecordingsDeleted", "RetentionErrors", "PendingHandoffs", "HandoffHoldExpired"] : m => ["BBB/Cluster", m, "Stage", local.stage] }
  queues   = { queue = "bbb-${local.stage}-recordings.fifo", dead = "bbb-${local.stage}-recording-dead-letters.fifo" }
  scaler   = aws_lambda_function.scaler.function_name
  probe    = aws_lambda_function.probe.function_name
  turn_lb  = try(local.turn.load_balancer, "")
  turn_tgs = try(local.turn.target_groups, {})
  widgets = [for w in [
    { enabled = true, title = "BigBlueButton hosts and seats", period = 60, metrics = [
      concat(local.own.ActiveHosts, [local.line.Maximum]), concat(local.own.StartingHosts, [local.line.Maximum]),
      concat(local.own.CordonedHosts, [local.line.Maximum]), concat(local.own.RetiringHosts, [local.line.Maximum]),
      concat(local.own.FreeSeats, [merge(local.line.Minimum, local.right)]), concat(local.own.TotalLoad, [merge(local.line.Maximum, local.right)]),
    ] },
    { enabled = true, title = "Scaler and probe", period = 300, metrics = [
      ["AWS/Lambda", "Errors", "FunctionName", local.scaler, { stat = "Sum", label = "scaler errors" }],
      ["AWS/Lambda", "Errors", "FunctionName", local.probe, { stat = "Sum", label = "probe errors" }],
      ["AWS/Lambda", "Throttles", "FunctionName", local.probe, { stat = "Sum", label = "probe throttles" }],
      ["AWS/Lambda", "Duration", "FunctionName", local.scaler, { stat = "Maximum", label = "scaler duration", yAxis = "right" }],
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
    { enabled = true, title = "Fargate running tasks", period = 60, metrics = [for name, service in var.frontend.services :
    ["ECS/ContainerInsights", "RunningTaskCount", "ClusterName", local.cluster_name, "ServiceName", service, { stat = "Maximum", label = name }]] },
    { enabled = true, title = "Fargate CPU (% of the task size)", period = 300, metrics = [for name, service in var.frontend.services :
    ["AWS/ECS", "CPUUtilization", "ClusterName", local.cluster_name, "ServiceName", service, { stat = "Average", label = name }]] },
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
    { enabled = var.recording_services, title = "Recording retention (nightly)", period = 86400, metrics = [
      concat(local.own.RecordingsStored, [local.line.Maximum]), concat(local.own.RecordingsDeleted, [local.line.Sum]),
      concat(local.own.RetentionErrors, [merge(local.line.Sum, local.right)]),
    ] },
    # recording.offHost (landing S1-06d): the queue and its dead-letter queue by name, the scaler's hold on the hosts.
    { enabled = local.off_host, title = "Recording hand-off: queue, dead letters, held recordings", period = 60, metrics = [
      ["AWS/SQS", "ApproximateNumberOfMessagesVisible", "QueueName", local.queues.queue, { stat = "Maximum", label = "queue depth" }],
      ["AWS/SQS", "ApproximateNumberOfMessagesVisible", "QueueName", local.queues.dead, { stat = "Maximum", label = "dead letters" }],
      concat(local.own.PendingHandoffs, [local.line.Maximum]), concat(local.own.HandoffHoldExpired, [local.line.Sum]),
      ["AWS/SQS", "ApproximateAgeOfOldestMessage", "QueueName", local.queues.queue, { stat = "Maximum", label = "oldest message (s)", yAxis = "right" }],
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
