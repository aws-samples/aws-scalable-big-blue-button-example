# owner-order: 2026-11-18 (eks-design.md 4.2, 8, 16), 2026-12-02 (EKS landing plan E07)
# Landing E07: the Scaler layer of platform eks (modules/scaler/eks) with the mock AWS provider, applied against the
# mock (no AWS call), on config/valid/eks.json and fixed outputs of the network, data and cluster layers. The
# assertions are those of cdk/test/eks-scaler.test.ts; tools/parity-check.mjs compares the module with the CDK stack.

mock_provider "aws" {
  source = "./tests/mocks"
}

variables {
  network = {
    isolated_subnet_ids   = ["subnet-00000000000000001", "subnet-00000000000000002"]
    security_group_ids    = { probe = "sg-00000000000000001", eksApplier = "sg-00000000000000009" }
    own_hosts_prefix_list = { id = "pl-0123456789abcdef0", arn = "arn:aws:ec2:eu-central-1:123456789012:prefix-list/pl-0123456789abcdef0" }
  }
  data = {
    key_arn     = "arn:aws:kms:eu-central-1:123456789012:key/00000000-0000-0000-0000-000000000001"
    secret_arns = { scaleliteApiSecret = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:scalelite-AbCdEf", bbbSharedSecret = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:bbb-AbCdEf" }
    database    = { cluster_identifier = "bbb-eks-aurora" }
    cache       = { id = "bbb-eks-valkey" }
  }
  cluster = { name = "bbb-eks", endpoint = "https://0123456789ABCDEF.gr7.eu-central-1.eks.amazonaws.com", certificate_authority = "LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0t" }
  # Landing E09: the full names the alarms and the dashboard take from modules frontend and media.
  frontend = {
    load_balancers = { public = "app/bbb-eks/0000000000000001", internal = "app/bbb-eks-internal/0000000000000002" }
    target_groups  = { greenlight = "targetgroup/gl/0000000000000003", "scalelite-nginx" = "targetgroup/sn/0000000000000004", "scalelite-nginx-internal" = "targetgroup/sni/0000000000000005" }
  }
  media = { turn = { load_balancer = "net/bbb-eks-turn/0000000000000006", target_groups = { tcp = "targetgroup/tcp/0000000000000007", udp = "targetgroup/udp/0000000000000008" }, group = null } }
}

override_resource {
  target = aws_lambda_function.probe
  values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-probe" }
}
override_resource {
  target = aws_lambda_function.kube
  values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-kube" }
}
override_resource {
  target = aws_lambda_function.scaler
  values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-scaler" }
}
override_resource {
  target = aws_iam_role.function["kube"]
  values = { arn = "arn:aws:iam::123456789012:role/mock-kube" }
}
override_resource {
  target = aws_sns_topic.this
  values = { arn = "arn:aws:sns:eu-central-1:123456789012:bbb-eks-scaler" }
}

