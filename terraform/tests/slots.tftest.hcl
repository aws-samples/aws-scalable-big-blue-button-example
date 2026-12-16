# terraform test, offline (owner-order: 2026-11-15): the BigBlueButton slot generations and the
# generation guard of modules/media with the mock AWS provider, applied against the mock (no AWS call), on the outputs
# of modules network, data, registry and cluster applied before it. The assertions are those of cdk/test/media.test.ts
# and cdk/test/generation-guard.test.ts; tools/parity-check.mjs compares
# the whole Media layer with the CDK template, also for two generations side by side.

mock_provider "aws" {
  source = "./tests/mocks"
}

variables {
  digest = "@sha256:[0-9a-f]{64}$"
  # Stands in for scalelite_post_publish.rb, which the root module fetches and checks (main.tf, data.http.upstream).
  upstream_files = { "scalelite-post-publish" = "# scalelite_post_publish.rb of the terraform tests\n" }
  # The mock gives an access point a random ARN, which a Lambda file system configuration refuses; the hand-off
  # function's mount (landing S1-06c) gets this one.
  handoff_arn = "arn:aws:elasticfilesystem:eu-central-1:123456789012:access-point/fsap-0000000000000000a"
  # The listeners of the Frontend layer, as two fixed ARNs.
  frontend_listeners = {
    public   = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/mock-public/0000000000000001/0000000000000001"
    internal = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/mock-internal/0000000000000002/0000000000000002"
  }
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

run "example_network" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.example_config.config
    recording_services = run.example_config.recording_services
  }
}

run "example_data" {
  module {
    source = "./modules/data"
  }

  variables {
    config             = run.example_config.config
    recording_services = run.example_config.recording_services
    network            = run.example_network
  }
}

run "example_registry" {
  module {
    source = "./modules/registry"
  }

  variables {
    config = run.example_config.config
    images = run.example_config.images.by_key
    tags   = run.example_config.tags
  }
}

run "example_cluster" {
  module {
    source = "./modules/cluster"
  }

  variables {
    config  = run.example_config.config
    vpc_id  = run.example_network.vpc_id
    key_arn = run.example_data.key_arn
  }
}

