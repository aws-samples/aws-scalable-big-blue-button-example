# owner-order: 2026-12-02 (EKS landing plan E08)
# terraform test, offline: TURN of platform eks (turn.tf, turn-eks.tf, modules/media/k8s-turn) on modules/media with the
# mock AWS provider, on the outputs of modules network, data and registry applied before it with config/valid/eks.json.
# The facts of cdk/test/turn-eks.test.ts on the Terraform side; tools/parity-check.mjs compares the filled objects with
# the CDK app's. The EKS cluster is given here as values; tests/media-eks.tftest.hcl plans the same through the root
# module's eks preview.

mock_provider "aws" {
  source = "./tests/mocks"
}

variables {
  upstream_files = { "scalelite-post-publish" = "# scalelite_post_publish.rb of the terraform tests\n" }
  eks_cluster = {
    cluster_name     = "bbb-eks"
    endpoint         = "https://0123456789ABCDEF.gr7.eu-central-1.eks.amazonaws.com"
    ca_data          = "Q0EgZGF0YQ=="
    node_role_arn    = "arn:aws:iam::123456789012:role/bbb-eks-eks-node-0001"
    applier_function = "bbb-eks-k8s-apply"
  }
}

override_resource {
  target = aws_lb_target_group.turn["tcp"]
  values = { arn = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/mock-turn-tcp/0000000000000001" }
}

override_resource {
  target = aws_lb_target_group.turn["udp"]
  values = { arn = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/mock-turn-udp/0000000000000002" }
}

override_resource {
  target = aws_iam_role.turn_pod[0]
  values = { arn = "arn:aws:iam::123456789012:role/mock-turn-pod", name = "mock-turn-pod" }
}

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
}

run "eks_data" {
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
}

run "eks_registry" {
  module {
    source = "./modules/registry"
  }

  variables {
    config = run.eks_config.config
    images = run.eks_config.images.by_key
    tags   = run.eks_config.tags
  }
}

run "eks" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = run.eks_config.config
    network        = { vpc_id = run.eks_network.vpc_id, public_subnet_ids = run.eks_network.public_subnet_ids, security_group_ids = run.eks_network.security_group_ids, ports = run.eks_network.ports }
    data           = run.eks_data
    generations    = run.eks_config.generations
    upstream_files = var.upstream_files
    registry       = { images = run.eks_registry.images, repository_arns = run.eks_registry.repository_arns, pull = run.eks_registry.pull }
    cluster        = { cluster_name = "bbb-eks", cluster_arn = "arn:aws:eks:eu-central-1:123456789012:cluster/bbb-eks", eks = var.eks_cluster }
  }

  # No TURN host, launch template, Auto Scaling group, ECS task or their roles: the nodes are Auto Mode's.
  assert {
    condition = (
      length(aws_launch_template.turn) + length(aws_autoscaling_group.turn) + length(aws_ecs_service.turn) + length(aws_ecs_task_definition.turn) +
      length(aws_iam_role.turn_instance) + length(aws_iam_instance_profile.turn) + length(aws_iam_role.turn_execution) + length(aws_iam_role.turn_task) +
      length(aws_cloudwatch_log_group.turn) == 0
    )
    error_message = "Platform eks has no TURN hosts of its own and no coturn ECS service."
  }

  # The NLB, its listeners and certificate as on ECS.
  assert {
    condition = (
      aws_lb.turn[0].load_balancer_type == "network" && aws_lb.turn[0].internal == false &&
      aws_lb.turn[0].security_groups == toset([run.eks_network.security_group_ids["turnLoadBalancer"]]) &&
      aws_lb_listener.turn_tls[0].port == 443 && aws_lb_listener.turn_tls[0].protocol == "TLS" &&
      aws_lb_listener.turn_udp[0].port == 3478 && aws_lb_listener.turn_udp[0].protocol == "UDP"
    )
    error_message = "The TURN NLB of platform eks is that of platform ecs: TLS 443 and UDP 3478, the TURN load balancer group only."
  }

  # Target groups of type ip, tagged for the cluster; the client's address kept on TCP; health and drain as on ECS.
  assert {
    condition = alltrue([for k, g in aws_lb_target_group.turn : (
      g.target_type == "ip" && g.port == 3478 && g.deregistration_delay == "300" && g.tags["eks:eks-cluster-name"] == "bbb-eks" && g.tags["bbb:role"] == "turn" &&
      g.health_check[0].protocol == "TCP" && g.health_check[0].port == "3478" && g.health_check[0].interval == 10 &&
      g.health_check[0].healthy_threshold == 2 && g.health_check[0].unhealthy_threshold == 2
    )]) && aws_lb_target_group.turn["tcp"].preserve_client_ip == "true"
    error_message = "Both TURN target groups are of type ip with the tag eks:eks-cluster-name, TCP keeps the client's address."
  }

  # Pod Identity: the pods of this account, exactly the TURN secret.
  assert {
    condition = (
      jsondecode(aws_iam_role.turn_pod[0].assume_role_policy).Statement == [{
        Effect    = "Allow", Action = ["sts:AssumeRole", "sts:TagSession"], Principal = { Service = "pods.eks.amazonaws.com" },
        Condition = { StringEquals = { "aws:SourceAccount" = "123456789012" } }
      }] &&
      jsondecode(aws_iam_role_policy.turn_pod[0].policy).Statement == [
        { Effect = "Allow", Action = ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"], Resource = run.eks_data.secret_arns["turnSharedSecret"] },
        {
          Effect    = "Allow", Action = "kms:Decrypt", Resource = run.eks_data.key_arn,
          Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.eu-central-1.amazonaws.com", "kms:EncryptionContext:SecretARN" = [run.eks_data.secret_arns["turnSharedSecret"]] } }
        },
      ] &&
      aws_eks_pod_identity_association.turn[0].cluster_name == "bbb-eks" && aws_eks_pod_identity_association.turn[0].namespace == "bbb-turn" &&
      aws_eks_pod_identity_association.turn[0].service_account == "coturn" && aws_eks_pod_identity_association.turn[0].role_arn == aws_iam_role.turn_pod[0].arn
    )
    error_message = "The coturn pods' role trusts the Pod Identity agent of this account and reads the TURN secret alone."
  }

  # One applier call with the helper's contract and the objects of modules/media/k8s-turn.
  assert {
    condition = (
      aws_lambda_invocation.turn_k8s_apply[0].function_name == "bbb-eks-k8s-apply" &&
      keys(jsondecode(aws_lambda_invocation.turn_k8s_apply[0].input)) == ["CaData", "ClusterName", "Endpoint", "Manifests", "OnDelete", "Region", "TargetGroups"] &&
      # Landing E11: the two TURN target groups are the only ones its bindings may fill. Landing E12a: OnDelete delete,
      # so turn.hosts 0 and a destroy remove the TURN objects, as for a generation. Landing T15 (E12a verifier mutant
      # T01): lifecycle_scope CRUD, without it a destroy makes no call.
      jsondecode(jsondecode(aws_lambda_invocation.turn_k8s_apply[0].input).TargetGroups) == [aws_lb_target_group.turn["tcp"].arn, aws_lb_target_group.turn["udp"].arn] &&
      jsondecode(aws_lambda_invocation.turn_k8s_apply[0].input).OnDelete == "delete" &&
      aws_lambda_invocation.turn_k8s_apply[0].lifecycle_scope == "CRUD" &&
      jsondecode(jsondecode(aws_lambda_invocation.turn_k8s_apply[0].input).Manifests) == module.turn_k8s[0].manifests
    )
    error_message = "The applier gets the TURN objects with the cluster's name, region, endpoint and CA."
  }

  assert {
    condition = [for o in module.turn_k8s[0].manifests : "${o.kind} ${try(o.metadata.namespace, "")}/${o.metadata.name}"] == [
      "NodeClass /bbb-turn", "NodePool /turn", "ServiceAccount bbb-turn/coturn", "SecretProviderClass bbb-turn/coturn",
      "Service bbb-turn/coturn", "PodDisruptionBudget bbb-turn/coturn", "Deployment bbb-turn/coturn",
      "TargetGroupBinding bbb-turn/coturn-tcp", "TargetGroupBinding bbb-turn/coturn-udp",
    ]
    error_message = "The TURN objects or their order differ from turnManifests() of cdk/lib/turn-service.ts."
  }

  # Landing F7: the scaler's own-hosts list takes the TURN nodes by the NodePool label TURN_ROLE of
  # automation/src/prefix-list.ts (read from that source here); coturn runs in that NodePool.
  assert {
    condition = try(
      one([for o in module.turn_k8s[0].manifests : o if o.kind == "Deployment"]).spec.template.spec.nodeSelector["karpenter.sh/nodepool"] == regex("TURN_ROLE = '([^']+)'", file("../automation/src/prefix-list.ts"))[0] &&
      one([for o in module.turn_k8s[0].manifests : o if o.kind == "NodePool"]).metadata.name == regex("TURN_ROLE = '([^']+)'", file("../automation/src/prefix-list.ts"))[0],
      false,
    )
    error_message = "coturn does not run in the NodePool TURN_ROLE of automation/src/prefix-list.ts: the scaler would leave the TURN hosts out of the own-hosts list (landing F7)."
  }

  assert {
    condition = (
      module.turn_k8s[0].manifests[0].spec.securityGroupSelectorTerms == [{ id = run.eks_network.security_group_ids["turnHost"] }] &&
      length(run.eks_network.public_subnet_ids) == 2 &&
      module.turn_k8s[0].manifests[0].spec.subnetSelectorTerms == [for s in run.eks_network.public_subnet_ids : { id = s }] &&
      module.turn_k8s[0].manifests[0].spec.role == "bbb-eks-eks-node-0001" && module.turn_k8s[0].manifests[0].spec.advancedNetworking.associatePublicIPAddress &&
      # Landing F13 (PE2d-F3, F9): no SNAT on the TURN nodes, set in the manifest so that the applier owns the field.
      module.turn_k8s[0].manifests[0].spec.snatPolicy == "Disabled" &&
      module.turn_k8s[0].manifests[1].spec.replicas == 2 && module.turn_k8s[0].manifests[1].spec.limits.nodes == "3" &&
      module.turn_k8s[0].manifests[1].spec.template.spec.requirements[0].values == ["t3a.medium"] &&
      module.turn_k8s[0].manifests[1].spec.disruption.budgets == [{ nodes = "0", reasons = ["Drifted"] }]
    )
    error_message = "NodeClass bbb-turn takes both public subnets, the TURN host group alone, a public IPv4 and snatPolicy Disabled; NodePool turn keeps turn.hosts nodes of turn.instanceType and is not replaced for drift."
  }

  # coturn gets the entry point and arguments of the ECS task (the same locals) and the secret only by name.
  assert {
    condition = (
      module.turn_k8s[0].manifests[6].spec.template.spec.containers[0].command == local.coturn_entry_point &&
      module.turn_k8s[0].manifests[6].spec.template.spec.containers[0].args == local.coturn_arguments &&
      contains(local.coturn_arguments, "--static-auth-secret=$TURN_SECRET") &&
      module.turn_k8s[0].manifests[6].spec.template.spec.hostNetwork && module.turn_k8s[0].manifests[6].spec.replicas == 2 &&
      try(module.turn_k8s[0].manifests[6].spec.template.spec.enableServiceLinks, null) == false &&
      length([for o in module.turn_k8s[0].manifests : o if strcontains(jsonencode(o), run.eks_data.secret_arns["turnSharedSecret"])]) == 1 &&
      module.turn_k8s[0].manifests[3].kind == "SecretProviderClass" && strcontains(jsonencode(module.turn_k8s[0].manifests[3]), run.eks_data.secret_arns["turnSharedSecret"])
    )
    error_message = "coturn runs the ECS task's entry point and arguments in the host network without service links (landing F5); the TURN secret's ARN is in the SecretProviderClass only."
  }

  assert {
    condition = (
      module.turn_k8s[0].manifests[7].spec == { serviceRef = { name = "coturn", port = "turn-tcp" }, targetGroupARN = aws_lb_target_group.turn["tcp"].arn, targetType = "ip" } &&
      module.turn_k8s[0].manifests[8].spec == { serviceRef = { name = "coturn", port = "turn-udp" }, targetGroupARN = aws_lb_target_group.turn["udp"].arn, targetType = "ip" }
    )
    error_message = "Each binding fills its target group from its port of the Service coturn, as type ip."
  }
}