run "eks_scaler" {
  module {
    source = "./modules/scaler/eks"
  }
  variables {
    config = merge(jsondecode(file("../config/valid/eks.json")), { stage = "eks" })
  }

  assert {
    condition     = [aws_lambda_function.scaler.handler, aws_lambda_function.probe.handler, aws_lambda_function.kube.handler] == ["index.scalerEks", "index.probe", "index.kube"]
    error_message = "three functions: index.scalerEks, index.probe, index.kube"
  }
  assert {
    condition     = length(aws_lambda_function.scaler.vpc_config) == 0 && aws_lambda_function.scaler.reserved_concurrent_executions == 1
    error_message = "the scaler runs outside the VPC, one run at a time"
  }
  assert {
    condition     = one(aws_lambda_function.kube.vpc_config).security_group_ids == toset(["sg-00000000000000009"]) && aws_lambda_function.kube.reserved_concurrent_executions == 2
    error_message = "the kube function runs in the applier's group eksApplier"
  }
  assert {
    condition     = jsonencode(aws_lambda_function.kube.environment[0].variables) == jsonencode({ CLUSTER_NAME = "bbb-eks", CLUSTER_ENDPOINT = "https://0123456789ABCDEF.gr7.eu-central-1.eks.amazonaws.com", CLUSTER_CA = "LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0t", KUBE_CALLS = "scaler" })
    error_message = "the kube function's environment names the cluster and KUBE_CALLS scaler, nothing else"
  }
  assert {
    condition     = aws_eks_access_entry.kube.type == "STANDARD" && aws_eks_access_entry.kube.kubernetes_groups == toset(["bbb-scaler"]) && aws_eks_access_entry.kube.principal_arn == "arn:aws:iam::123456789012:role/mock-kube"
    error_message = "the kube role's access entry: STANDARD, group bbb-scaler, no access policy"
  }
  assert {
    condition     = [for s in jsondecode(aws_iam_role_policy.scaler.policy).Statement : join(" ", sort(flatten([s.Action])))] == ["logs:CreateLogStream logs:PutLogEvents", "kms:Decrypt kms:GenerateDataKey", "cloudwatch:GetMetricData ec2:DescribeManagedPrefixLists elasticloadbalancing:DescribeTargetHealth", "ec2:GetManagedPrefixListEntries ec2:ModifyManagedPrefixList", "cloudwatch:PutMetricData", "sns:Publish", "secretsmanager:GetSecretValue", "kms:Decrypt", "kms:Decrypt kms:GenerateDataKey*", "lambda:InvokeFunction"]
    error_message = "the scaler's statements differ from EksScalerStack.grantScaler"
  }
  assert {
    condition     = length(regexall("autoscaling:|ec2:DescribeInstances|iam:|eks:", aws_iam_role_policy.scaler.policy)) == 0
    error_message = "no Auto Scaling, EC2 instance read, IAM or EKS right for the scaler of platform eks"
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.scaler.policy).Statement[9].Resource == ["arn:aws:lambda:eu-central-1:123456789012:function:mock-probe", "arn:aws:lambda:eu-central-1:123456789012:function:mock-kube"]
    error_message = "the scaler invokes its probe and its kube function, nothing else"
  }
  assert {
    condition = jsonencode([for s in jsondecode(aws_iam_role_policy.scaler.policy).Statement : s.Resource]) == jsonencode([
      "${aws_cloudwatch_log_group.function["scaler"].arn}:*", var.data.key_arn, "*", var.network.own_hosts_prefix_list.arn, "*",
      "arn:aws:sns:eu-central-1:123456789012:bbb-eks-scaler", [var.data.secret_arns["scaleliteApiSecret"], var.data.secret_arns["bbbSharedSecret"]],
      var.data.key_arn, var.data.key_arn, ["arn:aws:lambda:eu-central-1:123456789012:function:mock-probe", "arn:aws:lambda:eu-central-1:123456789012:function:mock-kube"],
    ])
    error_message = "the scaler's statements, each on its own resources: its log group, the stage key, the own-hosts prefix list, its topic, the two secrets, its functions; '*' only where no resource-level permission exists"
  }
  assert {
    condition     = [for s in jsondecode(aws_iam_role_policy.kube.policy).Statement : s.Resource] == ["${aws_cloudwatch_log_group.function["kube"].arn}:*", var.data.key_arn, "*"]
    error_message = "the kube role: its own log group, the stage key, network interfaces on '*'"
  }
  assert {
    condition     = [for s in jsondecode(aws_iam_role_policy.kube.policy).Statement : s.Action] == [["logs:CreateLogStream", "logs:PutLogEvents"], ["kms:Decrypt", "kms:GenerateDataKey"], ["ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:DeleteNetworkInterface", "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"]]
    error_message = "the kube role: its log stream, the log key and its network interfaces only"
  }
  assert {
    condition     = jsondecode(aws_lambda_function.scaler.environment[0].variables.SCALER_PARAMS).urgentAgeHours == 360 - 12 && jsondecode(aws_lambda_function.scaler.environment[0].variables.SCALER_PARAMS).maintenance.hostMaxAgeHours == 168
    error_message = "SCALER_PARAMS: urgentAgeHours = eks.nodeMaxAgeHours - scaler.drainNotifyHours, with the maintenance block"
  }
  assert {
    condition     = join(",", sort(keys(aws_cloudwatch_metric_alarm.this))) == "drain-too-long,errors,generation-empty,heartbeat-missing,host-too-old,kube-errors,nodes-without-external-ip,own-hosts-drift,probe-errors,probe-throttles,start-failed"
    error_message = "the scaler's eleven alarms (landing E09b: the five of modules/scaler/alarms.tf that platform eks lacked; landing E12b: nodes-without-external-ip); no retention alarm without a retention run"
  }
  # Landing E09b (cdk/test/eks-scaler.test.ts): the formulas of modules/scaler/alarms.tf written out, each to the topic.
  assert {
    condition = alltrue([for k, want in {
      probe-throttles  = ["AWS/Lambda", "Throttles", "Sum", 300, 3, 1, null, "GreaterThanOrEqualToThreshold"]
      drain-too-long   = ["BBB/Cluster", "DrainHours", "Maximum", 300, 12, 1, null, "GreaterThanThreshold"]
      generation-empty = ["BBB/Cluster", "RetiringHosts", "Maximum", 60, 0, 3, 3, "LessThanOrEqualToThreshold"]
      own-hosts-drift  = ["BBB/Cluster", "OwnHostsDrift", "Maximum", 60, 0, 3, 3, "GreaterThanThreshold"]
      start-failed     = ["BBB/Cluster", "BrokenSlots", "Maximum", 60, 0, 1, null, "GreaterThanThreshold"]
      # Landing E12b: eks only, with the formula of own-hosts-drift.
      nodes-without-external-ip = ["BBB/Cluster", "NodesWithoutExternalIp", "Maximum", 60, 0, 3, 3, "GreaterThanThreshold"]
      } : jsonencode([
        aws_cloudwatch_metric_alarm.this[k].namespace, aws_cloudwatch_metric_alarm.this[k].metric_name, aws_cloudwatch_metric_alarm.this[k].statistic,
        aws_cloudwatch_metric_alarm.this[k].period, aws_cloudwatch_metric_alarm.this[k].threshold, aws_cloudwatch_metric_alarm.this[k].evaluation_periods,
        aws_cloudwatch_metric_alarm.this[k].datapoints_to_alarm, aws_cloudwatch_metric_alarm.this[k].comparison_operator,
      ]) == jsonencode(want) && aws_cloudwatch_metric_alarm.this[k].treat_missing_data == "notBreaching" &&
      aws_cloudwatch_metric_alarm.this[k].alarm_actions == toset(["arn:aws:sns:eu-central-1:123456789012:bbb-eks-scaler"]) &&
      length(aws_cloudwatch_metric_alarm.this[k].insufficient_data_actions) == 0 &&
      aws_cloudwatch_metric_alarm.this[k].dimensions == (k == "probe-throttles" ? tomap({ FunctionName = aws_lambda_function.probe.function_name }) : tomap({ Stage = "eks" }))
    ])
    error_message = "probe-throttles, drain-too-long, generation-empty, own-hosts-drift and start-failed as on ECS; nodes-without-external-ip as own-hosts-drift"
  }
  assert {
    condition     = strcontains(aws_cloudwatch_metric_alarm.this["own-hosts-drift"].alarm_description, "(nodes-without-external-ip counts it)") && startswith(aws_cloudwatch_metric_alarm.this["nodes-without-external-ip"].alarm_description, "For 3 minutes a node of a running slot pod or of the NodePool turn has had no ExternalIP: it is not in the prefix list bbb-eks-own-hosts")
    error_message = "landing E12b: own-hosts-drift points to nodes-without-external-ip, which names the list"
  }
  assert {
    condition     = strcontains(aws_cloudwatch_metric_alarm.this["own-hosts-drift"].alarm_description, "(ExternalIP) of the nodes of the running slot pods and of the NodePool turn") && strcontains(aws_cloudwatch_metric_alarm.this["probe-throttles"].alarm_description, "reserved concurrency (5)")
    error_message = "own-hosts-drift names the nodes of platform eks; probe-throttles the probe's reserved concurrency"
  }
  # Landing E09b (E09-verify mutant W02): each target-group alarm watches its own group on its own load balancer.
  assert {
    condition = { for k in ["frontend-greenlight-targets", "frontend-scalelite-targets", "frontend-scalelite-internal-targets"] : k => aws_cloudwatch_metric_alarm.ops[k].dimensions } == {
      frontend-greenlight-targets         = tomap({ LoadBalancer = var.frontend.load_balancers.public, TargetGroup = var.frontend.target_groups["greenlight"] })
      frontend-scalelite-targets          = tomap({ LoadBalancer = var.frontend.load_balancers.public, TargetGroup = var.frontend.target_groups["scalelite-nginx"] })
      frontend-scalelite-internal-targets = tomap({ LoadBalancer = var.frontend.load_balancers.internal, TargetGroup = var.frontend.target_groups["scalelite-nginx-internal"] })
    }
    error_message = "frontend-<x>-targets: Greenlight and Scalelite on the public ALB, Scalelite's internal group on the internal ALB"
  }
  assert {
    condition     = aws_scheduler_schedule.scaler.schedule_expression == "rate(1 minute)"
    error_message = "every minute"
  }

  # Landing E09 (cdk/test/eks-operations.test.ts): the alarms of the families frontend, data and media, pods in place of
  # tasks, TURN from its NLB, media-node-age; the topic lets CloudWatch publish for the four families.
  assert {
    condition = join(",", sort(keys(aws_cloudwatch_metric_alarm.ops))) == join(",", [
      "data-aurora-capacity", "data-aurora-cpu", "data-valkey-cpu-001", "data-valkey-cpu-002", "data-valkey-memory-001", "data-valkey-memory-002",
      "frontend-5xx", "frontend-greenlight-pods", "frontend-greenlight-targets", "frontend-scalelite-api-pods", "frontend-scalelite-internal-targets",
      "frontend-scalelite-nginx-pods", "frontend-scalelite-poller-pods", "frontend-scalelite-recording-importer-pods", "frontend-scalelite-targets",
      "media-node-age", "media-turn-cpu", "media-turn-targets",
    ]) && alltrue([for a in aws_cloudwatch_metric_alarm.ops : a.alarm_actions == toset(["arn:aws:sns:eu-central-1:123456789012:bbb-eks-scaler"])])
    error_message = "the 18 alarms of eksOperations() beside the scaler's five, each to the topic"
  }
  assert {
    condition     = jsondecode(aws_sns_topic_policy.this.policy).Statement[1].Condition.ArnLike["aws:SourceArn"] == [for f in ["scaler", "frontend", "data", "media"] : "arn:aws:cloudwatch:eu-central-1:123456789012:alarm:bbb-eks-${f}-*"]
    error_message = "the topic lets CloudWatch publish for the alarm families scaler, frontend, data and media"
  }
  assert {
    condition = alltrue([for w in ["greenlight", "scalelite-api", "scalelite-nginx", "scalelite-poller", "scalelite-recording-importer"] :
      aws_cloudwatch_metric_alarm.ops["frontend-${w}-pods"].namespace == "ContainerInsights" && aws_cloudwatch_metric_alarm.ops["frontend-${w}-pods"].metric_name == "pod_cpu_utilization" &&
      aws_cloudwatch_metric_alarm.ops["frontend-${w}-pods"].statistic == "SampleCount" && aws_cloudwatch_metric_alarm.ops["frontend-${w}-pods"].dimensions == tomap({ ClusterName = "bbb-eks", Namespace = "bbb-frontend", PodName = w }) &&
    aws_cloudwatch_metric_alarm.ops["frontend-${w}-pods"].threshold == 1 && aws_cloudwatch_metric_alarm.ops["frontend-${w}-pods"].treat_missing_data == "breaching"])
    error_message = "frontend-<workload>-pods: one running pod per Deployment of bbb-frontend from Container Insights, no data breaches"
  }
  assert {
    condition = (
      aws_cloudwatch_metric_alarm.ops["media-turn-targets"].threshold == 2 && aws_cloudwatch_metric_alarm.ops["media-turn-targets"].evaluation_periods == 10 &&
      aws_cloudwatch_metric_alarm.ops["media-turn-targets"].datapoints_to_alarm == 10 && aws_cloudwatch_metric_alarm.ops["media-turn-targets"].treat_missing_data == "notBreaching" &&
      [for q in aws_cloudwatch_metric_alarm.ops["media-turn-targets"].metric_query : q.expression if q.expression != null] == ["MIN([tls, udp])"] &&
      aws_cloudwatch_metric_alarm.ops["media-node-age"].threshold == 360 - 12 && aws_cloudwatch_metric_alarm.ops["media-node-age"].evaluation_periods == 6 &&
      aws_cloudwatch_metric_alarm.ops["media-node-age"].metric_name == "HostAgeHours" && aws_cloudwatch_metric_alarm.ops["media-node-age"].comparison_operator == "GreaterThanOrEqualToThreshold"
    )
    error_message = "media-turn-targets: the lower NLB count against turn.hosts for 10 minutes; media-node-age at the urgent age for 30 minutes"
  }
  assert {
    condition     = [for w in jsondecode(aws_cloudwatch_dashboard.this.dashboard_body).widgets : w.properties.title] == ["BigBlueButton hosts and seats", "Scaler, probe and kube function", "Public load balancer: requests and 5xx", "Public load balancer: response time", "Frontend running pods", "Frontend pod CPU (% of the node)", "Aurora writer: capacity (ACU), CPU % and connections", "Valkey: engine CPU and memory (%)", "TURN load balancer: healthy hosts and bytes"]
    error_message = "the dashboard bbb-eks: pods and pod CPU in place of Fargate tasks and CPU"
  }
}

