# owner-order: 2026-12-02 (EKS landing plan E06b)
# terraform test, offline: the Media layer of platform eks (modules/media slots.tf, presentation.tf, eks.tf and
# modules/media/k8s-slots) with the mock AWS provider, on the outputs of modules network, data and registry applied
# before it with config/valid/eks.json and the EKS cluster given as values. The facts of the Media block of
# cdk/test/k8s-slots.test.ts on the Terraform side; tools/parity-check.mjs compares the planned layer with the CDK app.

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
  listeners = {
    public   = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/bbb-eks/0000000000000001/0000000000000001"
    internal = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/bbb-eks-internal/0000000000000002/0000000000000002"
  }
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
    network            = run.eks_network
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
    network        = run.eks_network
    data           = run.eks_data
    registry       = { images = run.eks_registry.images, repository_arns = run.eks_registry.repository_arns, pull = run.eks_registry.pull }
    cluster        = { cluster_name = null, cluster_arn = null, eks = var.eks_cluster }
    generations    = run.eks_config.generations
    upstream_files = var.upstream_files
    listeners      = var.listeners
  }

  # No host, ECS task or service, office conversion or recording worker on eks yet; TURN without its hosts.
  assert {
    condition = (
      length(aws_launch_template.slot) == 0 && length(aws_autoscaling_group.slot) == 0 && length(aws_autoscaling_lifecycle_hook.slot) == 0 &&
      length(aws_ecs_task_definition.slot) == 0 && length(aws_ecs_service.slot) == 0 && length(aws_iam_role.slot_instance) == 0 &&
      length(aws_iam_role.slot_execution) == 0 && length(aws_iam_role.slot_task) == 0 && length(aws_cloudwatch_log_group.slot) == 0 &&
      length(aws_launch_template.turn) == 0 && length(aws_autoscaling_group.turn) == 0 && length(aws_ecs_service.turn) == 0 &&
      length(aws_ecs_service.collabora) == 0 && length(aws_ecs_task_definition.recording_worker) == 0
    )
    error_message = "With platform eks the Media module builds no ECS host, task or service, no TURN host, and no office conversion or recording worker yet."
  }

  # The generation guard of platform eks (landing E06c): handler generationGuardEks, its role may invoke the guard's own
  # kube function only (no Auto Scaling right); the input names every slot and that function, no hook.
  assert {
    condition = (
      aws_lambda_function.guard[0].handler == "index.generationGuardEks" && aws_lambda_function.guard[0].reserved_concurrent_executions == 1 &&
      length(aws_lambda_function.guard[0].vpc_config) == 0 &&
      [for st in jsondecode(aws_iam_role_policy.guard[0].policy).Statement : st.Action] == [["logs:CreateLogStream", "logs:PutLogEvents"], "lambda:InvokeFunction", ["kms:Decrypt", "kms:GenerateDataKey"]] &&
      jsondecode(aws_iam_role_policy.guard[0].policy).Statement[1].Resource == aws_lambda_function.guard_kube[0].arn &&
      jsondecode(aws_lambda_invocation.guard[0].input) == { Project = "scalable-bigbluebutton", Stage = "eks", Slots = ["g1-1", "g1-2", "g1-3"], KubeFunction = "bbb-eks-generation-guard-kube" } &&
      aws_lambda_invocation.guard[0].lifecycle_scope == "CRUD"
    )
    error_message = "With platform eks the guard runs index.generationGuardEks, may invoke only its kube function, and lists every slot and that function."
  }

  # Its kube function: KUBE_CALLS guard (read only), in the isolated subnets with the applier's group, its access entry
  # with the Kubernetes group bbb-generation-guard and no access policy; its role has its log stream, the log key and its
  # network interfaces only.
  assert {
    condition = (
      aws_lambda_function.guard_kube[0].handler == "index.kube" && aws_lambda_function.guard_kube[0].environment[0].variables.KUBE_CALLS == "guard" &&
      aws_lambda_function.guard_kube[0].environment[0].variables.CLUSTER_NAME == "bbb-eks" &&
      aws_lambda_function.guard_kube[0].environment[0].variables.CLUSTER_ENDPOINT == var.eks_cluster.endpoint &&
      aws_lambda_function.guard_kube[0].environment[0].variables.CLUSTER_CA == var.eks_cluster.ca_data &&
      sort(aws_lambda_function.guard_kube[0].vpc_config[0].subnet_ids) == sort(run.eks_network.isolated_subnet_ids) &&
      aws_lambda_function.guard_kube[0].vpc_config[0].security_group_ids == toset([run.eks_network.security_group_ids["eksApplier"]]) &&
      aws_eks_access_entry.guard_kube[0].kubernetes_groups == toset(["bbb-generation-guard"]) && aws_eks_access_entry.guard_kube[0].type == "STANDARD" &&
      aws_eks_access_entry.guard_kube[0].principal_arn == aws_iam_role.guard_kube[0].arn && aws_eks_access_entry.guard_kube[0].cluster_name == "bbb-eks" &&
      [for st in jsondecode(aws_iam_role_policy.guard_kube[0].policy).Statement : st.Resource == "*" ? "*" : "own"] == ["own", "own", "*"] &&
      startswith(jsondecode(aws_iam_role_policy.guard_kube[0].policy).Statement[2].Action[0], "ec2:") &&
      alltrue([for a in jsondecode(aws_iam_role_policy.guard_kube[0].policy).Statement[2].Action : startswith(a, "ec2:") && strcontains(a, "NetworkInterface") || a == "ec2:DescribeSubnets" || strcontains(a, "PrivateIpAddresses")])
    )
    error_message = "The guard's kube function reads with KUBE_CALLS guard from the isolated subnets with the applier's group; its access entry has the group bbb-generation-guard and no policy; its role has logs, the log key and ENIs only."
  }

  # TURN of platform eks (landing E08, turn-eks.tf), as the CDK Media stack of eks creates EksTurnService: the NLB of
  # ECS with two ip target groups, the Pod Identity of coturn and one applier call with the 9 TURN objects.
  assert {
    condition = (
      length(aws_lb.turn) == 1 && length(aws_lb_target_group.turn) == 2 && alltrue([for g in aws_lb_target_group.turn : g.target_type == "ip"]) &&
      length(aws_eks_pod_identity_association.turn) == 1 && aws_eks_pod_identity_association.turn[0].namespace == "bbb-turn" &&
      aws_eks_pod_identity_association.turn[0].service_account == "coturn" && length(aws_lambda_invocation.turn_k8s_apply) == 1 &&
      aws_lambda_invocation.turn_k8s_apply[0].function_name == "bbb-eks-k8s-apply" &&
      length(jsondecode(jsondecode(aws_lambda_invocation.turn_k8s_apply[0].input).Manifests)) == 9
    )
    error_message = "With platform eks the Media module builds TURN on EKS: the NLB with two ip target groups, coturn's Pod Identity and one applier call with 9 objects."
  }

  # Two target groups per slot, type ip with the cluster's tag, as on ECS otherwise; the host rule of each slot on both listeners.
  assert {
    condition = (
      length(aws_lb_target_group.slot) == 6 &&
      alltrue([for g in aws_lb_target_group.slot : g.target_type == "ip" && g.tags["eks:eks-cluster-name"] == "bbb-eks" && g.port == 8443 && g.protocol == "HTTPS" &&
      g.deregistration_delay == "30" && g.health_check[0].matcher == "200" && g.health_check[0].path == "/bigbluebutton/api"]) &&
      length(aws_lb_listener_rule.slot) == 6 &&
      { for k, r in aws_lb_listener_rule.slot : k => "${r.listener_arn == (endswith(k, "/public") ? var.listeners.public : var.listeners.internal)} ${r.priority} ${one(one(one(r.condition).host_header).values)}" } == {
        "g1-1/public" = "true 101 g1-1.bbb.conference.example.com", "g1-1/internal" = "true 101 g1-1.bbb.conference.example.com",
        "g1-2/public" = "true 102 g1-2.bbb.conference.example.com", "g1-2/internal" = "true 102 g1-2.bbb.conference.example.com",
        "g1-3/public" = "true 103 g1-3.bbb.conference.example.com", "g1-3/internal" = "true 103 g1-3.bbb.conference.example.com",
      }
    )
    error_message = "Two target groups per slot (ip, HTTPS 8443, deregistration 30 s, matcher 200, tagged for the cluster) and the host rule gN-k.bbb.<domain> with priority 100 x N + k on both listeners."
  }

  # Pod Identity per generation: the service account bbb-g1-slot in bbb-media, a role that reads the seven slot secrets only.
  assert {
    condition = (
      keys(aws_eks_pod_identity_association.slot) == ["g1"] && aws_eks_pod_identity_association.slot["g1"].namespace == "bbb-media" &&
      aws_eks_pod_identity_association.slot["g1"].service_account == "bbb-g1-slot" && aws_eks_pod_identity_association.slot["g1"].cluster_name == "bbb-eks" &&
      jsondecode(aws_iam_role.slot_pod["g1"].assume_role_policy).Statement == [{ Effect = "Allow", Action = ["sts:AssumeRole", "sts:TagSession"], Principal = { Service = "pods.eks.amazonaws.com" }, Condition = { StringEquals = { "aws:SourceAccount" = "123456789012" } } }] &&
      length(jsondecode(aws_iam_role_policy.slot_pod["g1"].policy).Statement) == 2 &&
      sort(jsondecode(aws_iam_role_policy.slot_pod["g1"].policy).Statement[0].Resource) == sort(concat([for k in ["bbbSharedSecret", "bbbPostgresPassword", "hasuraAdminSecret", "livekitApiSecret", "turnSharedSecret"] : run.eks_data.secret_arns[k]], [run.eks_data.livekit_keys_secret_arn, aws_secretsmanager_secret.default_presentation.arn])) &&
      jsondecode(aws_iam_role_policy.slot_pod["g1"].policy).Statement[1].Condition.StringEquals["kms:EncryptionContext:SecretARN"] == jsondecode(aws_iam_role_policy.slot_pod["g1"].policy).Statement[0].Resource &&
      jsondecode(aws_iam_role_policy.slot_pod["g1"].policy).Statement[1].Condition.StringEquals["kms:ViaService"] == "secretsmanager.eu-central-1.amazonaws.com"
    )
    error_message = "One Pod Identity per generation for bbb-<g>-slot in bbb-media; its role reads the seven slot secrets and the stage key only through Secrets Manager for them."
  }

  # One applier call per generation with the slot objects of modules/media/k8s-slots and the default presentation stored.
  assert {
    condition = (
      keys(aws_lambda_invocation.k8s_slots) == ["g1"] && aws_lambda_invocation.k8s_slots["g1"].function_name == "bbb-eks-k8s-apply" &&
      aws_lambda_invocation.k8s_slots["g1"].lifecycle_scope == "CRUD" &&
      jsondecode(jsondecode(aws_lambda_invocation.k8s_slots["g1"].input).Manifests) == module.k8s_slots["g1"].manifests &&
      length(module.k8s_slots["g1"].manifests) == 20 && aws_lambda_invocation.default_presentation.lifecycle_scope == "CRUD" &&
      # Landing E11: the generation's own target groups, exactly those its bindings name, and a delete that removes its objects.
      sort(jsondecode(jsondecode(aws_lambda_invocation.k8s_slots["g1"].input).TargetGroups)) == sort([for m in module.k8s_slots["g1"].manifests : m.spec.targetGroupARN if m.kind == "TargetGroupBinding"]) &&
      length(jsondecode(jsondecode(aws_lambda_invocation.k8s_slots["g1"].input).TargetGroups)) == 2 * length([for s, v in local.slots : s if v.generation == "g1"]) &&
      jsondecode(aws_lambda_invocation.k8s_slots["g1"].input).OnDelete == "delete"
    )
    error_message = "One applier call for g1 with its 20 slot objects; the default-presentation helper runs on eks too."
  }
}