run "example" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = run.example_config.config
    network        = run.example_network
    data           = run.example_data
    registry       = run.example_registry
    cluster        = run.example_cluster
    generations    = run.example_config.generations
    upstream_files = var.upstream_files
  }

  # bbb.maxHosts slots in the one generation, the guard listing every one of them.
  assert {
    condition = (
      keys(aws_autoscaling_group.slot) == ["g1-1", "g1-2", "g1-3"] && output.slots == ["g1-1", "g1-2", "g1-3"] &&
      jsondecode(aws_lambda_invocation.guard[0].input) == { Project = "scalable-bigbluebutton", Stage = "example", Slots = ["g1-1", "g1-2", "g1-3"], HookName = "bbb-drain" } &&
      aws_lambda_invocation.guard[0].lifecycle_scope == "CRUD"
    )
    error_message = "Three slots g1-1 to g1-3 (bbb.maxHosts), all listed for the generation guard, which Terraform calls on create, update and delete."
  }

  # Landing E15b: one guard call per slot (CRUD, the guard function) with that slot alone and no termination hook (the
  # guard above drops the hooks); its delete is the check before anything of its slot or generation goes (guard_slot).
  assert {
    condition = keys(aws_lambda_invocation.guard_slot) == ["g1-1", "g1-2", "g1-3"] && alltrue([for s, c in aws_lambda_invocation.guard_slot :
      c.function_name == aws_lambda_function.guard[0].function_name && c.lifecycle_scope == "CRUD" &&
      jsondecode(c.input) == { Project = "scalable-bigbluebutton", Stage = "example", Slots = [s] }
    ])
    error_message = "One guard call per slot, CRUD, the guard function, with that slot alone and no HookName."
  }

  # 0 or 1 host, no desired capacity, the drain hook everywhere, the warm pool and
  # its warm-up hook only on the first bbb.warmPool slots, odd k in zone a and even k in zone b.
  assert {
    condition = alltrue([for s, g in aws_autoscaling_group.slot : (
      g.min_size == 0 && g.max_size == 1 && g.health_check_type == "EC2" && g.protect_from_scale_in == false &&
      contains([for h in g.initial_lifecycle_hook : "${h.name}/${h.lifecycle_transition}/${h.heartbeat_timeout}/${h.default_result}"], "bbb-drain/autoscaling:EC2_INSTANCE_TERMINATING/3600/ABANDON") &&
      g.vpc_zone_identifier == toset([run.example_network.public_subnet_ids[tonumber(split("-", s)[1]) % 2 == 1 ? 0 : 1]]) &&
      g.target_group_arns == toset([aws_lb_target_group.slot["${s}/public"].arn, aws_lb_target_group.slot["${s}/internal"].arn])
    )])
    error_message = "Each slot: 0 to 1 host in its zone, EC2 health, the drain hook, both of its target groups."
  }

  assert {
    condition = (
      [for s, g in aws_autoscaling_group.slot : s if length(g.warm_pool) == 1] == ["g1-1"] &&
      [for w in aws_autoscaling_group.slot["g1-1"].warm_pool : "${w.pool_state}/${w.min_size}/${w.max_group_prepared_capacity}"] == ["Stopped/0/1"] &&
      [for s, g in aws_autoscaling_group.slot : s if contains([for h in g.initial_lifecycle_hook : "${h.name}/${h.lifecycle_transition}/${h.heartbeat_timeout}/${h.default_result}"], "bbb-warm-up/autoscaling:EC2_INSTANCE_LAUNCHING/60/CONTINUE")] == ["g1-1"]
    )
    error_message = "One stopped instance in the warm pool and the warm-up hook on the first bbb.warmPool (1) slots only."
  }

  assert {
    condition = { for t in aws_autoscaling_group.slot["g1-2"].tag : t.key => "${t.value}/${t.propagate_at_launch}" } == {
      project = "scalable-bigbluebutton/true", stage = "example/true", owner = "example-team/true", "bbb:generation" = "g1/true", "bbb:slot" = "g1-2/true"
    }
    error_message = "A slot's instances carry project, stage, owner, bbb:generation and bbb:slot (the scaler finds them by these)."
  }

  # The host: ECS AMI resolved at launch, the BigBlueButton host group only, monitoring, 130 GiB, its generation's profile.
  assert {
    condition = alltrue([for s, t in aws_launch_template.slot : (
      t.image_id == "resolve:ssm:/aws/service/ecs/optimized-ami/amazon-linux-2023/recommended/image_id" && t.instance_type == "c6a.2xlarge" &&
      t.network_interfaces[0].security_groups == toset([run.example_network.security_group_ids["bbbHost"]]) &&
      t.monitoring[0].enabled && t.metadata_options[0].http_tokens == "required" &&
      t.block_device_mappings[0].ebs[0].volume_size == 130 && t.block_device_mappings[0].ebs[0].encrypted == "true" &&
      t.iam_instance_profile[0].arn == aws_iam_instance_profile.slot["g1"].arn &&
      aws_autoscaling_group.slot[s].launch_template[0].id == t.id
    )])
    error_message = "Every slot host: ECS AMI, bbb.instanceType, the BigBlueButton host group, IMDSv2, detailed monitoring, an encrypted 130 GiB root."
  }

  # Target groups: HTTPS to Caddy on 8443, health through nginx to bbb-web; no rule without the Frontend's listeners.
  assert {
    condition = (
      length(aws_lb_target_group.slot) == 6 && length(aws_lb_listener_rule.slot) == 0 &&
      alltrue([for g in aws_lb_target_group.slot : g.protocol == "HTTPS" && g.port == 8443 && g.health_check[0].path == "/bigbluebutton/api" && g.health_check[0].matcher == "200" && g.health_check[0].interval == 15])
    )
    error_message = "Two target groups per slot (HTTPS 8443, /bigbluebutton/api), no listener rule until the Frontend layer gives its listeners."
  }

  # Two daemon tasks per slot in host network mode, every image by digest from the set.
  assert {
    condition = alltrue([for k, t in aws_ecs_task_definition.slot : (
      t.network_mode == "host" && t.family == "bbb-example-${split("/", k)[1]}-${split("/", k)[0]}" &&
      alltrue([for c in jsondecode(t.container_definitions) : can(regex(var.digest, c.image)) && contains(values(run.example_registry.images), c.image)])
    )])
    error_message = "Every slot task in host network mode, every container image by digest from images.lock.json."
  }

  assert {
    condition = (
      [for c in jsondecode(aws_ecs_task_definition.slot["g1-1/base"].container_definitions) : c.name] == ["init-lo", "redis", "postgres", "caddy", "nginx", "livekit", "shared-notes", "export-annotations", "recordings", "webrtc-recorder"] &&
      [for c in jsondecode(aws_ecs_task_definition.slot["g1-1/meet"].container_definitions) : c.name] == ["init-lo", "wait-for-base", "bbb-web", "apps-akka", "graphql-server", "graphql-middleware", "graphql-actions", "webrtc-sfu", "default-presentation"] &&
      jsondecode(aws_ecs_task_definition.slot["g1-1/meet"].container_definitions)[2].image == run.example_registry.images["bbb-v4.0.2/bbb-web"]
    )
    error_message = "The base task holds 10 containers, the meet task 9, from the generation's host image set (bbb-v4.0.2)."
  }

  assert {
    condition = alltrue([for k, s in aws_ecs_service.slot : (
      s.scheduling_strategy == "DAEMON" && s.launch_type == "EC2" && s.cluster == run.example_cluster.cluster_arn &&
      s.placement_constraints == toset([{ type = "memberOf", expression = "attribute:bbb-slot == ${split("/", k)[0]}" }]) &&
      s.task_definition == aws_ecs_task_definition.slot[k].arn && s.deployment_minimum_healthy_percent == 0 && s.deployment_maximum_percent == 100
    )])
    error_message = "Two daemon services per slot, each placed only on the host whose bbb-slot attribute names the slot."
  }

  # Each execution role decrypts with the stage key only through Secrets Manager and only for its own secrets.
  assert {
    condition = (
      toset(one([for st in jsondecode(aws_iam_role_policy.slot_execution["g1/base"].policy).Statement : st if st.Action == "kms:Decrypt"]).Condition.StringEquals["kms:EncryptionContext:SecretARN"]) ==
      toset([run.example_data.secret_arns["bbbPostgresPassword"], run.example_data.livekit_keys_secret_arn, run.example_data.secret_arns["bbbSharedSecret"], run.example_data.secret_arns["livekitApiSecret"]]) &&
      toset(one([for st in jsondecode(aws_iam_role_policy.slot_execution["g1/meet"].policy).Statement : st if st.Action == "kms:Decrypt"]).Condition.StringEquals["kms:EncryptionContext:SecretARN"]) ==
      toset([run.example_data.secret_arns["bbbSharedSecret"], run.example_data.secret_arns["turnSharedSecret"], run.example_data.secret_arns["bbbPostgresPassword"], run.example_data.secret_arns["hasuraAdminSecret"], run.example_data.secret_arns["livekitApiSecret"], aws_secretsmanager_secret.default_presentation.arn]) &&
      alltrue([for p in aws_iam_role_policy.slot_execution : one([for st in jsondecode(p.policy).Statement : st if st.Action == "kms:Decrypt"]).Condition.StringEquals["kms:ViaService"] == "secretsmanager.eu-central-1.amazonaws.com" && one([for st in jsondecode(p.policy).Statement : st if st.Action == "kms:Decrypt"]).Resource == run.example_data.key_arn])
    )
    error_message = "kms:Decrypt per execution role: the stage key, through Secrets Manager, for exactly the secrets its containers read (B09c)."
  }

  assert {
    condition = (
      toset(one([for st in jsondecode(aws_iam_role_policy.slot_execution["g1/base"].policy).Statement : st if try(contains(st.Action, "secretsmanager:GetSecretValue"), false)]).Resource) ==
      toset([run.example_data.secret_arns["bbbPostgresPassword"], run.example_data.livekit_keys_secret_arn, run.example_data.secret_arns["bbbSharedSecret"], run.example_data.secret_arns["livekitApiSecret"]]) &&
      toset(one([for st in jsondecode(aws_iam_role_policy.slot_execution["g1/meet"].policy).Statement : st if try(contains(st.Action, "ecr:BatchGetImage"), false)]).Resource) ==
      toset([for i in ["alpine", "bbb-web", "bbb-apps-akka", "bbb-graphql-server", "bbb-graphql-middleware", "bbb-graphql-actions", "bbb-webrtc-sfu"] : run.example_registry.repository_arns["bbb-v4.0.2/${i}"]])
    )
    error_message = "Each execution role reads only its task's secrets and pulls only its task's images."
  }

  # Recording on (bbb.recording): the base task role may mount only the spool access point.
  assert {
    condition = (
      jsondecode(aws_iam_role_policy.slot_task["g1/base"].policy).Statement == [{
        Effect    = "Allow", Action = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"], Resource = run.example_data.file_system.arn
        Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = run.example_data.file_system.access_points["spool"].arn } }
      }] &&
      !contains(keys(aws_iam_role_policy.slot_task), "g1/meet") &&
      contains([for v in aws_ecs_task_definition.slot["g1-1/base"].volume : "${v.name}/${try(v.efs_volume_configuration[0].authorization_config[0].access_point_id, "")}"], "spool/${run.example_data.file_system.access_points["spool"].id}")
    )
    error_message = "With recording on, the base task mounts the spool access point with IAM, and only its task role may."
  }

  # No secret value in a task definition or the state: every secret as an ECS secret by ARN.
  assert {
    condition = alltrue([for t in aws_ecs_task_definition.slot : (
      !strcontains(t.container_definitions, "mock-token-of-terraform-tests-only") &&
      alltrue([for c in jsondecode(t.container_definitions) : alltrue([for s in coalesce(c.secrets, []) : contains(concat(values(run.example_data.secret_arns), [run.example_data.livekit_keys_secret_arn, aws_secretsmanager_secret.default_presentation.arn]), s.valueFrom)])]) &&
      alltrue([for c in jsondecode(t.container_definitions) : alltrue([for e in coalesce(c.environment, []) : !contains(concat(values(run.example_data.secret_arns), [run.example_data.livekit_keys_secret_arn]), e.value)])])
    )])
    error_message = "Secrets reach the slot containers only as ECS secrets by ARN."
  }

  # ECS returns these lists, empty, for every container, and drop with add; a container that lacks
  # one replaces its task definition on every plan after the apply, and restarts the host's tasks.
  assert {
    condition = alltrue([for t in aws_ecs_task_definition.slot : alltrue([for c in jsondecode(t.container_definitions) :
      alltrue([for f in ["environment", "mountPoints", "portMappings", "systemControls", "volumesFrom"] : can(length(c[f]))]) &&
      (try(c.linuxParameters.capabilities, null) == null || alltrue([for f in ["add", "drop"] : can(length(c.linuxParameters.capabilities[f]))]))
    ])])
    error_message = "Every slot container names environment, mountPoints, portMappings, systemControls and volumesFrom as lists, and capabilities with both add and drop."
  }

  # LiveKit takes its public IPv4 from IMDSv2 as --node-ip and asks no STUN server for it (landing RC3, finding T1);
  # tools/parity-check.mjs compares the whole script with CDK's LIVEKIT_START.
  assert {
    condition = alltrue([for k, t in aws_ecs_task_definition.slot : endswith(k, "/meet") ? true : (
      [for i in [0, 1, 3] : one([for c in jsondecode(t.container_definitions) : c if c.name == "livekit"]).entryPoint[i]] == ["/bin/sh", "-c", "livekit"] &&
      one([for c in jsondecode(t.container_definitions) : c if c.name == "livekit"]).command == ["--config", "/etc/livekit/livekit.yaml"] &&
      alltrue([for part in ["X-aws-ec2-metadata-token-ttl-seconds", "/latest/meta-data/public-ipv4", "not starting\" >&2; exit 1; fi", "exec /livekit-server --node-ip \"$ip\" \"$@\""] :
      strcontains(one([for c in jsondecode(t.container_definitions) : c if c.name == "livekit"]).entryPoint[2], part)])
    )])
    error_message = "livekit: /bin/sh -c LIVEKIT_START livekit, then --config /etc/livekit/livekit.yaml; the node IP from IMDSv2, no start without it."
  }

  # Landing F13 (stage proof PE2d, finding F10): PostgreSQL writes no statement text into its log after an error.
  assert {
    condition = alltrue([for k, t in aws_ecs_task_definition.slot : endswith(k, "/meet") ? true :
    one([for c in jsondecode(t.container_definitions) : c if c.name == "postgres"]).command == ["postgres", "-c", "listen_addresses=10.7.7.22", "-c", "log_min_error_statement=panic", "-c", "log_error_verbosity=terse"]])
    error_message = "postgres of every base task: listen_addresses 10.7.7.22 and log_min_error_statement panic (landing F13), log_error_verbosity terse (landing F16)."
  }
  # Landing F15 (stage proof PE2e, finding F2): the recordings container creates the directories rap_starter and
  # rap_caption_inbox watch before the image's entry point; bbb-web of the meet task creates them too, later.
  assert {
    condition = alltrue([for k, t in aws_ecs_task_definition.slot : endswith(k, "/meet") ? true :
    one([for c in jsondecode(t.container_definitions) : c if c.name == "recordings"]).entryPoint == ["/bin/sh", "-c", "set -e\nmkdir -p /var/bigbluebutton/recording/status/ended /var/bigbluebutton/recording/status/archived /var/bigbluebutton/recording/status/recorded /var/bigbluebutton/captions/inbox\nexec /entrypoint.sh", "recordings"]])
    error_message = "recordings of every base task: entry point mkdir -p of the four watched directories, then exec /entrypoint.sh (landing F15)."
  }

  # Landing RC4: the stage's copy of default.pdf. The meet task's one-off default-presentation (alpine, not essential,
  # read-only root, the secret, DEFAULT_PRESENTATION_START) writes the host file nginx mounts read-only as
  # /www/default.pdf; bbb-web starts after it ended (COMPLETE). tools/parity-check.mjs compares the whole script with CDK.
  assert {
    condition = alltrue([for k, t in aws_ecs_task_definition.slot : endswith(k, "/base") ? (
      contains(one([for c in jsondecode(t.container_definitions) : c if c.name == "nginx"]).mountPoints, { sourceVolume = "host-etc-bbb-nginx-default-pdf", containerPath = "/www/default.pdf", readOnly = true })
      ) : (
      one([for c in jsondecode(t.container_definitions) : c if c.name == "default-presentation"]).essential == false &&
      one([for c in jsondecode(t.container_definitions) : c if c.name == "default-presentation"]).readonlyRootFilesystem == true &&
      one([for c in jsondecode(t.container_definitions) : c if c.name == "default-presentation"]).image == jsondecode(t.container_definitions)[0].image &&
      one([for c in jsondecode(t.container_definitions) : c if c.name == "default-presentation"]).secrets == [{ name = "DEFAULT_PRESENTATION", valueFrom = aws_secretsmanager_secret.default_presentation.arn }] &&
      one([for c in jsondecode(t.container_definitions) : c if c.name == "default-presentation"]).mountPoints == [{ sourceVolume = "host-etc-bbb-nginx-default-pdf", containerPath = "/out/default.pdf", readOnly = false }] &&
      slice(one([for c in jsondecode(t.container_definitions) : c if c.name == "default-presentation"]).entryPoint, 0, 2) == ["/bin/sh", "-c"] &&
      alltrue([for part in ["base64 -d 2> /dev/null > /out/default.pdf", "c533f88668ba79bafc665a485abf9b6392ed4faf31c65c895b5d15d3b39a7b06 /out/default.pdf | sha256sum -c -s", ": > /out/default.pdf", "exit 1"] :
      strcontains(one([for c in jsondecode(t.container_definitions) : c if c.name == "default-presentation"]).entryPoint[2], part)]) &&
      contains(one([for c in jsondecode(t.container_definitions) : c if c.name == "bbb-web"]).dependsOn, { containerName = "default-presentation", condition = "COMPLETE" })
    )])
    error_message = "default-presentation writes the stored default.pdf (checked by SHA-256) into the host file nginx mounts read-only as /www/default.pdf; bbb-web starts after it ended."
  }

  # The helper that stores the copy: its input is the pin of the automation build; it reads and writes only this
  # secret, the stage key only through Secrets Manager.
  assert {
    condition = (
      jsondecode(aws_lambda_invocation.default_presentation.input) == {
        SecretId = aws_secretsmanager_secret.default_presentation.arn, Bytes = "42107", Sha256 = "c533f88668ba79bafc665a485abf9b6392ed4faf31c65c895b5d15d3b39a7b06",
        Url      = "https://raw.githubusercontent.com/bigbluebutton/bigbluebutton/f31e684f6eb30722acd09fe457fa34d8ee4d7796/bigbluebutton-config/assets/default.pdf"
      } &&
      aws_lambda_invocation.default_presentation.lifecycle_scope == "CRUD" &&
      aws_lambda_function.default_presentation.handler == "index.defaultPresentation" && aws_lambda_function.default_presentation.reserved_concurrent_executions == 1 &&
      length(aws_lambda_function.default_presentation.vpc_config) == 0 &&
      aws_secretsmanager_secret.default_presentation.kms_key_id == run.example_data.key_arn &&
      [for st in jsondecode(aws_iam_role_policy.default_presentation.policy).Statement : "${jsonencode(st.Action)} ${jsonencode(st.Resource)} ${jsonencode(try(st.Condition, null))}"] == [
        "${jsonencode(["logs:CreateLogStream", "logs:PutLogEvents"])} ${jsonencode("${aws_cloudwatch_log_group.default_presentation.arn}:*")} null",
        "${jsonencode(["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"])} ${jsonencode(aws_secretsmanager_secret.default_presentation.arn)} null",
        "${jsonencode(["kms:Decrypt", "kms:GenerateDataKey"])} ${jsonencode(run.example_data.key_arn)} ${jsonencode({ StringEquals = { "kms:ViaService" = "secretsmanager.eu-central-1.amazonaws.com" } })}",
        "${jsonencode(["kms:Decrypt", "kms:GenerateDataKey"])} ${jsonencode(run.example_data.key_arn)} ${jsonencode({ StringEquals = { "kms:ViaService" = "logs.eu-central-1.amazonaws.com" } })}",
      ]
    )
    error_message = "default-presentation helper: the pin as input (CRUD), outside the VPC, one at a time; IAM: its log group, this secret, the stage key only through Secrets Manager and CloudWatch Logs."
  }

  # The meet task starts its services only after wait-for-base (START_WAIT of bbb-slot-generation.ts) saw the base
  # task's redis and postgres on lo; the base task has no such container.
  assert {
    condition = alltrue([for k, t in aws_ecs_task_definition.slot : endswith(k, "/base") ? !contains([for c in jsondecode(t.container_definitions) : c.name], "wait-for-base") : (
      jsondecode(t.container_definitions)[1].name == "wait-for-base" &&
      jsondecode(t.container_definitions)[1].essential == false &&
      jsondecode(t.container_definitions)[1].readonlyRootFilesystem == true &&
      jsondecode(t.container_definitions)[1].image == jsondecode(t.container_definitions)[0].image &&
      jsondecode(t.container_definitions)[1].entryPoint == ["/bin/sh", "-c", join("\n", [
        "end=$(($(date +%s) + 180))",
        "until nc -z -w 1 10.7.7.5 6379 && nc -z -w 1 10.7.7.22 5432; do",
        "  if [ \"$(date +%s)\" -ge \"$end\" ]; then echo \"wait-for-base: redis or postgres of the base task not up after 180 s\" >&2; exit 1; fi",
        "  sleep 1",
        "done",
      ])] &&
      jsondecode(t.container_definitions)[1].dependsOn == [{ containerName = "init-lo", condition = "SUCCESS" }] &&
      alltrue([for c in slice(jsondecode(t.container_definitions), 2, length(jsondecode(t.container_definitions))) : contains(c.dependsOn, { containerName = "wait-for-base", condition = "SUCCESS" }) if c.name != "default-presentation"])
    )])
    error_message = "The meet task: wait-for-base second (alpine of init-lo, not essential, read-only root, START_WAIT), every service after it waits for its SUCCESS; none in the base task."
  }

  # Every container but the init container restarts in place after 60 s
  # and loses NET_RAW (LiveKit keeps SYS_NICE and SYS_RESOURCE); awslogs never blocks; nginx mounts the access-log-off
  # file at http level and in its server block.
  assert {
    condition = alltrue([for t in aws_ecs_task_definition.slot : alltrue([for i, c in jsondecode(t.container_definitions) : (
      i == 0 ? c.restartPolicy == null && c.linuxParameters.capabilities == { add = ["NET_ADMIN"], drop = ["ALL"] } :
      contains(["wait-for-base", "default-presentation"], c.name) ? c.restartPolicy == null && jsonencode(c.linuxParameters.capabilities) == jsonencode({ add = [], drop = ["ALL"] }) :
      c.restartPolicy == { enabled = true, restartAttemptPeriod = 60 } &&
      jsonencode(c.linuxParameters.capabilities) == jsonencode({ add = c.name == "livekit" ? ["SYS_NICE", "SYS_RESOURCE"] : [], drop = ["NET_RAW"] })
      ) && c.logConfiguration.options.mode == "non-blocking" && c.logConfiguration.options["max-buffer-size"] == "26214400b"
    ])])
    error_message = "Slot containers: restart policy 60 s and NET_RAW dropped on all but init-lo, wait-for-base and default-presentation (no restart, ALL dropped); awslogs non-blocking with a 25 MiB buffer."
  }

  assert {
    condition = (
      toset([for m in one([for c in jsondecode(aws_ecs_task_definition.slot["g1-1/base"].container_definitions) : c if c.name == "nginx"]).mountPoints : m.containerPath if m.sourceVolume == "host-etc-bbb-nginx-no-access-log-nginx"]) ==
      toset(["/etc/nginx/conf.d/zz-no-access-log.conf", "/etc/nginx/bbb/zz-no-access-log.nginx"]) &&
      contains([for v in aws_ecs_task_definition.slot["g1-1/base"].volume : "${v.name}=${coalesce(v.host_path, "-")}"], "host-etc-bbb-nginx-no-access-log-nginx=/etc/bbb/nginx/no-access-log.nginx")
    )
    error_message = "nginx mounts /etc/bbb/nginx/no-access-log.nginx at /etc/nginx/conf.d/zz-no-access-log.conf and /etc/nginx/bbb/zz-no-access-log.nginx."
  }

  # bbb-web: the loggers that write checksums, query strings, session tokens, callback tokens, upload authorisations,
  # meeting passwords and analytics lines at INFO run at WARN (FIX6, RC2A, RC3, RC5, E12c).
  assert {
    condition = alltrue([for k, t in aws_ecs_task_definition.slot : one([for e in one([for c in jsondecode(t.container_definitions) : c if c.name == "bbb-web"]).environment : e.value if e.name == "SPRING_APPLICATION_JSON"]) == join("", [
      "{\"logging\":{\"level\":{\"org.bigbluebutton.api.MeetingService\":\"WARN\",\"org.bigbluebutton.api.ParamsProcessorUtil\":\"WARN\",",
      "\"org.bigbluebutton.api.model.validator.GetChecksumValidator\":\"WARN\",\"org.bigbluebutton.api.model.validator.PasswordValidator\":\"WARN\",",
      "\"org.bigbluebutton.api.service.ValidationService\":\"WARN\",",
      "\"org.bigbluebutton.api.service.impl.BaseUrlRedirectValidator\":\"WARN\",\"org.bigbluebutton.presentation.DocumentConversionServiceImp\":\"WARN\",",
      "\"org.bigbluebutton.presentation.imp.PresentationFileProcessor\":\"WARN\",\"org.bigbluebutton.web.controllers.ApiController\":\"WARN\",",
      "\"org.bigbluebutton.web.services.callback.CallbackUrlService\":\"WARN\"}}}",
    ]) if endswith(k, "/meet")])
    error_message = "bbb-web: SPRING_APPLICATION_JSON sets MeetingService, ParamsProcessorUtil, GetChecksumValidator, PasswordValidator, ValidationService, BaseUrlRedirectValidator, DocumentConversionServiceImp, PresentationFileProcessor, ApiController and CallbackUrlService to WARN (landings FIX6, RC2A, RC3, RC5, E12c)."
  }

  # Landing RC2A: bbb-web may call Greenlight's private name (callbacks through the internal ALB) and no other private
  # name; its soft limit sits above the image's fixed 384 MiB heap and the 723 MiB measured on test1.
  assert {
    condition = (
      length([for c in local.host_file_content : c if strcontains(c, "\nfetchUrlAllowedLocalHosts=conference.conference.example.com\n")]) == 1 &&
      length([for c in local.host_file_content : c if strcontains(c, "fetchUrlAllowedLocalHosts=")]) == 1 &&
      alltrue([for k, t in aws_ecs_task_definition.slot : one([for c in jsondecode(t.container_definitions) : c.memoryReservation if c.name == "bbb-web"]) == 1024 if endswith(k, "/meet")])
    )
    error_message = "bbb-web.custom.properties names fetchUrlAllowedLocalHosts=conference.<domain> once; bbb-web reserves 1024 MiB."
  }

  # apps-akka: Pekko at WARNING, so its analytics actor writes no authToken, sessionToken or LiveKit token (FIX7); its
  # HTTP endpoint on its own address on lo, not on 0.0.0.0 (F8).
  assert {
    condition     = alltrue([for k, t in aws_ecs_task_definition.slot : [for e in one([for c in jsondecode(t.container_definitions) : c if c.name == "apps-akka"]).environment : "${e.name}=${e.value}"] == ["DOMAIN=${split("/", k)[0]}.bbb.conference.example.com", "JAVA_OPTS=-Dpekko.loglevel=WARNING -Dhttp.interface=10.7.7.15"] if endswith(k, "/meet")])
    error_message = "apps-akka: environment DOMAIN, then JAVA_OPTS=-Dpekko.loglevel=WARNING -Dhttp.interface=10.7.7.15."
  }

  # graphql-middleware reads our override file at FATAL (landing F15: its error lines carried the session token), export-annotations preloads the upload-token redaction (FIX9).
  assert {
    condition = alltrue(concat(
      [for k, t in aws_ecs_task_definition.slot : [for m in one([for c in jsondecode(t.container_definitions) : c if c.name == "graphql-middleware"]).mountPoints : "${one([for v in t.volume : v.host_path if v.name == m.sourceVolume])}=${m.containerPath}=${m.readOnly}"] == ["/etc/bbb/graphql-middleware/bbb-graphql-middleware.yml=/etc/bigbluebutton/bbb-graphql-middleware.yml=true"] if endswith(k, "/meet")],
      [for k, t in aws_ecs_task_definition.slot : [for m in one([for c in jsondecode(t.container_definitions) : c if c.name == "export-annotations"]).mountPoints : "${one([for v in t.volume : v.host_path if v.name == m.sourceVolume])}=${m.containerPath}=${m.readOnly}" if m.containerPath == "/etc/bbb-preload/redact-upload-token.mjs"] == ["/etc/bbb/export-annotations/redact-upload-token.mjs=/etc/bbb-preload/redact-upload-token.mjs=true"] if endswith(k, "/base")],
      [for k, t in aws_ecs_task_definition.slot : [for e in one([for c in jsondecode(t.container_definitions) : c if c.name == "export-annotations"]).environment : "${e.name}=${e.value}"] == ["NODE_OPTIONS=--import=/etc/bbb-preload/redact-upload-token.mjs"] if endswith(k, "/base")],
      [contains(split("\n", file("${path.module}/../../../assets/bbb-host/bbb-graphql-middleware.yml")), "log_level: FATAL")],
    ))
    error_message = "graphql-middleware mounts /etc/bbb/graphql-middleware/bbb-graphql-middleware.yml (log_level: FATAL) read-only at /etc/bigbluebutton/bbb-graphql-middleware.yml; export-annotations mounts redact-upload-token.mjs at /etc/bbb-preload/ and names it in NODE_OPTIONS."
  }

  # The bus (landing S1-02): Valkey 8.1 of the lock, AOF in /data on the host path /var/lib/bbb/redis, which no other
  # container mounts.
  assert {
    condition = alltrue(concat(
      [startswith(jsondecode(file("${path.module}/../../../images.lock.json")).hostImageSets["bbb-v4.0.2"].images.redis.ref, "valkey/valkey:8.1-alpine@sha256:")],
      [for k, t in aws_ecs_task_definition.slot : (
        one([for c in jsondecode(t.container_definitions) : c if c.name == "redis"]).image == "123456789012.dkr.ecr.eu-central-1.amazonaws.com/docker-hub/valkey/valkey@${split("@", jsondecode(file("${path.module}/../../../images.lock.json")).hostImageSets["bbb-v4.0.2"].images.redis.ref)[1]}" &&
        one([for c in jsondecode(t.container_definitions) : c if c.name == "redis"]).command == ["valkey-server", "--bind", "10.7.7.5", "--protected-mode", "no", "--dir", "/data", "--appendonly", "yes"] &&
        one([for c in jsondecode(t.container_definitions) : c if c.name == "redis"]).healthCheck.command == ["CMD", "valkey-cli", "-h", "10.7.7.5", "ping"] &&
        [for m in one([for c in jsondecode(t.container_definitions) : c if c.name == "redis"]).mountPoints : "${one([for v in t.volume : v.host_path if v.name == m.sourceVolume])}=${m.containerPath}=${m.readOnly}"] == ["/var/lib/bbb/redis=/data=false"]
      ) if endswith(k, "/base")],
      [for k, t in aws_ecs_task_definition.slot : join(",", [for c in jsondecode(t.container_definitions) : c.name if anytrue([for m in c.mountPoints : one([for v in t.volume : v.host_path if v.name == m.sourceVolume]) == "/var/lib/bbb/redis"])]) == (endswith(k, "/base") ? "redis" : "")],
    ))
    error_message = "The bus container redis runs valkey/valkey:8.1-alpine of the lock as valkey-server with --dir /data --appendonly yes, its health check is valkey-cli ping, and it alone mounts /var/lib/bbb/redis at /data."
  }

  # No user on the bus: the image's entry point hands /data to valkey only when it starts as root (V-S1-02, v5: with
  # user 999 the new host directory stays root-owned and Valkey stops at its append-only directory).
  assert {
    condition     = alltrue([for k, t in aws_ecs_task_definition.slot : try(one([for c in jsondecode(t.container_definitions) : c if c.name == "redis"]).user, null) == null if endswith(k, "/base")])
    error_message = "The bus container redis sets no user."
  }

  # hostMetrics absent (config/example.json): no CloudWatch agent on a slot host, no right for it.
  assert {
    condition = (
      alltrue([for s, c in local.slot_cloud_config : !strcontains(c, "cloudwatch") && endswith(c, "\n") && aws_launch_template.slot[s].user_data == base64gzip(c)]) &&
      length(aws_iam_role_policy.slot_instance_host_metrics) == 0 &&
      alltrue([for g, r in aws_iam_role.slot_instance : endswith(r.description, " (ECS agent only)")])
    )
    error_message = "Without hostMetrics no slot host boots the CloudWatch agent and its role has no host-metrics policy."
  }

  # The hooks as aws_autoscaling_lifecycle_hook resources, the same as initial_lifecycle_hook.
  assert {
    condition = (
      toset(keys(aws_autoscaling_lifecycle_hook.slot)) == toset(["g1-1/bbb-drain", "g1-1/bbb-warm-up", "g1-2/bbb-drain", "g1-3/bbb-drain"]) &&
      alltrue([for k, h in aws_autoscaling_lifecycle_hook.slot : (
        h.autoscaling_group_name == aws_autoscaling_group.slot[split("/", k)[0]].name &&
        contains([for i in aws_autoscaling_group.slot[split("/", k)[0]].initial_lifecycle_hook : "${i.name}/${i.lifecycle_transition}/${i.heartbeat_timeout}/${i.default_result}"], "${h.name}/${h.lifecycle_transition}/${h.heartbeat_timeout}/${h.default_result}")
      )]) &&
      alltrue([for s, g in aws_autoscaling_group.slot : length(g.initial_lifecycle_hook) == length([for k in keys(aws_autoscaling_lifecycle_hook.slot) : k if startswith(k, "${s}/")])])
    )
    error_message = "Each slot group's hooks exist as aws_autoscaling_lifecycle_hook resources, exactly the hooks of its initial_lifecycle_hook."
  }

  assert {
    condition = (
      aws_lambda_function.guard[0].handler == "index.generationGuard" && aws_lambda_function.guard[0].runtime == "nodejs24.x" &&
      length(aws_lambda_function.guard_kube) == 0 && length(aws_eks_access_entry.guard_kube) == 0 && length(aws_iam_role.guard_kube) == 0 &&
      aws_lambda_function.guard[0].reserved_concurrent_executions == 1 && aws_lambda_function.guard[0].source_code_hash == filebase64sha256("../automation/dist/automation.zip") &&
      jsondecode(aws_iam_role_policy.guard[0].policy).Statement[1] == { Effect = "Allow", Action = "autoscaling:DescribeAutoScalingGroups", Resource = "*" } &&
      length(jsondecode(aws_iam_role_policy.guard[0].policy).Statement) == 4 &&
      jsondecode(aws_iam_role_policy.guard[0].policy).Statement[2].Condition.StringEquals == { "aws:ResourceTag/project" = "scalable-bigbluebutton", "aws:ResourceTag/stage" = "example" } && aws_lambda_function_event_invoke_config.guard[0].maximum_retry_attempts == 0
    )
    error_message = "The guard runs the automation build's generationGuard, one call at a time, without retries; it reads Auto Scaling groups and may delete hooks only of this stage's slot groups (B09d)."
  }
}

