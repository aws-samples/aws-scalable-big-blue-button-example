# terraform test, offline (owner-order: 2026-11-15): modules/cluster with the mock AWS provider,
# applied against the mock (no AWS call). The assertions are those of cdk/test/app.test.ts for the Cluster stack's
# Fargate core; tools/parity-check.mjs compares the whole layer with the CDK template.

mock_provider "aws" {
  source = "./tests/mocks"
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

run "example" {
  module {
    source = "./modules/cluster"
  }

  variables {
    config  = run.example_config.config
    vpc_id  = "vpc-0mock"
    key_arn = "arn:aws:kms:eu-central-1:123456789012:key/00000000-0000-0000-0000-000000000000"
  }

  assert {
    condition     = aws_ecs_cluster.this[0].name == "bbb-example" && [for s in aws_ecs_cluster.this[0].setting : "${s.name}=${s.value}"] == ["containerInsights=enabled"]
    error_message = "One cluster bbb-<stage> with Container Insights."
  }

  assert {
    condition     = length(aws_ecs_cluster.this[0].configuration) == 0
    error_message = "No ECS Exec configuration without debugAccess."
  }

  assert {
    condition = (
      aws_ecs_cluster_capacity_providers.this[0].cluster_name == aws_ecs_cluster.this[0].name &&
      toset(aws_ecs_cluster_capacity_providers.this[0].capacity_providers) == toset(["FARGATE", "FARGATE_SPOT"]) &&
      [for s in aws_ecs_cluster_capacity_providers.this[0].default_capacity_provider_strategy : "${s.capacity_provider}:${s.weight}:${s.base}"] == ["FARGATE:1:0"]
    )
    error_message = "FARGATE and FARGATE_SPOT, FARGATE the default with weight 1 (FARGATE_STRATEGY); no EC2 capacity provider (slot model, owner decision A1)."
  }

  assert {
    condition = (
      aws_cloudwatch_log_group.insights[0].name == "/aws/ecs/containerinsights/bbb-example/performance" &&
      aws_cloudwatch_log_group.insights[0].retention_in_days == 7 &&
      aws_cloudwatch_log_group.insights[0].kms_key_id == var.key_arn &&
      aws_cloudwatch_log_group.insights[0].skip_destroy == false
    )
    error_message = "The Container Insights log group exists up front: logRetentionDays, the stage key, deleted with the stage unless retainData."
  }

  assert {
    condition     = aws_service_discovery_private_dns_namespace.this[0].name == "bbb-example.internal" && aws_service_discovery_private_dns_namespace.this[0].vpc == var.vpc_id
    error_message = "A private namespace bbb-<stage>.internal in the VPC."
  }

  assert {
    condition     = output.cluster_name == "bbb-example" && output.cluster_arn == aws_ecs_cluster.this[0].arn
    error_message = "The cluster's name and ARN for the hosts and services of later layers."
  }
}

run "debug" {
  module {
    source = "./modules/cluster"
  }

  variables {
    config  = merge(run.example_config.config, { debugAccess = true })
    vpc_id  = "vpc-0mock"
    key_arn = "arn:aws:kms:eu-central-1:123456789012:key/00000000-0000-0000-0000-000000000000"
  }

  assert {
    condition = (
      aws_ecs_cluster.this[0].configuration[0].execute_command_configuration[0].kms_key_id == var.key_arn &&
      aws_ecs_cluster.this[0].configuration[0].execute_command_configuration[0].logging == "DEFAULT"
    )
    error_message = "With debugAccess, ECS Exec sessions are encrypted with the stage key and logged by default."
  }
}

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

run "retained" {
  module {
    source = "./modules/cluster"
  }

  variables {
    config  = run.retained_config.config
    vpc_id  = "vpc-0mock"
    key_arn = "arn:aws:kms:eu-central-1:123456789012:key/00000000-0000-0000-0000-000000000000"
  }

  assert {
    condition     = aws_cloudwatch_log_group.insights[0].skip_destroy && aws_cloudwatch_log_group.insights[0].retention_in_days == 30
    error_message = "With retainData, the log group stays after the teardown; its retention is logRetentionDays."
  }
}

# Landing E02 (owner-order: 2026-12-02): platform eks, planned in its preview (eks_preview). The facts of
# cdk/test/eks-cluster.test.ts, one assertion each.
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

run "eks" {
  module {
    source = "./modules/cluster"
  }

  variables {
    config                       = run.eks_config.config
    vpc_id                       = "vpc-0mock"
    key_arn                      = "arn:aws:kms:eu-central-1:123456789012:key/00000000-0000-0000-0000-000000000000"
    subnet_ids                   = ["subnet-0mocka", "subnet-0mockb"]
    control_plane_security_group = "sg-0mockcontrolplane"
    cluster_role_arn             = "arn:aws:iam::123456789012:role/bbb-eks-eks-cluster-mock"
    public_subnet_ids            = ["subnet-0mockpublica", "subnet-0mockpublicb"]
    node_security_groups         = { bbbHost = "sg-0mockbbbhost", tasks = "sg-0mocktasks" }
    applier_security_group       = "sg-0mockapplier"
  }

  assert {
    condition     = length(aws_ecs_cluster.this) == 0 && length(aws_service_discovery_private_dns_namespace.this) == 0 && length(aws_cloudwatch_log_group.insights) == 0
    error_message = "Platform eks has no ECS cluster, namespace or Container Insights log group."
  }

  assert {
    condition = (
      aws_eks_cluster.this[0].vpc_config[0].endpoint_public_access == false && aws_eks_cluster.this[0].vpc_config[0].endpoint_private_access == true &&
      aws_eks_cluster.this[0].vpc_config[0].subnet_ids == toset(var.subnet_ids) && aws_eks_cluster.this[0].vpc_config[0].security_group_ids == toset([var.control_plane_security_group]) &&
      aws_eks_cluster.this[0].access_config[0].authentication_mode == "API" && aws_eks_cluster.this[0].access_config[0].bootstrap_cluster_creator_admin_permissions == false
    )
    error_message = "The Kubernetes API has no public endpoint; access entries only, none for whoever applies."
  }

  assert {
    condition = (
      aws_eks_cluster.this[0].version == "1.37" && aws_eks_cluster.this[0].bootstrap_self_managed_addons == false &&
      aws_eks_cluster.this[0].compute_config[0].enabled && length(aws_eks_cluster.this[0].compute_config[0].node_pools) == 0 &&
      aws_eks_cluster.this[0].kubernetes_network_config[0].elastic_load_balancing[0].enabled &&
      aws_eks_cluster.this[0].storage_config[0].block_storage[0].enabled
    )
    error_message = "Auto Mode with its three parts on and none of its built-in node pools."
  }

  assert {
    condition     = aws_eks_cluster.this[0].encryption_config[0].provider[0].key_arn == var.key_arn && aws_eks_cluster.this[0].encryption_config[0].resources == toset(["secrets"])
    error_message = "The stage key encrypts the Kubernetes API data."
  }

  assert {
    condition = (
      toset(aws_eks_cluster.this[0].enabled_cluster_log_types) == toset(["api", "audit", "authenticator", "controllerManager", "scheduler"]) &&
      aws_cloudwatch_log_group.eks[0].name == "/aws/eks/bbb-eks/cluster" && aws_cloudwatch_log_group.eks[0].retention_in_days == 7 &&
      aws_cloudwatch_log_group.eks[0].kms_key_id == var.key_arn
    )
    error_message = "All five control plane logs, in a log group with the stage retention and key."
  }

  # Landing E04, finding 1 of the E02 verifier: no add-on on a cluster without nodes (the module declares none; they
  # come with E05 and E09). parity-check counts aws_eks_addon in both forms.

  assert {
    condition = (
      { for k, e in aws_eks_access_entry.this : k => e.type } == { NodeAccess = "EC2", ApplierAccess = "STANDARD", AdminAccess = "STANDARD" } &&
      aws_eks_access_entry.this["AdminAccess"].principal_arn == "arn:aws:iam::123456789012:role/Admin" &&
      { for k, p in aws_eks_access_policy_association.this : k => "${p.policy_arn}@${p.access_scope[0].type}" } == {
        NodeAccess    = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSAutoNodePolicy@cluster"
        ApplierAccess = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy@cluster"
        AdminAccess   = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy@cluster"
      }
    )
    error_message = "Access entries: the nodes, the applier, and the operators of eks.adminRoleArn."
  }

  # Landing E04, finding 7 of the E02 verifier: the node and applier roles pinned whole, so that the same change in
  # both forms cannot pass.
  assert {
    condition = (
      jsondecode(aws_iam_role.eks_node[0].assume_role_policy) == { Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }] } &&
      toset([for a in aws_iam_role_policy_attachment.eks_node : a.policy_arn]) == toset(["arn:aws:iam::aws:policy/AmazonEKSWorkerNodeMinimalPolicy", "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryPullOnly"])
    )
    error_message = "The node role: EC2 trust, the minimal node policy and ECR pulls, nothing else."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role.eks_applier[0].assume_role_policy) == { Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole", Condition = { StringEquals = { "aws:SourceAccount" = "123456789012" } } }] } &&
      jsondecode(aws_iam_role_policy.eks_applier[0].policy).Statement == [
        { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.k8s_apply[0].arn}:*" },
        { Effect = "Allow", Action = ["kms:Decrypt", "kms:GenerateDataKey"], Resource = var.key_arn, Condition = { StringEquals = { "kms:ViaService" = "logs.eu-central-1.amazonaws.com" } } },
        { Effect = "Allow", Action = ["ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:DeleteNetworkInterface", "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"], Resource = "*" },
      ] &&
      aws_iam_role_policy.eks_applier[0].role == aws_iam_role.eks_applier[0].id
    )
    error_message = "The applier role: Lambda of this account only; its log stream, the stage key through CloudWatch Logs and its network interfaces, nothing else."
  }

  assert {
    condition = (
      aws_lambda_function.k8s_apply[0].handler == "index.k8sApply" && aws_lambda_function.k8s_apply[0].role == aws_iam_role.eks_applier[0].arn &&
      aws_lambda_function.k8s_apply[0].vpc_config[0].subnet_ids == toset(var.subnet_ids) && aws_lambda_function.k8s_apply[0].vpc_config[0].security_group_ids == toset([var.applier_security_group]) &&
      aws_lambda_function.k8s_apply[0].reserved_concurrent_executions == 1 && aws_lambda_function_event_invoke_config.k8s_apply[0].maximum_retry_attempts == 0 &&
      aws_cloudwatch_log_group.k8s_apply[0].name == "/bbb/eks/k8s-apply-helper" && aws_cloudwatch_log_group.k8s_apply[0].kms_key_id == var.key_arn &&
      aws_lambda_invocation.k8s_apply[0].lifecycle_scope == "CRUD"
    )
    error_message = "The applier: in the isolated subnets with its own group, one call at a time, no retry, its own log group."
  }

  assert {
    condition = (
      [for m in jsondecode(jsondecode(aws_lambda_invocation.k8s_apply[0].input).Manifests) : "${m.kind} ${try("${m.metadata.namespace}/", "")}${m.metadata.name}"] == [
        "ConfigMap kube-system/amazon-vpc-cni", "Namespace bbb-media", "Namespace bbb-turn", "Namespace bbb-frontend", "NodeClass bbb-media", "NodeClass bbb-frontend", "NodePool bbb-g1", "NodePool frontend",
        "ClusterRole bbb-scaler-nodes", "ClusterRoleBinding bbb-scaler-nodes", "Role bbb-media/bbb-scaler", "RoleBinding bbb-media/bbb-scaler", "Role bbb-media/bbb-generation-guard",
        "RoleBinding bbb-media/bbb-generation-guard", "ValidatingAdmissionPolicy bbb-host-network", "ValidatingAdmissionPolicyBinding bbb-host-network",
        "NetworkPolicy bbb-frontend/default-deny", "NetworkPolicy bbb-frontend/dns",
      ] && jsondecode(aws_lambda_invocation.k8s_apply[0].input).ClusterName == "bbb-eks" && jsondecode(aws_lambda_invocation.k8s_apply[0].input).Region == "eu-central-1" &&
      # Landing E11: no binding of its own, and its objects go with the cluster.
      jsondecode(aws_lambda_invocation.k8s_apply[0].input).TargetGroups == "[]" && jsondecode(aws_lambda_invocation.k8s_apply[0].input).OnDelete == "keep"
    )
    error_message = "The applier gets the manifests of assets/k8s in the order of k8sManifests() (cdk/lib/k8s-manifests.ts)."
  }

  assert {
    condition = (
      [for m in jsondecode(jsondecode(aws_lambda_invocation.k8s_apply[0].input).Manifests) : m.spec if m.kind == "NodeClass"] == [
        {
          role               = aws_iam_role.eks_node[0].name, subnetSelectorTerms = [{ id = "subnet-0mockpublica" }, { id = "subnet-0mockpublicb" }], securityGroupSelectorTerms = [{ id = "sg-0mockbbbhost" }],
          snatPolicy         = "Disabled",
          advancedNetworking = { associatePublicIPAddress = true }, ephemeralStorage = { size = "130Gi", kmsKeyID = var.key_arn }
        },
        {
          role               = aws_iam_role.eks_node[0].name, subnetSelectorTerms = [{ id = "subnet-0mockpublica" }, { id = "subnet-0mockpublicb" }], securityGroupSelectorTerms = [{ id = "sg-0mocktasks" }],
          advancedNetworking = { associatePublicIPAddress = true }, ephemeralStorage = { size = "50Gi", kmsKeyID = var.key_arn }
        },
      ]
    )
    error_message = "NodeClasses: the node role, the public subnets, the hosts' or the tasks' group, a public IPv4 and the stage key; no tags (spike E00, F-1); bbb-media with snatPolicy Disabled, because config/valid/eks.json has TURN hosts (landing F15)."
  }

  assert {
    condition = (
      [for m in jsondecode(jsondecode(aws_lambda_invocation.k8s_apply[0].input).Manifests) : [m.spec.template.spec.expireAfter, m.spec.template.spec.terminationGracePeriod, m.spec.template.spec.requirements[0].values, try(m.spec.template.spec.taints, []), m.spec.disruption, try(m.spec.limits, null)] if m.kind == "NodePool"] == [
        ["360h", "144h", ["c6a.2xlarge"], [{ key = "bbb-generation", value = "g1", effect = "NoSchedule" }], { consolidationPolicy = "WhenEmpty", consolidateAfter = "60s", budgets = [{ nodes = "0", reasons = ["Drifted", "Underutilized"] }, { nodes = "100%", reasons = ["Empty"] }] }, { nodes = "4" }],
        ["360h", "1h", ["c6a.large", "m6a.large"], [], { consolidationPolicy = "WhenEmptyOrUnderutilized", consolidateAfter = "300s", budgets = [{ nodes = "1" }] }, null],
      ]
    )
    error_message = "NodePools: bbb-g1 with eks.nodeMaxAgeHours, eks.forcedDrainHours and no drift or consolidation of a host with a meeting; frontend with eks.frontendInstanceTypes."
  }
}