# Landing E09 (E06b-verify mutant Y09): with recording.offHost the slots' PV bbb-g1-handoff names the Data layer's
# handoff access point (not spool), in the objects the applier gets.
run "eks_offhost_data" {
  module {
    source = "./modules/data"
  }

  variables {
    config             = merge(run.eks_config.config, { recording = { offHost = true } })
    recording_services = run.eks_config.recording_services
    network            = run.eks_network
  }
}

run "eks_offhost" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = merge(run.eks_config.config, { recording = { offHost = true } })
    network        = run.eks_network
    data           = run.eks_offhost_data
    registry       = { images = run.eks_registry.images, repository_arns = run.eks_registry.repository_arns, pull = run.eks_registry.pull }
    cluster        = { cluster_name = null, cluster_arn = null, eks = var.eks_cluster }
    generations    = run.eks_config.generations
    upstream_files = var.upstream_files
    listeners      = var.listeners
  }

  assert {
    condition = (
      run.eks_offhost_data.file_system.access_points["handoff"].id != run.eks_offhost_data.file_system.access_points["spool"].id &&
      [for m in jsondecode(jsondecode(aws_lambda_invocation.k8s_slots["g1"].input).Manifests) : m.spec.csi.volumeHandle if m.kind == "PersistentVolume" && m.metadata.name == "bbb-g1-handoff"] == ["${run.eks_offhost_data.file_system.id}::${run.eks_offhost_data.file_system.access_points["handoff"].id}"] &&
      [for m in jsondecode(jsondecode(aws_lambda_invocation.k8s_slots["g1"].input).Manifests) : m.spec.csi.volumeHandle if m.kind == "PersistentVolume" && m.metadata.name == "bbb-g1-spool"] == ["${run.eks_offhost_data.file_system.id}::${run.eks_offhost_data.file_system.access_points["spool"].id}"]
    )
    error_message = "With recording.offHost the PV bbb-g1-handoff mounts the handoff access point and bbb-g1-spool the spool access point."
  }
}