# The Frontend's listeners given: one host rule per slot and ALB, priority 100 x generation number + k.
run "listeners" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = run.example_config.config
    network        = run.example_network
    data           = run.example_data
    registry       = run.example_registry
    cluster        = run.example_cluster
    generations    = run.example_config.generations
    upstream_files = var.upstream_files
    listeners      = var.frontend_listeners
  }

  assert {
    condition = (
      { for k, r in aws_lb_listener_rule.slot : k => "${r.listener_arn}|${r.priority}|${tolist(one(one(r.condition).host_header).values)[0]}|${one(r.action).target_group_arn == aws_lb_target_group.slot[k].arn}" } == merge([for k in [1, 2, 3] : {
        "g1-${k}/public"   = "${var.frontend_listeners.public}|${100 + k}|g1-${k}.bbb.conference.example.com|true"
        "g1-${k}/internal" = "${var.frontend_listeners.internal}|${100 + k}|g1-${k}.bbb.conference.example.com|true"
      }]...)
    )
    error_message = "gN-k.bbb.<domain> on both ALBs to the slot's own target group, priority 100 x N + k."
  }
}

# The operator's teardown time goes into the guard's input as TeardownUntil, beside the four properties of
# the contract; without it (run example) the input has only those four.
run "teardown" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = run.example_config.config
    network        = run.example_network
    data           = run.example_data
    registry       = run.example_registry
    cluster        = run.example_cluster
    generations    = run.example_config.generations
    upstream_files = var.upstream_files
    teardown_until = "2026-11-16T18:00:00Z"
  }

  assert {
    condition     = jsondecode(aws_lambda_invocation.guard[0].input) == { Project = "scalable-bigbluebutton", Stage = "example", Slots = ["g1-1", "g1-2", "g1-3"], HookName = "bbb-drain", TeardownUntil = "2026-11-16T18:00:00Z" }
    error_message = "teardown_until reaches the generation guard as TeardownUntil; nothing else in its input changes."
  }

  # Landing E15b (E14-verify mutant G3): every slot guard call gets it too, or a destroy stops at the first running slot.
  assert {
    condition     = alltrue([for s, c in aws_lambda_invocation.guard_slot : jsondecode(c.input) == { Project = "scalable-bigbluebutton", Stage = "example", Slots = [s], TeardownUntil = "2026-11-16T18:00:00Z" }]) && length(aws_lambda_invocation.guard_slot) == 3
    error_message = "teardown_until reaches every slot guard call as TeardownUntil."
  }
}