# Landing E12b (E09b-verify mutant W04): drain-too-long and urgentAgeHours follow scaler.drainNotifyHours; every file of
# config/valid has 12, so a fixed 12 showed nowhere.
run "eks_scaler_drain_notify_hours" {
  module {
    source = "./modules/scaler/eks"
  }
  variables {
    config = merge(jsondecode(file("../config/valid/eks.json")), { stage = "eks", scaler = merge(jsondecode(file("../config/valid/eks.json")).scaler, { drainNotifyHours = 7 }) })
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.this["drain-too-long"].threshold == 7 && strcontains(aws_cloudwatch_metric_alarm.this["drain-too-long"].alarm_description, "more than 7 hours")
    error_message = "drain-too-long takes scaler.drainNotifyHours as its threshold and in its text"
  }
  assert {
    condition     = jsondecode(aws_lambda_function.scaler.environment[0].variables.SCALER_PARAMS).urgentAgeHours == 360 - 7
    error_message = "urgentAgeHours = eks.nodeMaxAgeHours - scaler.drainNotifyHours"
  }
}

# turn.hosts 0 (E08m-verify mutant T22, the scaler's side): no TURN alarm and no TURN widget.
# Landing T15 (E12b verifier mutant V19): every other run builds the stage eks, so a stage name written into an alarm
# text would pass there. Stage other: the texts name its prefix list and its configuration file, none names eks's.
run "eks_scaler_other_stage" {
  module {
    source = "./modules/scaler/eks"
  }
  variables {
    config = merge(jsondecode(file("../config/valid/eks.json")), { stage = "other" })
  }

  assert {
    condition = (
      strcontains(aws_cloudwatch_metric_alarm.this["nodes-without-external-ip"].alarm_description, "it is not in the prefix list bbb-other-own-hosts,") &&
      strcontains(aws_cloudwatch_metric_alarm.this["own-hosts-drift"].alarm_description, "The prefix list bbb-other-own-hosts ") &&
      length([for k, a in aws_cloudwatch_metric_alarm.this : k if strcontains(a.alarm_description, "bbb-eks-own-hosts") || strcontains(a.alarm_description, "config/eks.json") || !startswith(a.alarm_name, "bbb-other-")]) == 0
    )
    error_message = "the alarm texts and names of stage other name its own prefix list and configuration file"
  }
}