# Landing E09b (E06c-verify mutant W02): config/valid/eks-retiring.json, g2 current and g1 retiring. One applier call
# per generation, and the guard's input lists the slots of both, the case it is for (cdk/test/k8s-slots.test.ts).
# Since landing E13 with the repository's generations.lock.json, whose g2 runs the image set of g1.
run "eks_retiring_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name        = "eks-retiring"
    config_dir  = "../config/valid"
    eks_preview = true
  }
}

run "eks_retiring" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = run.eks_retiring_config.config
    network        = run.eks_network
    data           = run.eks_data
    registry       = { images = run.eks_registry.images, repository_arns = run.eks_registry.repository_arns, pull = run.eks_registry.pull }
    cluster        = { cluster_name = null, cluster_arn = null, eks = var.eks_cluster }
    generations    = run.eks_retiring_config.generations
    upstream_files = var.upstream_files
    listeners      = var.listeners
  }

  assert {
    condition = (
      run.eks_retiring_config.config.bbb.generation == "g2" && keys(aws_lambda_invocation.k8s_slots) == ["g1", "g2"] &&
      alltrue([for g in ["g1", "g2"] : alltrue([for m in jsondecode(jsondecode(aws_lambda_invocation.k8s_slots[g].input).Manifests) : !startswith(m.metadata.name, "slot-") || startswith(m.metadata.name, "slot-${g}-")])]) &&
      jsondecode(aws_lambda_invocation.guard[0].input).Slots == ["g1-1", "g1-2", "g1-3", "g2-1", "g2-2", "g2-3"]
    )
    error_message = "With g1 retiring beside g2: one applier call per generation with its own slots, and the guard's input lists the slots of both."
  }
  # Landing E12b (E11-verify mutant T01): each call names the target groups of its own generation's slots only.
  assert {
    condition = alltrue([for g in ["g1", "g2"] : sort(jsondecode(jsondecode(aws_lambda_invocation.k8s_slots[g].input).TargetGroups)) == sort(flatten([
      for k in ["1", "2", "3"] : [aws_lb_target_group.slot["${g}-${k}/public"].arn, aws_lb_target_group.slot["${g}-${k}/internal"].arn]
    ]))])
    error_message = "Each generation's applier call has the public and internal target groups of its own three slots, none of the other generation."
  }
  # Landing E15b (E14 per generation): one guard call per slot, lifecycle scope CRUD, with that slot alone and the guard's
  # kube function; its delete is the check before anything of its slot or generation goes (guard.tf, guard_slot).
  assert {
    condition = keys(aws_lambda_invocation.guard_slot) == ["g1-1", "g1-2", "g1-3", "g2-1", "g2-2", "g2-3"] && alltrue([for s, c in aws_lambda_invocation.guard_slot :
      c.function_name == aws_lambda_invocation.guard[0].function_name && c.lifecycle_scope == "CRUD" &&
      jsondecode(c.input) == {
        Project = "scalable-bigbluebutton", Stage = jsondecode(aws_lambda_invocation.guard[0].input).Stage,
        Slots   = [s], KubeFunction = aws_lambda_function.guard_kube[0].function_name
      }
    ])
    error_message = "With g1 retiring beside g2: one guard call per slot (CRUD, the guard function) listing that slot alone and the kube function."
  }
}