run "retiring_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name             = "retiring-higher"
    config_dir       = "../config/valid"
    generations_lock = "../config/valid/generations.lock.json"
  }
}

# Two generations side by side: g1 active and recording, g2 retiring without recording, on a
# host image set of its own (bbb-test: the same images, each reference marked, as a test stands in for a new version).
run "two_generations" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = run.retiring_config.config
    network        = run.example_network
    data           = run.example_data
    cluster        = run.example_cluster
    upstream_files = var.upstream_files
    generations    = { g1 = { images = "bbb-v4.0.2" }, g2 = { images = "bbb-test" } }
    registry = {
      images          = merge(run.example_registry.images, { for k, v in run.example_registry.images : "bbb-test/${split("/", k)[1]}" => "${v}-test" if startswith(k, "bbb-v4.0.2/") })
      repository_arns = merge(run.example_registry.repository_arns, { for k, v in run.example_registry.repository_arns : "bbb-test/${split("/", k)[1]}" => v if startswith(k, "bbb-v4.0.2/") })
      pull            = run.example_registry.pull
    }
  }

  assert {
    condition = (
      keys(aws_autoscaling_group.slot) == ["g1-1", "g1-2", "g1-3", "g2-1", "g2-2", "g2-3"] &&
      jsondecode(aws_lambda_invocation.guard[0].input).Slots == ["g1-1", "g1-2", "g1-3", "g2-1", "g2-2", "g2-3"] &&
      [for s, g in aws_autoscaling_group.slot : s if length(g.warm_pool) == 1] == ["g1-1", "g2-1"] &&
      keys(aws_iam_role.slot_instance) == ["g1", "g2"] && keys(aws_lambda_invocation.guard_slot) == ["g1-1", "g1-2", "g1-3", "g2-1", "g2-2", "g2-3"]
    )
    error_message = "bbb.maxHosts slots in each generation, the warm pool on the first slot of each, the guard listing all, a guard call per slot, one host role per generation."
  }

  assert {
    condition = (
      alltrue([for c in jsondecode(aws_ecs_task_definition.slot["g2-1/meet"].container_definitions) : endswith(c.image, "-test")]) &&
      alltrue([for c in jsondecode(aws_ecs_task_definition.slot["g1-1/meet"].container_definitions) : !endswith(c.image, "-test")])
    )
    error_message = "Each generation runs the images of its own host image set."
  }

  # Recording per generation: g1 records (bbb.recording), g2 not (its entry in bbb.retiring).
  assert {
    condition = (
      length(jsondecode(aws_ecs_task_definition.slot["g1-1/base"].container_definitions)) == 10 &&
      [for c in jsondecode(aws_ecs_task_definition.slot["g2-1/base"].container_definitions) : c.name] == ["init-lo", "redis", "postgres", "caddy", "nginx", "livekit", "shared-notes", "export-annotations"] &&
      [for e in jsondecode(aws_ecs_task_definition.slot["g2-1/meet"].container_definitions)[2].environment : e.value if e.name == "ENABLE_RECORDING"] == ["false"] &&
      [for e in jsondecode(aws_ecs_task_definition.slot["g1-1/meet"].container_definitions)[2].environment : e.value if e.name == "ENABLE_RECORDING"] == ["true"] &&
      keys(aws_iam_role_policy.slot_task) == ["g1/base"] &&
      !contains([for v in aws_ecs_task_definition.slot["g2-1/base"].volume : v.name], "spool")
    )
    error_message = "A retiring generation without recording runs neither recording container, mounts no spool and may not mount it."
  }
}

