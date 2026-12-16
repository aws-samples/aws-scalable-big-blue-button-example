# owner-order: 2026-12-04 ('mach alles. automatisch. braucht kein Wort nicht. ist alles Test', stage proof PE2; landing F10)
# regression: F10 verification N2 (landing D1). Landing F10 gave module.scaler a count (none with platform eks) and a
# moved block from module.scaler to module.scaler[0], so that an ECS stage deployed before F10 keeps its Scaler layer.
# Offline, with the mock AWS provider: run "before_f10" applies the Scaler call as it was before F10
# (tests/fixtures/scaler-before-f10, no count) into the state "ecs-before-f10"; run "after_f10" plans the root module of
# this tree on that state. A resource the plan moves keeps its id; one it would create again has no id before the
# apply, so without the moved block, or with one to another address, the assertion cannot be evaluated and the run fails.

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

run "before_f10" {
  state_key = "ecs-before-f10"

  module {
    source = "./tests/fixtures/scaler-before-f10"
  }

  # The outputs of the other layers, as fixed values (those of tests/scaler.tftest.hcl).
  variables {
    config             = run.example_config.config
    recording_services = run.example_config.recording_services
    network = {
      isolated_subnet_ids   = ["subnet-00000000000000001", "subnet-00000000000000002"]
      security_group_ids    = { probe = "sg-00000000000000001", recordingFiles = "sg-00000000000000002", tasks = "sg-00000000000000003" }
      own_hosts_prefix_list = { id = "pl-0123456789abcdef0", arn = "arn:aws:ec2:eu-central-1:123456789012:prefix-list/pl-0123456789abcdef0" }
    }
    data = {
      key_arn     = "arn:aws:kms:eu-central-1:123456789012:key/00000000-0000-0000-0000-000000000001"
      secret_arns = { scaleliteApiSecret = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:scalelite-AbCdEf", bbbSharedSecret = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:bbb-AbCdEf", livekitApiSecret = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:livekit-AbCdEf" }
      file_system = {
        arn = "arn:aws:elasticfilesystem:eu-central-1:123456789012:file-system/fs-00000000000000001"
        access_points = {
          recordings  = { id = "fsap-00000000000000001", arn = "arn:aws:elasticfilesystem:eu-central-1:123456789012:access-point/fsap-00000000000000001" }
          unpublished = { id = "fsap-00000000000000002", arn = "arn:aws:elasticfilesystem:eu-central-1:123456789012:access-point/fsap-00000000000000002" }
        }
      }
      database = { cluster_identifier = "bbb-example" }
      cache    = { id = "bbb-example" }
    }
    frontend = {
      load_balancers = { public = "app/mock-public/0000000000000001", internal = "app/mock-internal/0000000000000002" }
      target_groups = {
        "scalelite-nginx"          = "targetgroup/mock-scalelite/0000000000000001"
        "scalelite-nginx-internal" = "targetgroup/mock-scalelite-int/0000000000000002"
        greenlight                 = "targetgroup/mock-greenlight/0000000000000003"
      }
      services       = { for s in ["greenlight", "scalelite-api", "scalelite-nginx", "scalelite-poller", "scalelite-recording-importer"] : s => "bbb-example-${s}" }
      desired_counts = { for s in ["greenlight", "scalelite-api", "scalelite-nginx", "scalelite-poller", "scalelite-recording-importer"] : s => 1 }
    }
    media = {
      turn = { load_balancer = "net/mock-turn/0000000000000003", target_groups = { tcp = "targetgroup/mock-turn-tcp/0000000000000004", udp = "targetgroup/mock-turn-udp/0000000000000005" }, group = "mock-turn-group" }
    }
  }

  # The ARNs the mock file does not give in a form the provider accepts (as in tests/scaler.tftest.hcl).
  override_resource {
    target = module.scaler.aws_lambda_function.scaler
    values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-scaler" }
  }

  override_resource {
    target = module.scaler.aws_lambda_function.probe
    values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-probe" }
  }

  override_resource {
    target = module.scaler.aws_lambda_function.retention_probe[0]
    values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-retention-probe" }
  }

  override_resource {
    target = module.scaler.aws_lambda_function.recording_files[0]
    values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-recording-files" }
  }

  override_resource {
    target = module.scaler.aws_lambda_function.retention[0]
    values = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock-retention" }
  }

  override_resource {
    target = module.scaler.aws_sns_topic.this
    values = { arn = "arn:aws:sns:eu-central-1:123456789012:mock-topic" }
  }

  override_resource {
    target = module.scaler.aws_cloudwatch_event_rule.lifecycle
    values = { arn = "arn:aws:events:eu-central-1:123456789012:rule/mock-lifecycle" }
  }

  override_resource {
    target = module.scaler.aws_cloudwatch_event_rule.instance_state
    values = { arn = "arn:aws:events:eu-central-1:123456789012:rule/mock-instance-state" }
  }

  override_resource {
    target = module.scaler.aws_scheduler_schedule_group.this
    values = { arn = "arn:aws:scheduler:eu-central-1:123456789012:schedule-group/mock" }
  }

  override_resource {
    target = module.scaler.aws_iam_role.schedule
    values = { arn = "arn:aws:iam::123456789012:role/mock-schedule" }
  }

  override_resource {
    target = module.scaler.aws_iam_role.retention_schedule[0]
    values = { arn = "arn:aws:iam::123456789012:role/mock-retention-schedule" }
  }

  assert {
    condition     = length(output.log_group_ids) == 5
    error_message = "The Scaler layer of config/example.json has five functions, each with its log group."
  }
}

run "after_f10" {
  command   = plan
  state_key = "ecs-before-f10"

  variables {
    config = "example"
  }

  assert {
    condition     = module.scaler[0].log_group_ids == run.before_f10.log_group_ids
    error_message = "The plan moves the Scaler layer of a state from before landing F10 to module.scaler[0]; it creates none of its resources again."
  }
}