# Landing E13 (E10-prep M12): g1 leaves the configuration after eks_retiring. The apply destroys g1's applier call
# (lifecycle_scope CRUD: its delete with OnDelete delete removes g1's objects, cdk/test/k8s-slots.test.ts), its Pod
# Identity and target groups. The guard, which depends on the calls, is updated only after those destroys (measured with
# Terraform 1.17.2 in landing E14); the guard_slot calls of g1, destroyed before all of them, are what checks first.
run "eks_g1_removed" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = merge(run.eks_retiring_config.config, { bbb = merge(run.eks_retiring_config.config.bbb, { retiring = [] }) })
    network        = run.eks_network
    data           = run.eks_data
    registry       = { images = run.eks_registry.images, repository_arns = run.eks_registry.repository_arns, pull = run.eks_registry.pull }
    cluster        = { cluster_name = null, cluster_arn = null, eks = var.eks_cluster }
    generations    = run.eks_retiring_config.generations
    upstream_files = var.upstream_files
    listeners      = var.listeners
  }

  assert {
    condition = (
      keys(aws_lambda_invocation.k8s_slots) == ["g2"] && keys(aws_eks_pod_identity_association.slot) == ["g2"] && keys(aws_iam_role.slot_pod) == ["g2"] &&
      length([for k in keys(aws_lb_target_group.slot) : k if startswith(k, "g1-")]) == 0 &&
      jsondecode(aws_lambda_invocation.guard[0].input).Slots == ["g2-1", "g2-2", "g2-3"] && keys(aws_lambda_invocation.guard_slot) == ["g2-1", "g2-2", "g2-3"]
    )
    error_message = "With g1 removed: only g2's applier call, Pod Identity, target groups and slot guard calls remain, and the guard lists the slots of g2 alone."
  }
}