run "eks_scaler_no_turn" {
  module {
    source = "./modules/scaler/eks"
  }
  variables {
    config = merge(jsondecode(file("../config/valid/eks.json")), { stage = "eks" })
    media  = { turn = null }
  }

  assert {
    condition     = length([for k in keys(aws_cloudwatch_metric_alarm.ops) : k if startswith(k, "media-turn-")]) == 0 && contains(keys(aws_cloudwatch_metric_alarm.ops), "media-node-age") && length(regexall("TURN", aws_cloudwatch_dashboard.this.dashboard_body)) == 0
    error_message = "without TURN no TURN alarm and no TURN widget"
  }
}

# recording.offHost: the scaler also asks the hand-off files function of Media, by its name, and holds a host for
# recording.handoffHoldMin (absent: 60).
run "eks_scaler_offhost" {
  module {
    source = "./modules/scaler/eks"
  }
  variables {
    config = merge(jsondecode(file("../config/valid/eks.json")), { stage = "eks", recording = { offHost = true } })
  }

  assert {
    condition     = jsondecode(aws_iam_role_policy.scaler.policy).Statement[9].Resource == ["arn:aws:lambda:eu-central-1:123456789012:function:mock-probe", "arn:aws:lambda:eu-central-1:123456789012:function:mock-kube", "arn:aws:lambda:eu-central-1:123456789012:function:bbb-eks-recording-handoff-files"]
    error_message = "with recording.offHost the scaler invokes the hand-off files function of Media as well"
  }
  assert {
    condition     = jsondecode(aws_lambda_function.scaler.environment[0].variables.SCALER_PARAMS).recordingHoldMin == 60
    error_message = "with recording.offHost SCALER_PARAMS holds recordingHoldMin"
  }
}