# Landing E09 (E08m-verify mutant T22): turn.hosts 0 on eks builds no TURN at all, no NLB, no coturn objects, no
# Pod Identity, no output turn; tools/parity-check.mjs compares the same with the variant eks-no-turn.
run "eks_no_turn" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = merge(run.eks_config.config, { turn = merge(run.eks_config.config.turn, { hosts = 0 }) })
    network        = { vpc_id = run.eks_network.vpc_id, public_subnet_ids = run.eks_network.public_subnet_ids, security_group_ids = run.eks_network.security_group_ids, ports = run.eks_network.ports }
    data           = run.eks_data
    generations    = run.eks_config.generations
    upstream_files = var.upstream_files
    registry       = { images = run.eks_registry.images, repository_arns = run.eks_registry.repository_arns, pull = run.eks_registry.pull }
    cluster        = { cluster_name = "bbb-eks", cluster_arn = "arn:aws:eks:eu-central-1:123456789012:cluster/bbb-eks", eks = var.eks_cluster }
  }

  assert {
    condition = (
      length(aws_lb.turn) == 0 && length(aws_lb_target_group.turn) == 0 && length(aws_iam_role.turn_pod) == 0 && length(aws_iam_role_policy.turn_pod) == 0 &&
      length(aws_eks_pod_identity_association.turn) == 0 && length(aws_lambda_invocation.turn_k8s_apply) == 0 && length(aws_launch_template.turn) == 0 &&
      length(aws_autoscaling_group.turn) == 0 && output.turn == null && length(aws_lambda_invocation.k8s_slots) == 1
    )
    error_message = "turn.hosts 0 on eks: no TURN resource and output turn null; the slots stay."
  }
}