# Landing E15b: g2 leaves bbb.retiring after two_generations, then bbb.maxHosts goes from 3 to 2. Each apply destroys
# the leaving slots' groups, hooks, services, host rules and target groups (and g2's roles, policies and log groups);
# their guard_slot calls are destroyed before all of them (measured with Terraform 1.17.2), so their deletes are the
# check. Here: what remains.
run "two_generations_g2_removed" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = merge(run.retiring_config.config, { bbb = merge(run.retiring_config.config.bbb, { retiring = [] }) })
    network        = run.example_network
    data           = run.example_data
    cluster        = run.example_cluster
    upstream_files = var.upstream_files
    listeners      = var.frontend_listeners
    generations    = { g1 = { images = "bbb-v4.0.2" }, g2 = { images = "bbb-test" } }
    registry = {
      images          = merge(run.example_registry.images, { for k, v in run.example_registry.images : "bbb-test/${split("/", k)[1]}" => "${v}-test" if startswith(k, "bbb-v4.0.2/") })
      repository_arns = merge(run.example_registry.repository_arns, { for k, v in run.example_registry.repository_arns : "bbb-test/${split("/", k)[1]}" => v if startswith(k, "bbb-v4.0.2/") })
      pull            = run.example_registry.pull
    }
  }

  assert {
    condition = (
      keys(aws_lambda_invocation.guard_slot) == ["g1-1", "g1-2", "g1-3"] && keys(aws_autoscaling_group.slot) == ["g1-1", "g1-2", "g1-3"] &&
      keys(aws_iam_role.slot_instance) == ["g1"] && length([for k in keys(aws_lb_listener_rule.slot) : k if startswith(k, "g2-")]) == 0
    )
    error_message = "With g2 removed: only g1's slots, their guard calls and g1's host role remain."
  }
}