# Landing F17 (F16-verify N3, mutant V11): config/valid/eks.json has eks.forcedDrainHours 72, where 2 x 72 and 72 + 72
# agree; eks-edges.json (480 and 12) pins the factor: 24h, and 480 + 24 = 504 at the admission limit
# (cdk/test/eks-cluster.test.ts, the same values).
run "eks_edges_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name        = "eks-edges"
    config_dir  = "../config/valid"
    eks_preview = true
  }
}

run "eks_edges" {
  module {
    source = "./modules/cluster"
  }

  variables {
    config                       = run.eks_edges_config.config
    vpc_id                       = "vpc-0mock"
    key_arn                      = "arn:aws:kms:eu-central-1:123456789012:key/00000000-0000-0000-0000-000000000000"
    subnet_ids                   = ["subnet-0mocka", "subnet-0mockb"]
    control_plane_security_group = "sg-0mockcontrolplane"
    cluster_role_arn             = "arn:aws:iam::123456789012:role/bbb-eks-edges-eks-cluster-mock"
    public_subnet_ids            = ["subnet-0mockpublica", "subnet-0mockpublicb"]
    node_security_groups         = { bbbHost = "sg-0mockbbbhost", tasks = "sg-0mocktasks" }
    applier_security_group       = "sg-0mockapplier"
  }

  assert {
    condition     = [for m in jsondecode(jsondecode(aws_lambda_invocation.k8s_apply[0].input).Manifests) : [m.metadata.name, m.spec.template.spec.expireAfter, m.spec.template.spec.terminationGracePeriod] if m.kind == "NodePool"] == [["bbb-g1", "480h", "24h"], ["frontend", "480h", "1h"]]
    error_message = "NodePools of config/valid/eks-edges.json: bbb-g1 with terminationGracePeriod twice eks.forcedDrainHours (12 -> 24h), the sum at 504; frontend 1h."
  }
}