# Landing E15b: bbb.maxHosts 3 -> 2 after eks_g1_removed. The apply destroys g2-3's host rules and target groups; its
# guard_slot call is destroyed before them (measured with Terraform 1.17.2), so its delete is the check.
run "eks_max_hosts_lowered" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = merge(run.eks_retiring_config.config, { bbb = merge(run.eks_retiring_config.config.bbb, { retiring = [], maxHosts = 2 }) })
    network        = run.eks_network
    data           = run.eks_data
    registry       = { images = run.eks_registry.images, repository_arns = run.eks_registry.repository_arns, pull = run.eks_registry.pull }
    cluster        = { cluster_name = null, cluster_arn = null, eks = var.eks_cluster }
    generations    = run.eks_retiring_config.generations
    upstream_files = var.upstream_files
    listeners      = var.listeners
  }

  assert {
    condition = (
      keys(aws_lambda_invocation.guard_slot) == ["g2-1", "g2-2"] && keys(aws_lb_target_group.slot) == ["g2-1/internal", "g2-1/public", "g2-2/internal", "g2-2/public"] &&
      keys(aws_lb_listener_rule.slot) == ["g2-1/internal", "g2-1/public", "g2-2/internal", "g2-2/public"] && jsondecode(aws_lambda_invocation.guard[0].input).Slots == ["g2-1", "g2-2"]
    )
    error_message = "With bbb.maxHosts 2: the slot guard calls, target groups and host rules of g2-1 and g2-2 remain."
  }
}

# The teardown time reaches every slot guard call too (E14-verify mutant G3): without it, a destroy stops at the first
# slot that runs.
run "eks_teardown" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = merge(run.eks_retiring_config.config, { bbb = merge(run.eks_retiring_config.config.bbb, { retiring = [], maxHosts = 2 }) })
    network        = run.eks_network
    data           = run.eks_data
    registry       = { images = run.eks_registry.images, repository_arns = run.eks_registry.repository_arns, pull = run.eks_registry.pull }
    cluster        = { cluster_name = null, cluster_arn = null, eks = var.eks_cluster }
    generations    = run.eks_retiring_config.generations
    upstream_files = var.upstream_files
    listeners      = var.listeners
    teardown_until = "2026-12-04T18:00:00Z"
  }

  assert {
    condition = alltrue([for s, c in aws_lambda_invocation.guard_slot : jsondecode(c.input) == {
      Project      = "scalable-bigbluebutton", Stage = jsondecode(aws_lambda_invocation.guard[0].input).Stage, Slots = [s],
      KubeFunction = aws_lambda_function.guard_kube[0].function_name, TeardownUntil = "2026-12-04T18:00:00Z"
    }]) && length(aws_lambda_invocation.guard_slot) == 2 && jsondecode(aws_lambda_invocation.guard[0].input).TeardownUntil == "2026-12-04T18:00:00Z"
    error_message = "teardown_until reaches the guard and every slot guard call as TeardownUntil."
  }
}