run "max_hosts_lowered" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = merge(run.retiring_config.config, { bbb = merge(run.retiring_config.config.bbb, { retiring = [], maxHosts = 2 }) })
    network        = run.example_network
    data           = run.example_data
    cluster        = run.example_cluster
    upstream_files = var.upstream_files
    listeners      = var.frontend_listeners
    generations    = { g1 = { images = "bbb-v4.0.2" }, g2 = { images = "bbb-test" } }
    registry = {
      images          = merge(run.example_registry.images, { for k, v in run.example_registry.images : "bbb-test/${split("/", k)[1]}" => "${v}-test" if startswith(k, "bbb-v4.0.2/") })
      repository_arns = merge(run.example_registry.repository_arns, { for k, v in run.example_registry.repository_arns : "bbb-test/${split("/", k)[1]}" => v if startswith(k, "bbb-v4.0.2/") })
      pull            = run.example_registry.pull
    }
  }

  assert {
    condition = (
      keys(aws_lambda_invocation.guard_slot) == ["g1-1", "g1-2"] && keys(aws_autoscaling_group.slot) == ["g1-1", "g1-2"] &&
      keys(aws_lb_listener_rule.slot) == ["g1-1/internal", "g1-1/public", "g1-2/internal", "g1-2/public"] && jsondecode(aws_lambda_invocation.guard[0].input).Slots == ["g1-1", "g1-2"]
    )
    error_message = "With bbb.maxHosts 2: the groups, host rules and slot guard calls of g1-1 and g1-2 remain."
  }
}

run "edges_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "edges"
    config_dir = "../config/valid"
  }
}

# The bounds of config/valid/edges.json: bbb.maxHosts 8 slots; without TURN hosts bbb-web and LiveKit get only STUN.
run "edges" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = run.edges_config.config
    network        = run.example_network
    data           = run.example_data
    registry       = run.example_registry
    cluster        = run.example_cluster
    generations    = run.example_config.generations
    upstream_files = var.upstream_files
  }

  assert {
    condition = (
      length(aws_autoscaling_group.slot) == run.edges_config.config.bbb.maxHosts && run.edges_config.config.bbb.maxHosts <= 8 &&
      length([for g in aws_autoscaling_group.slot : g if length(g.warm_pool) == 1]) == run.edges_config.config.bbb.warmPool &&
      [for e in jsondecode(aws_ecs_task_definition.slot["g1-1/meet"].container_definitions)[2].environment : e.value if contains(["STUN_SERVER", "TURN_HOST"], e.name)] == ["", ""]
    )
    error_message = "bbb.maxHosts (at most 8) slots, bbb.warmPool of them warm; without TURN hosts no STUN or TURN name for bbb-web."
  }
}

run "host_metrics_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "host-metrics"
    config_dir = "../config/valid"
  }
}

# hostMetrics true (landing S1-01a, as cdk/test/host-metrics.test.ts): every slot host and the TURN hosts boot their
# own cloud-config with assets/host-metrics/cloud-config-part.yaml after it, the agent's file in it as a JSON string, and
# each host role gets a policy host-metrics of its own: PutMetricData into the namespace of that file only.
run "host_metrics" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = run.host_metrics_config.config
    network        = run.example_network
    data           = run.example_data
    registry       = run.example_registry
    cluster        = run.example_cluster
    generations    = run.host_metrics_config.generations
    upstream_files = var.upstream_files
  }

  assert {
    condition = (
      local.host_metrics_part == replace(file("../assets/host-metrics/cloud-config-part.yaml"), "$${agent_config}", jsonencode(file("../assets/host-metrics/cloudwatch-agent.json"))) &&
      strcontains(local.host_metrics_part, "\npackages:\n  - amazon-cloudwatch-agent\nruncmd:\n  - [/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl, -a, fetch-config, -m, ec2, -s, -c, \"file:/etc/bbb/cloudwatch-agent.json\"]\n") &&
      keys(local.slot_cloud_config) == ["g1-1", "g1-2", "g1-3"] &&
      alltrue([for s, c in local.slot_cloud_config : endswith(c, local.host_metrics_part) && aws_launch_template.slot[s].user_data == base64gzip(c) && length(regexall("(?m)^write_files:$", c)) == 1]) &&
      aws_launch_template.turn[0].user_data == base64gzip("${templatefile("../assets/turn/cloud-config.yaml", { cluster = "bbb-example" })}${local.host_metrics_part}")
    )
    error_message = "With hostMetrics every slot host and the TURN host boot their cloud-config with the CloudWatch agent part after it."
  }

  assert {
    condition = (
      local.host_metrics_namespace == "BBB/Host" && strcontains(local.host_metrics_part, "\\\"namespace\\\": \\\"BBB/Host\\\"") &&
      jsondecode(file("../assets/host-metrics/cloudwatch-agent.json")).metrics.metrics_collected == {
        mem     = { measurement = ["mem_used_percent"] }
        ethtool = { metrics_include = ["bw_in_allowance_exceeded", "bw_out_allowance_exceeded", "pps_allowance_exceeded"] }
      }
    )
    error_message = "The agent sends mem_used_percent and the three ENA allowance counters into BBB/Host."
  }

  assert {
    condition = (
      keys(aws_iam_role_policy.slot_instance_host_metrics) == ["g1"] && length(aws_iam_role_policy.turn_instance_host_metrics) == 1 &&
      alltrue([for p in concat(values(aws_iam_role_policy.slot_instance_host_metrics), aws_iam_role_policy.turn_instance_host_metrics) : p.name == "host-metrics" && jsondecode(p.policy).Statement == [{
        Effect = "Allow", Action = "cloudwatch:PutMetricData", Resource = "*", Condition = { StringEquals = { "cloudwatch:namespace" = "BBB/Host" } }
      }]]) &&
      aws_iam_role_policy.slot_instance_host_metrics["g1"].role == aws_iam_role.slot_instance["g1"].id &&
      aws_iam_role_policy.turn_instance_host_metrics[0].role == aws_iam_role.turn_instance[0].id &&
      aws_iam_role_policy.slot_instance["g1"].policy == aws_iam_role_policy.turn_instance[0].policy &&
      !strcontains(aws_iam_role_policy.slot_instance["g1"].policy, "cloudwatch") &&
      endswith(aws_iam_role.slot_instance["g1"].description, " (ECS agent and CloudWatch agent only)") &&
      endswith(aws_iam_role.turn_instance[0].description, " (ECS agent and CloudWatch agent only)")
    )
    error_message = "Each host role keeps its ecs-agent policy and gets host-metrics: PutMetricData into BBB/Host only."
  }
}

# recording.offHost (landings S1-06b and S1-06c, as cdk/test/recording-handoff.test.ts and recording-worker.test.ts):
# the example configuration with it set, to modules network, data and media.
run "off_host_network" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = merge(run.example_config.config, { recording = { offHost = true } })
    recording_services = run.example_config.recording_services
  }

  # The worker's group: no ingress, HTTPS out and NFS to EFS; the files function's group: NFS to EFS only.
  assert {
    condition = (
      [for k in keys(aws_vpc_security_group_ingress_rule.link) : k if startswith(k, "recordingWorker ") || startswith(k, "handoffFiles ")] == [] &&
      [for k in keys(aws_vpc_security_group_ingress_rule.cidr) : k if startswith(k, "recordingWorker ") || startswith(k, "handoffFiles ")] == [] &&
      sort([for k in keys(aws_vpc_security_group_egress_rule.link) : k if startswith(k, "recordingWorker ") || startswith(k, "handoffFiles ")]) == tolist(["handoffFiles tcp 2049 to fileSystem", "recordingWorker tcp 2049 to fileSystem"]) &&
      sort([for k in keys(aws_vpc_security_group_ingress_rule.link) : k if endswith(k, " from recordingWorker") || endswith(k, " from handoffFiles")]) == tolist(["fileSystem tcp 2049 from handoffFiles", "fileSystem tcp 2049 from recordingWorker"]) &&
      [for k in keys(aws_vpc_security_group_egress_rule.world) : k if startswith(k, "recordingWorker ") || startswith(k, "handoffFiles ")] == ["recordingWorker tcp 443-443"]
    )
    error_message = "With recording.offHost the recording worker's group goes out on HTTPS and NFS to EFS only, the hand-off files group on NFS to EFS only, and nothing reaches either."
  }
}

run "off_host_data" {
  module {
    source = "./modules/data"
  }

  variables {
    config             = merge(run.example_config.config, { recording = { offHost = true } })
    recording_services = run.example_config.recording_services
    network            = run.example_network
  }
}