# Landing F15 (stage proof PE2e, finding F1): without TURN hosts there is no Secrets Manager endpoint, so bbb-media
# keeps snatPolicy Random (the value the API stores when the field is absent): its Secrets Store provider needs SNAT.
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

run "eks_no_turn" {
  module {
    source = "./modules/cluster"
  }

  variables {
    config                       = run.eks_no_turn_config.config
    vpc_id                       = "vpc-0mock"
    key_arn                      = "arn:aws:kms:eu-central-1:123456789012:key/00000000-0000-0000-0000-000000000000"
    subnet_ids                   = ["subnet-0mocka", "subnet-0mockb"]
    control_plane_security_group = "sg-0mockcontrolplane"
    cluster_role_arn             = "arn:aws:iam::123456789012:role/bbb-eks-eks-cluster-mock"
    public_subnet_ids            = ["subnet-0mockpublica", "subnet-0mockpublicb"]
    node_security_groups         = { bbbHost = "sg-0mockbbbhost", tasks = "sg-0mocktasks" }
    applier_security_group       = "sg-0mockapplier"
  }

  assert {
    condition     = [for m in jsondecode(jsondecode(aws_lambda_invocation.k8s_apply[0].input).Manifests) : [m.metadata.name, try(m.spec.snatPolicy, null)] if m.kind == "NodeClass"] == [["bbb-media", "Random"], ["bbb-frontend", null]]
    error_message = "Without TURN hosts the NodeClass bbb-media keeps snatPolicy Random, bbb-frontend sets none (landing F15)."
  }
}