run "off_host" {
  module {
    source = "./modules/media"
  }

  # The mock gives every Lambda function the same ARN; these two get their own, so that an event source mapping on the
  # hand-off function instead of the start function fails here, not only in parity-check (mutant T09, landing S1-06g).
  override_resource {
    target = aws_lambda_function.recording_worker_start[0]
    values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-recording-start" }
  }
  override_resource {
    target = aws_lambda_function.recording_worker_handoff[0]
    values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-recording-handoff" }
  }

  variables {
    config         = merge(run.example_config.config, { recording = { offHost = true } })
    network        = run.off_host_network
    data           = merge(run.off_host_data, { file_system = merge(run.off_host_data.file_system, { access_points = merge(run.off_host_data.file_system.access_points, { handoff = { id = run.off_host_data.file_system.access_points["handoff"].id, arn = var.handoff_arn } }) }) })
    registry       = run.example_registry
    cluster        = run.example_cluster
    generations    = run.example_config.generations
    upstream_files = var.upstream_files
  }

  # cloud-init writes recording.yml.tmpl, recording-handoff.rb and recording-norecord.conf (landing S1-06e), each a JSON
  # string as JSON.stringify writes it.
  assert {
    condition = (
      length(local.host_files) == length(local.host_layout.files) &&
      alltrue([for s, c in local.slot_cloud_config : alltrue([for f in ["recording.yml.tmpl", "recording-handoff.rb", "recording-norecord.conf"] : strcontains(c,
        "  - path: /etc/bbb/recordings/${f}\n    permissions: \"0644\"\n    content: ${replace(replace(replace(jsonencode(file("../assets/bbb-host/${f}")), "\\u003c", "<"), "\\u003e", ">"), "\\u0026", "&")}\n"
      )]) && aws_launch_template.slot[s].user_data == base64gzip(c)])
    )
    error_message = "With recording.offHost every slot host writes recording.yml.tmpl, recording-handoff.rb and recording-norecord.conf."
  }

  # The recordings container mounts the three files read-only (the supervisord program into conf.d) and the hand-off
  # access point at /mnt/handoff.
  assert {
    condition = (
      [for m in one([for c in jsondecode(aws_ecs_task_definition.slot["g1-1/base"].container_definitions) : c if c.name == "recordings"]).mountPoints : m if contains(["handoff", "host-etc-bbb-recordings-recording-yml-tmpl", "host-etc-bbb-recordings-recording-handoff-rb", "host-etc-bbb-recordings-recording-norecord-conf"], m.sourceVolume)] == [
        { sourceVolume = "host-etc-bbb-recordings-recording-yml-tmpl", containerPath = "/etc/bigbluebutton/recording/recording.yml.tmpl", readOnly = true },
        { sourceVolume = "host-etc-bbb-recordings-recording-handoff-rb", containerPath = "/usr/local/bigbluebutton/core/scripts/post_archive/recording-handoff.rb", readOnly = true },
        { sourceVolume = "host-etc-bbb-recordings-recording-norecord-conf", containerPath = "/etc/supervisor/conf.d/recording-norecord.conf", readOnly = true },
        { sourceVolume = "handoff", containerPath = "/mnt/handoff", readOnly = false },
      ] &&
      [for v in aws_ecs_task_definition.slot["g1-1/base"].volume : {
        ap  = v.efs_volume_configuration[0].authorization_config[0].access_point_id, iam = v.efs_volume_configuration[0].authorization_config[0].iam,
        tls = v.efs_volume_configuration[0].transit_encryption, fs = v.efs_volume_configuration[0].file_system_id
      } if v.name == "handoff"] == [{ ap = run.off_host_data.file_system.access_points["handoff"].id, iam = "ENABLED", tls = "ENABLED", fs = run.off_host_data.file_system.id }] &&
      length(jsondecode(aws_ecs_task_definition.slot["g1-1/base"].container_definitions)) == 10 &&
      alltrue([for st, t in aws_ecs_task_definition.slot : !strcontains(jsonencode(t.volume), "handoff") if endswith(st, "/meet")])
    )
    error_message = "With recording.offHost the base task's recordings container mounts recording.yml.tmpl, recording-handoff.rb, recording-norecord.conf and the hand-off access point (TLS, IAM); still 10 containers; the meet task has none of it."
  }

  # The base task role: the spool statement as before, and one for the hand-off access point alone.
  assert {
    condition = (
      jsondecode(aws_iam_role_policy.slot_task["g1/base"].policy).Statement == [for ap in ["spool", "handoff"] : {
        Effect    = "Allow", Action = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"], Resource = run.off_host_data.file_system.arn
        Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = ap == "handoff" ? var.handoff_arn : run.off_host_data.file_system.access_points[ap].arn } }
      }] &&
      !contains(keys(aws_iam_role_policy.slot_task), "g1/meet")
    )
    error_message = "With recording.offHost the base task role may mount the spool and the hand-off access point, each in its own statement; the meet task role has no policy."
  }

  # Landing S1-06c: the recording worker on Fargate, the default size, our entry point, the hook and its SHA-256, no secret.
  assert {
    condition = (
      aws_ecs_task_definition.recording_worker[0].family == "bbb-example-recording-worker" &&
      [aws_ecs_task_definition.recording_worker[0].cpu, aws_ecs_task_definition.recording_worker[0].memory] == ["2048", "4096"] &&
      aws_ecs_task_definition.recording_worker[0].ephemeral_storage[0].size_in_gib == 50 &&
      aws_ecs_task_definition.recording_worker[0].requires_compatibilities == toset(["FARGATE"]) &&
      one([for c in jsondecode(aws_ecs_task_definition.recording_worker[0].container_definitions) : c.entryPoint if c.name == "worker"]) == ["ruby", "-e", file("../assets/recording-worker/recording-worker.rb")] &&
      one([for c in jsondecode(aws_ecs_task_definition.recording_worker[0].container_definitions) : c.environment if c.name == "worker"]) == [
        { name = "PLAYBACK_HOST", value = "scalelite.${run.example_config.config.domain}" },
        { name = "SCALELITE_POST_PUBLISH", value = var.upstream_files["scalelite-post-publish"] },
        { name = "SCALELITE_POST_PUBLISH_SHA256", value = sha256(var.upstream_files["scalelite-post-publish"]) },
      ] &&
      !strcontains(aws_ecs_task_definition.recording_worker[0].container_definitions, "secrets") &&
      sort([for v in aws_ecs_task_definition.recording_worker[0].volume : jsonencode([v.name, v.efs_volume_configuration[0].transit_encryption, v.efs_volume_configuration[0].authorization_config[0].iam, v.efs_volume_configuration[0].authorization_config[0].access_point_id])]) == sort([
        jsonencode(["handoff", "ENABLED", "ENABLED", run.off_host_data.file_system.access_points["handoff"].id]),
        jsonencode(["spool", "ENABLED", "ENABLED", run.off_host_data.file_system.access_points["spool"].id]),
      ])
    )
    error_message = "With recording.offHost the recording worker runs on Fargate (2 vCPU, 4 GiB, 50 GiB), our entry point, Scalelite's hook with its SHA-256 and no secret, with the hand-off and spool access points (TLS, IAM)."
  }

  # A failed hand-off reaches the topic (landing S1-06f): HANDOFF_STAGE in the recordings container, one metric filter
  # on the base log group of the recording generation.
  assert {
    condition = (
      alltrue([for k, d in aws_ecs_task_definition.slot : alltrue([for c in jsondecode(d.container_definitions) : c.environment == [{ name = "DOMAIN", value = c.environment[0].value }, { name = "HANDOFF_STAGE", value = "example" }] if c.name == "recordings"])]) &&
      keys(aws_cloudwatch_log_metric_filter.handoff_failures) == ["g1/base"] &&
      aws_cloudwatch_log_metric_filter.handoff_failures["g1/base"].log_group_name == "/bbb/example/bbb-base-g1" &&
      aws_cloudwatch_log_metric_filter.handoff_failures["g1/base"].pattern == "{ $.recordingHandoff = \"failed\" }" &&
      aws_cloudwatch_log_metric_filter.handoff_failures["g1/base"].metric_transformation[0].namespace == "BBB/Cluster" &&
      aws_cloudwatch_log_metric_filter.handoff_failures["g1/base"].metric_transformation[0].name == "HandoffFailures" &&
      aws_cloudwatch_log_metric_filter.handoff_failures["g1/base"].metric_transformation[0].dimensions == tomap({ Stage = "$.stage" })
    )
    error_message = "With recording.offHost: HANDOFF_STAGE in the recordings container and the metric filter HandoffFailures on the base log group."
  }

  # The hand-off role, statement by statement (landing S1-06f: no ECS right, the queue is the start function's).
  assert {
    condition = (
      [for s in jsondecode(aws_iam_role_policy.recording_worker_handoff[0].policy).Statement : s.Action] == [
        ["logs:CreateLogStream", "logs:PutLogEvents"], ["kms:Decrypt", "kms:GenerateDataKey"], "sqs:SendMessage", "lambda:InvokeFunction", "cloudwatch:PutMetricData",
      ] &&
      jsondecode(aws_iam_role_policy.recording_worker_handoff[0].policy).Statement[2].Resource == [aws_sqs_queue.recording_dead[0].arn, aws_sqs_queue.recording[0].arn] &&
      jsondecode(aws_iam_role_policy.recording_worker_handoff[0].policy).Statement[3].Resource == aws_lambda_function.recording_worker_files[0].arn &&
      jsondecode(aws_iam_role_policy.recording_worker_handoff[0].policy).Statement[4].Condition == { StringEquals = { "cloudwatch:namespace" = "BBB/Cluster" } } &&
      [for s in jsondecode(aws_iam_role_policy.recording_worker_handoff[0].policy).Statement : s.Action if s.Resource == "*"] == ["cloudwatch:PutMetricData"]
    )
    error_message = "The recording hand-off role: SendMessage only to the two queues, the files function, PutMetricData only into BBB/Cluster, the only wildcard."
  }

  # The start role, statement by statement; every ECS right holds to this cluster (mutant V45: ListTasks without it).
  assert {
    condition = (
      [for s in jsondecode(aws_iam_role_policy.recording_worker_start[0].policy).Statement : s.Action] == [
        ["logs:CreateLogStream", "logs:PutLogEvents"], ["kms:Decrypt", "kms:GenerateDataKey"],
        ["sqs:ChangeMessageVisibility", "sqs:DeleteMessage", "sqs:GetQueueAttributes", "sqs:GetQueueUrl", "sqs:ReceiveMessage"],
        "ecs:RunTask", "ecs:ListTasks", "ecs:TagResource", "iam:PassRole",
      ] &&
      jsondecode(aws_iam_role_policy.recording_worker_start[0].policy).Statement[2].Resource == aws_sqs_queue.recording[0].arn &&
      jsondecode(aws_iam_role_policy.recording_worker_start[0].policy).Statement[3].Resource == aws_ecs_task_definition.recording_worker[0].arn &&
      jsondecode(aws_iam_role_policy.recording_worker_start[0].policy).Statement[3].Condition == { ArnEquals = { "ecs:cluster" = run.example_cluster.cluster_arn } } &&
      jsondecode(aws_iam_role_policy.recording_worker_start[0].policy).Statement[4].Condition == { ArnEquals = { "ecs:cluster" = run.example_cluster.cluster_arn } } &&
      jsondecode(aws_iam_role_policy.recording_worker_start[0].policy).Statement[5].Condition == { StringEquals = { "ecs:CreateAction" = "RunTask" } } &&
      jsondecode(aws_iam_role_policy.recording_worker_start[0].policy).Statement[6].Resource == [aws_iam_role.recording_worker_execution[0].arn, aws_iam_role.recording_worker_task[0].arn] &&
      jsondecode(aws_iam_role_policy.recording_worker_start[0].policy).Statement[6].Condition == { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } } &&
      [for s in jsondecode(aws_iam_role_policy.recording_worker_start[0].policy).Statement : s.Action if s.Resource == "*"] == ["ecs:ListTasks"]
    )
    error_message = "The recording start role: the queue, RunTask only on the worker task definition and ListTasks only on this cluster, PassRole only on its two roles, a wildcard only for ListTasks."
  }

  # The queues: FIFO, the dead-letter queue after 5 receives, SSE-SQS, TLS only; one message per call to the start
  # function, at most 5 at once, which may run 5 (landing S1-06f).
  assert {
    condition = (
      aws_sqs_queue.recording[0].fifo_queue && aws_sqs_queue.recording_dead[0].fifo_queue &&
      aws_sqs_queue.recording[0].sqs_managed_sse_enabled && aws_sqs_queue.recording_dead[0].sqs_managed_sse_enabled &&
      jsondecode(aws_sqs_queue_redrive_policy.recording[0].redrive_policy) == { deadLetterTargetArn = aws_sqs_queue.recording_dead[0].arn, maxReceiveCount = 5 } &&
      alltrue([for p in aws_sqs_queue_policy.recording : jsondecode(p.policy).Statement[0].Effect == "Deny"]) && length(aws_sqs_queue_policy.recording) == 2 &&
      aws_lambda_event_source_mapping.recording_worker[0].batch_size == 1 &&
      aws_lambda_event_source_mapping.recording_worker[0].function_name == "arn:aws:lambda:eu-central-1:123456789012:function:mock-recording-start" &&
      aws_lambda_event_source_mapping.recording_worker[0].scaling_config[0].maximum_concurrency == 5 &&
      aws_lambda_function.recording_worker_start[0].reserved_concurrent_executions == 5 &&
      aws_lambda_function.recording_worker_handoff[0].reserved_concurrent_executions == 1 &&
      aws_lambda_function.recording_worker_files[0].reserved_concurrent_executions == 1 &&
      aws_lambda_function.recording_worker_start[0].environment[0].variables == aws_lambda_function.recording_worker_handoff[0].environment[0].variables &&
      aws_lambda_function.recording_worker_handoff[0].environment[0].variables.STAGE == "example" &&
      aws_lambda_function.recording_worker_handoff[0].environment[0].variables.METRIC_NAMESPACE == "BBB/Cluster"
    )
    error_message = "With recording.offHost: two FIFO queues with SSE-SQS and TLS only, the dead-letter queue after 5 receives, one message per call to the start function (5 at most, reserved 5), hand-off and files one run at a time."
  }
}

# recording.offHost with recording off: no recordings container, so no hand-off mount and no right for it.
run "off_host_recording_off" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = merge(run.example_config.config, { recording = { offHost = true } }, { bbb = merge(run.example_config.config.bbb, { recording = false }) })
    network        = run.off_host_network
    data           = merge(run.off_host_data, { file_system = merge(run.off_host_data.file_system, { access_points = merge(run.off_host_data.file_system.access_points, { handoff = { id = run.off_host_data.file_system.access_points["handoff"].id, arn = var.handoff_arn } }) }) })
    registry       = run.example_registry
    cluster        = run.example_cluster
    generations    = run.example_config.generations
    upstream_files = var.upstream_files
  }

  assert {
    condition = (
      length(aws_iam_role_policy.slot_task) == 0 &&
      alltrue([for t in aws_ecs_task_definition.slot : !strcontains(jsonencode(t.volume), "handoff") && !strcontains(t.container_definitions, "/mnt/handoff")])
    )
    error_message = "With recording off no task mounts the hand-off access point and no task role may."
  }
}

# Without recording.offHost: no recording worker, no queue, no function of it.
run "no_off_host" {
  command = plan

  module {
    source = "./modules/media"
  }

  variables {
    config         = run.example_config.config
    network        = run.example_network
    data           = run.example_data
    registry       = run.example_registry
    cluster        = run.example_cluster
    generations    = run.example_config.generations
    upstream_files = var.upstream_files
  }

  assert {
    condition     = length(aws_ecs_task_definition.recording_worker) == 0 && length(aws_sqs_queue.recording) == 0 && length(aws_lambda_function.recording_worker_handoff) == 0 && length(aws_lambda_function.recording_worker_start) == 0 && length(aws_iam_role.recording_worker_function) == 0 && length(aws_cloudwatch_log_metric_filter.handoff_failures) == 0 && !strcontains(jsonencode([for d in aws_ecs_task_definition.slot : d.container_definitions]), "HANDOFF_STAGE")
    error_message = "Without recording.offHost the media module has no recording worker."
  }
}

# collabora.enabled (landing S1-04, as cdk/test/collabora.test.ts): the Collabora groups, the service behind its
# internal HTTPS load balancer, and bbb-web's own conversion; the example (run "example") has none of it.
run "collabora_network" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = merge(run.example_config.config, { collabora = { enabled = true, desiredCount = 2 } })
    recording_services = run.example_config.recording_services
  }

  # Only the hosts reach the load balancer (HTTPS), only the load balancer reaches the tasks (9980); no CIDR reaches either.
  assert {
    condition = (
      sort([for k in keys(aws_vpc_security_group_ingress_rule.link) : k if startswith(k, "collabora")]) == tolist(["collabora tcp 9980 from collaboraLoadBalancer", "collaboraLoadBalancer tcp 443 from bbbHost"]) &&
      [for k in keys(aws_vpc_security_group_ingress_rule.cidr) : k if startswith(k, "collabora")] == [] &&
      [for k in keys(aws_vpc_security_group_egress_rule.world) : k if startswith(k, "collabora")] == ["collabora tcp 443-443"]
    )
    error_message = "With collabora.enabled only the BigBlueButton hosts reach the Collabora load balancer, only it reaches the tasks, and the tasks go out on HTTPS only."
  }
}

run "collabora" {
  module {
    source = "./modules/media"
  }

  variables {
    config         = merge(run.example_config.config, { collabora = { enabled = true, desiredCount = 2 } })
    network        = run.collabora_network
    data           = run.example_data
    registry       = run.example_registry
    cluster        = run.example_cluster
    generations    = run.example_config.generations
    upstream_files = var.upstream_files
  }

  assert {
    condition = (
      aws_ecs_service.collabora[0].desired_count == 2 && aws_lb.collabora[0].internal &&
      aws_lb_listener.collabora[0].protocol == "HTTPS" && aws_route53_zone.collabora[0].name == "collabora.conference.example.com" &&
      can(regex(var.digest, jsondecode(aws_ecs_task_definition.collabora[0].container_definitions)[0].image)) &&
      alltrue([for st, t in aws_ecs_task_definition.slot : contains(one([for c in jsondecode(t.container_definitions) : c if c.name == "bbb-web"]).environment, { name = "COLLABORA_URL", value = "https://collabora.conference.example.com/cool" }) if endswith(st, "/meet")]) &&
      strcontains(local.bbb_web_start, "--proto =https") && !strcontains(local.bbb_web_start, " -k ") &&
      startswith(local.bbb_web_start, "set -e\n") && strcontains(local.bbb_web_start, "--write-out '%%{http_code}'") &&
      strcontains(local.bbb_web_start, "[ \"$code\" = 200 ] || { rm -f \"$2.part\";")
    )
    error_message = "With collabora.enabled the service runs the pinned image behind an internal HTTPS load balancer with its private name, and every bbb-web gets COLLABORA_URL, a start that stops on a failed write (set -e) and a conversion that checks the certificate and writes the PDF only on status 200 (its behaviour under sh: cdk/test/collabora.test.ts)."
  }
}
