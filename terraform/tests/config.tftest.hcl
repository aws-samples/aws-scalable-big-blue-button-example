# terraform test, offline: the configuration checks of modules/config on every file of config/valid/ and
# config/invalid/ (expect_failures: the output "config", whose precondition lists every problem), and the root module
# with example.json under a mock AWS provider, which makes no AWS call. tools/config-parity.mjs runs the same files
# through the CDK loader as well and checks that every refused file has its run here.

mock_provider "aws" {}

run "example" {
  command = plan

  variables {
    config = "example"
  }

  assert {
    condition     = output.stage == "example"
    error_message = "The stage is the name of the configuration."
  }

  assert {
    condition     = output.tags == { project = "scalable-bigbluebutton", stage = "example", owner = "example-team" }
    error_message = "project, stage and owner tag every resource, as in the CDK app."
  }
}

# owner-order: 2026-11-15: the root module hands recording_anywhere, not bbb.recording, to the network
# and data modules. g2 records nothing, the retiring g1 does: the recording files group and the access point stay.
run "root_retiring_records" {
  command = plan

  variables {
    config           = "retiring-records"
    config_dir       = "../config/valid"
    generations_lock = "../config/valid/generations.lock.json"
  }

  assert {
    condition     = contains(keys(module.network.security_group_ids), "recordingFiles") && contains(keys(module.data.file_system.access_points), "unpublished")
    error_message = "With g1 retiring and recording, the root module keeps the recording files group and the access point /recordings/unpublished."
  }
}

# owner-order: 2026-11-15: the root module hands recording_services, not recording_anywhere, to the
# network and data modules: recording off and nothing retiring keeps the parts until bbb.recordingsDeleted is true.
run "root_recording_off_not_deleted" {
  command = plan

  variables {
    config     = "retained"
    config_dir = "../config/valid"
  }

  assert {
    condition     = contains(keys(module.network.security_group_ids), "recordingFiles") && contains(keys(module.data.file_system.access_points), "unpublished")
    error_message = "Recording off without bbb.recordingsDeleted: the root module keeps the recording files group and the access point /recordings/unpublished."
  }
}

run "root_recordings_deleted" {
  command = plan

  variables {
    config     = "recordings-deleted"
    config_dir = "../config/valid"
  }

  assert {
    condition     = !contains(keys(module.network.security_group_ids), "recordingFiles") && !contains(keys(module.data.file_system.access_points), "unpublished")
    error_message = "Recording off and bbb.recordingsDeleted true: the root module has no recording files group and no access point /recordings/unpublished."
  }
}

# owner-order: 2026-11-15: the root module fetches the single upstream files of images.lock.json
# (scalelite_post_publish.rb) at plan and uses one only with the SHA-256 the lock pins. The runs above fetch the real
# file; here the fetch is replaced by another text, which the plan must refuse.
run "upstream_file_hash" {
  command = plan

  variables {
    config = "example"
  }

  override_data {
    target = data.http.upstream["scalelite-post-publish"]
    values = { status_code = 200, response_body = "not the file images.lock.json pins\n" }
  }

  expect_failures = [data.http.upstream["scalelite-post-publish"]]
}

# The operator's teardown time is a time in UTC; anything else stops the plan (the guard checks the window).
run "teardown_until_not_utc" {
  command = plan

  variables {
    config         = "example"
    teardown_until = "2026-11-15T12:00:00+01:00"
  }

  expect_failures = [var.teardown_until]
}

run "valid_edges" {
  command = plan

  variables {
    config     = "edges"
    config_dir = "../config/valid"
  }

  assert {
    condition     = output.stage == "edges"
    error_message = "config/valid/edges.json is valid."
  }
}

# Every new upper bound at its edge (30 networks, 8 TURN hosts, 500 seats, 20 windows over all days) is
# accepted, and the whole stage plans with it (the scaler's environment stays below Lambda's 4 KB).
run "valid_bounds" {
  command = plan

  variables {
    config     = "bounds"
    config_dir = "../config/valid"
  }

  assert {
    condition     = output.stage == "bounds"
    error_message = "config/valid/bounds.json is valid."
  }
}

run "valid_empty_docker_arn" {
  command = plan

  variables {
    config     = "empty-docker-arn"
    config_dir = "../config/valid"
  }

  # Without a Docker Hub credential the root module warns (check docker_hub_direct, as the CDK synth warning).
  expect_failures = [check.docker_hub_direct]

  assert {
    condition     = output.stage == "empty-docker-arn"
    error_message = "config/valid/empty-docker-arn.json is valid."
  }
}

run "valid_no_docker_arn" {
  command = plan

  variables {
    config     = "no-docker-arn"
    config_dir = "../config/valid"
  }

  # Without a Docker Hub credential the root module warns (check docker_hub_direct, as the CDK synth warning).
  expect_failures = [check.docker_hub_direct]

  assert {
    condition     = output.stage == "no-docker-arn"
    error_message = "config/valid/no-docker-arn.json is valid."
  }
}

run "valid_utc_no_windows" {
  command = plan

  variables {
    config     = "utc-no-windows"
    config_dir = "../config/valid"
  }

  assert {
    condition     = output.stage == "utc-no-windows"
    error_message = "config/valid/utc-no-windows.json is valid."
  }
}

run "valid_retained" {
  command = plan

  variables {
    config     = "retained"
    config_dir = "../config/valid"
  }

  assert {
    condition     = output.stage == "retained"
    error_message = "config/valid/retained.json is valid (retainData true, single-az, no recording; landing T04)."
  }
}

# Time zone aliases Node.js accepts but Intl.supportedValuesOf('timeZone') does not list.
run "valid_zone_kyiv" {
  command = plan

  variables {
    config     = "zone-kyiv"
    config_dir = "../config/valid"
  }

  # Without a Docker Hub credential the root module warns (check docker_hub_direct, as the CDK synth warning).
  expect_failures = [check.docker_hub_direct]

  assert {
    condition     = output.stage == "zone-kyiv"
    error_message = "config/valid/zone-kyiv.json (Europe/Kyiv) is valid."
  }
}

run "valid_zone_kolkata" {
  command = plan

  variables {
    config     = "zone-kolkata"
    config_dir = "../config/valid"
  }

  # Without a Docker Hub credential the root module warns (check docker_hub_direct, as the CDK synth warning).
  expect_failures = [check.docker_hub_direct]

  assert {
    condition     = output.stage == "zone-kolkata"
    error_message = "config/valid/zone-kolkata.json (Asia/Kolkata) is valid."
  }
}

run "valid_zone_buenos_aires" {
  command = plan

  variables {
    config     = "zone-buenos-aires"
    config_dir = "../config/valid"
  }

  # Without a Docker Hub credential the root module warns (check docker_hub_direct, as the CDK synth warning).
  expect_failures = [check.docker_hub_direct]

  assert {
    condition     = output.stage == "zone-buenos-aires"
    error_message = "config/valid/zone-buenos-aires.json (America/Argentina/Buenos_Aires) is valid."
  }
}

run "valid_two_generations" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name             = "two-generations"
    config_dir       = "../config/valid"
    generations_lock = "../config/valid/generations.lock.json"
  }

  assert {
    condition     = output.errors == [] && output.config.stage == "two-generations"
    error_message = "config/valid/two-generations.json (g2 active, g1 retiring) is valid with the generations of config/valid/generations.lock.json."
  }
}

run "valid_retiring_higher" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name             = "retiring-higher"
    config_dir       = "../config/valid"
    generations_lock = "../config/valid/generations.lock.json"
  }

  assert {
    condition     = output.errors == [] && output.config.stage == "retiring-higher"
    error_message = "config/valid/retiring-higher.json (g1 active, g2 retiring: the way back) is valid with the generations of config/valid/generations.lock.json."
  }
}

# owner-order: 2026-11-15: recording_anywhere for each pair (active bbb.recording, retiring entry):
# example (true, none), retained (false, none), retiring-records (false, true), retiring-higher (true, false),
# two-generations (true, true).
run "recording_anywhere_example" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "example"
    config_dir = "../config"
  }

  assert {
    condition     = output.recording_anywhere == true && output.recording_services == true
    error_message = "Recording on, nothing retiring: recording_anywhere and recording_services are true."
  }
}

run "recording_anywhere_retained" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "retained"
    config_dir = "../config/valid"
  }

  assert {
    condition     = output.recording_anywhere == false && output.recording_services == true
    error_message = "Recording off, nothing retiring: recording_anywhere is false; recording_services stays true without bbb.recordingsDeleted (landing B11e)."
  }
}

# owner-order: 2026-11-15: recording_services = recording_anywhere || !bbb.recordingsDeleted.
# recordings-deleted (false, none, deleted true): false; retiring-deleted (false, true, deleted true): true.
run "recording_services_deleted" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "recordings-deleted"
    config_dir = "../config/valid"
  }

  assert {
    condition     = output.errors == [] && output.recording_anywhere == false && output.recording_services == false
    error_message = "config/valid/recordings-deleted.json is valid: recording off everywhere and bbb.recordingsDeleted true, so recording_services is false."
  }
}

run "recording_services_retiring_deleted" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name             = "retiring-deleted"
    config_dir       = "../config/valid"
    generations_lock = "../config/valid/generations.lock.json"
  }

  assert {
    condition     = output.errors == [] && output.recording_anywhere == true && output.recording_services == true
    error_message = "config/valid/retiring-deleted.json is valid: the retiring g1 still records, so recording_services is true although bbb.recordingsDeleted is true."
  }
}

run "recording_anywhere_retiring_only" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name             = "retiring-records"
    config_dir       = "../config/valid"
    generations_lock = "../config/valid/generations.lock.json"
  }

  assert {
    condition     = output.errors == [] && output.recording_anywhere == true
    error_message = "config/valid/retiring-records.json is valid, and recording_anywhere is true: g2 records nothing, g1 still does while it drains."
  }
}

run "recording_anywhere_active_only" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name             = "retiring-higher"
    config_dir       = "../config/valid"
    generations_lock = "../config/valid/generations.lock.json"
  }

  assert {
    condition     = output.recording_anywhere == true
    error_message = "Recording on in the active generation, off in the retiring one: recording_anywhere is true."
  }
}

run "recording_anywhere_both" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name             = "two-generations"
    config_dir       = "../config/valid"
    generations_lock = "../config/valid/generations.lock.json"
  }

  assert {
    condition     = output.recording_anywhere == true
    error_message = "Recording on in both generations: recording_anywhere is true."
  }
}

run "invalid_bad_name" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "Bad_Name"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_account_pattern" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "account-pattern"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_aurora_capacity" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "aurora-capacity"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_aurora_rotation" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "aurora-rotation"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_bbb_arm" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "bbb-arm"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_cidr_pattern" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "cidr-pattern"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_controller" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "controller"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_day_enum" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "day-enum"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_docker_arn_account" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "docker-arn-account"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_docker_arn_pattern" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "docker-arn-pattern"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_docker_arn_region" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "docker-arn-region"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_domain_pattern" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "domain-pattern"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_enum" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "enum"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_enum_number" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "enum-number"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_enum_type" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "enum-type"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_example_bad" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "example-bad"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_generation" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "generation"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_generation_unlocked" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "generation-unlocked"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_hour_range" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "hour-range"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_ingress_host_bits" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "ingress-host-bits"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_max_below_min" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "max-below-min"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_max_items" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "max-items"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

# The bounds that keep a stage inside the quotas it deploys into.
run "invalid_ingress_too_many" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "ingress-too-many"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_turn_hosts" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "turn-hosts"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

# Landing S1-05b: the prefix list of own hosts holds at most 59 entries: 60 outbound rules of the TURN hosts' group minus
# its one other outbound rule (config/schema.json).
run "invalid_own_hosts_max" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "own-hosts-max"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_seats_per_host" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "seats-per-host"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_logo_scheme" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "logo-scheme"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_logo_length" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "logo-length"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_max_length" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "max-length"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_maximum" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "maximum"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_min_items" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "min-items"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_minimum" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "minimum"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_missing" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "missing"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_missing_key" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "missing-key"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_multiple_of" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "multiple-of"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_nested_missing" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "nested-missing"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_nested_unknown" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "nested-unknown"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_not_json" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "not-json"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_null_value" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "null-value"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_owner_tag" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "owner-tag"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_region" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "region"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_relay_ports" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "relay-ports"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_retention_per_run" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "retention-per-run"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_retiring_active" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "retiring-active"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_retiring_pattern" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "retiring-pattern"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_retiring_recording" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "retiring-recording"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_deleted_not_boolean" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "deleted-not-boolean"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_bpa_exclusion_type" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "bpa-exclusion-type"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_retiring_two" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "retiring-two"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_retiring_unlocked" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "retiring-unlocked"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_root_array" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "root-array"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_scaler_range" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "scaler-range"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_schema" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "schema"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_timezone" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "timezone"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_timezone_pattern" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "timezone-pattern"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_turn_arm" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "turn-arm"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_turn_label" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "turn-label"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_type_array" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "type-array"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_type_boolean" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "type-boolean"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_type_integer" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "type-integer"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_type_number" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "type-number"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_type_object" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "type-object"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_type_string" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "type-string"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_unique_days" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "unique-days"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_unique_items" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "unique-items"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_unknown_key" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "unknown-key"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_vpc_bridge" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "vpc-bridge"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_vpc_host_bits" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "vpc-host-bits"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_vpc_prefix" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "vpc-prefix"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_warm_pool" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "warm-pool"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_window_hours" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "window-hours"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_window_min_hosts" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "window-min-hosts"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_twenty_one_characters" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "twenty-one-characters"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_window_empty" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "window-empty"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

# adminEmail names an SES identity in the SMTP user's IAM policy: * and ? there are wildcards.
run "invalid_admin_email_star" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "admin-email-star"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_admin_email_question" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "admin-email-question"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_maintenance_timezone" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "maintenance-timezone"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_maintenance_window" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "maintenance-window"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_maintenance_age" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "maintenance-age"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_maintenance_empty" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "maintenance-empty"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_maintenance_unknown" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "maintenance-unknown"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_chat_address" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "chat-address"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

run "invalid_chat_length" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "chat-length"
    config_dir = "../config/invalid"
  }

  expect_failures = [output.config]
}

# Landing E01: platform (absent: ecs) and the eks block. A valid configuration with platform eks passes every check
# (output errors empty) and is then refused on output config, because the EKS stacks are not built yet (E02).
run "valid_ecs_explicit" {
  command = plan

  variables {
    config     = "ecs-explicit"
    config_dir = "../config/valid"
  }

  assert {
    condition     = output.stage == "ecs-explicit"
    error_message = "config/valid/ecs-explicit.json (platform ecs written out) is valid and builds every module."
  }
}

# Landing E02 (owner-order: 2026-12-02): the preview of platform eks (-var eks_preview=true); the facts of the layers
# are in cluster.tftest.hcl, data.tftest.hcl and the eks files. Landing F10 (PE2 finding P2-F2): the whole root module
# plans without -target, with the Scaler layer of eks and none of ecs, as buildEksPreview() builds EksScalerStack alone.
# Before F10 module.scaler stopped this plan, and the refresh of `terraform destroy` with it (tools/parity-check.mjs
# runs that destroy plan).
run "eks_preview" {
  command = plan

  variables {
    config      = "eks"
    config_dir  = "../config/valid"
    eks_preview = true
  }

  assert {
    condition     = length(module.scaler) == 0 && length(module.scaler_eks) == 1
    error_message = "With platform eks the root module has module.scaler_eks and no module.scaler (platform ecs)."
  }
}

# eks_preview has no effect with platform ecs.
run "ecs_scaler" {
  command = plan

  variables {
    config      = "example"
    eks_preview = true
  }

  assert {
    condition     = length(module.scaler) == 1 && length(module.scaler_eks) == 0
    error_message = "With platform ecs the root module has one module.scaler and no module.scaler_eks, with or without eks_preview."
  }
}

# regression: F10 verification N1 (landing D1). The root module refuses platform eks without -var eks_preview=true
# only through modules/config, whose refusal valid_eks below expects; terraform test cannot expect a failure of a
# module's output, so this run pins the other half: the root's switch is off by default and reaches modules/config.
run "root_eks_preview_off" {
  command = plan

  variables {
    config = "example"
  }

  assert {
    condition     = module.config.eks_preview == false
    error_message = "Without -var eks_preview=true the root module hands modules/config eks_preview false, so a configuration with platform eks is refused."
  }
}

run "valid_eks" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks"
    config_dir = "../config/valid"
  }

  assert {
    condition     = output.errors == []
    error_message = "config/valid/eks.json (the standards of O-5 and O-9) passes every check."
  }

  expect_failures = [output.config]
}

run "valid_eks_edges" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-edges"
    config_dir = "../config/valid"
  }

  assert {
    condition     = output.errors == []
    error_message = "config/valid/eks-edges.json (Kubernetes 1.36, five frontend types, 480 plus twice 12 hours, a maintenance window once a week at the bound, a recording block with offHost false) passes every check."
  }

  expect_failures = [output.config]
}

run "invalid_platform_unknown" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "platform-unknown"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "platform must be one of \"ecs\", \"eks\", got \"fargate\"")])
    error_message = "config/invalid/platform-unknown.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_missing" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-missing"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks is missing: platform eks needs the eks block")])
    error_message = "config/invalid/eks-missing.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_with_ecs" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-with-ecs"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks must not be set unless platform is eks")])
    error_message = "config/invalid/eks-with-ecs.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_without_platform" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-without-platform"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks must not be set unless platform is eks (absent: ecs)")])
    error_message = "config/invalid/eks-without-platform.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_admin_role" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-admin-role"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.adminRoleArn must be the IAM role of the stage's operators")])
    error_message = "config/invalid/eks-admin-role.json (a user, not a role) is refused for its own rule (landing E02)."
  }

  expect_failures = [output.config]
}

run "invalid_eks_version" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-version"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.kubernetesVersion must be one of \"1.36\", \"1.37\", got \"1.35\"")])
    error_message = "config/invalid/eks-version.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_unknown" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-unknown"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.desiredSize is not a known setting")])
    error_message = "config/invalid/eks-unknown.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_field_missing" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-field-missing"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.forcedDrainHours is missing")])
    error_message = "config/invalid/eks-field-missing.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_frontend_empty" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-frontend-empty"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.frontendInstanceTypes must NOT have fewer than 1 items")])
    error_message = "config/invalid/eks-frontend-empty.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_frontend_many" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-frontend-many"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.frontendInstanceTypes must NOT have more than 5 items")])
    error_message = "config/invalid/eks-frontend-many.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_frontend_arm" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-frontend-arm"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.frontendInstanceTypes[0] m7g.large is an arm64 (Graviton) type")])
    error_message = "config/invalid/eks-frontend-arm.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_frontend_small" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-frontend-small"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.frontendInstanceTypes[1] t3a.small is of size nano, micro or small")])
    error_message = "config/invalid/eks-frontend-small.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_node_age" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-node-age"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.nodeMaxAgeHours must be <= 480")])
    error_message = "config/invalid/eks-node-age.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_drain" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-drain"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.forcedDrainHours must be <= 96")])
    error_message = "config/invalid/eks-drain.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_lifetime" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-lifetime"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.nodeMaxAgeHours plus twice eks.forcedDrainHours must be at most 504 (21 days, the longest a node runs on EKS Auto Mode; its terminationGracePeriod is twice eks.forcedDrainHours), got 505")])
    error_message = "config/invalid/eks-lifetime.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

# Landing F16: the defaults before it (nodeMaxAgeHours 432, forcedDrainHours 72) give 576 hours with the NodePool's
# terminationGracePeriod of twice eks.forcedDrainHours, which Auto Mode refuses (spike P-10).
run "invalid_eks_lifetime_old" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-lifetime-old"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.nodeMaxAgeHours plus twice eks.forcedDrainHours must be at most 504 (21 days, the longest a node runs on EKS Auto Mode; its terminationGracePeriod is twice eks.forcedDrainHours), got 576")])
    error_message = "config/invalid/eks-lifetime-old.json (432 and 72) is refused for the lifetime rule of landing F16."
  }

  expect_failures = [output.config]
}

run "invalid_eks_no_maintenance" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-no-maintenance"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "maintenance is missing: platform eks needs it")])
    error_message = "config/invalid/eks-no-maintenance.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_maintenance_gap" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-maintenance-gap"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "(21 hours) plus scaler.drainNotifyHours, so that the scaler replaces a node before EKS Auto Mode does: at least 201, got 200")])
    error_message = "config/invalid/eks-maintenance-gap.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_warm_pool" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-warm-pool"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "bbb.warmPool must be 0 with platform eks")])
    error_message = "config/invalid/eks-warm-pool.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

# Landing F11 (PE2b finding F4): platform eks builds no recording worker, so recording.offHost is refused there.
run "eks_offhost" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-offhost"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "recording.offHost must be false with platform eks: platform eks has no recording worker yet")])
    error_message = "config/invalid/eks-offhost.json is refused for its own rule: no recording worker on platform eks."
  }

  expect_failures = [output.config]
}

run "invalid_eks_bbb_small" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-bbb-small"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "bbb.instanceType t3.small is of size nano, micro or small")])
    error_message = "config/invalid/eks-bbb-small.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_turn_small" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-turn-small"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "turn.instanceType t3a.small is of size nano, micro or small")])
    error_message = "config/invalid/eks-turn-small.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_turn_medium" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-turn-medium"
    config_dir = "../config/invalid"
  }

  # Landing E08 (O-6): EKS Auto Mode launches only types with more than 1 CPU.
  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "turn.instanceType c7a.medium has 1 vCPU (size medium outside the t family), and EKS Auto Mode launches only types with more than 1 CPU")])
    error_message = "config/invalid/eks-turn-medium.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_bbb_medium" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-bbb-medium"
    config_dir = "../config/invalid"
  }

  # Landing E08 (O-6): EKS Auto Mode launches only types with more than 1 CPU.
  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "bbb.instanceType m7a.medium has 1 vCPU (size medium outside the t family)")])
    error_message = "config/invalid/eks-bbb-medium.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_frontend_medium" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-frontend-medium"
    config_dir = "../config/invalid"
  }

  # Landing E08 (O-6): EKS Auto Mode launches only types with more than 1 CPU.
  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.frontendInstanceTypes[1] r7a.medium has 1 vCPU (size medium outside the t family)")])
    error_message = "config/invalid/eks-frontend-medium.json is refused for its own rule, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_drain_zero" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-drain-zero"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.forcedDrainHours must be >= 1")])
    error_message = "config/invalid/eks-drain-zero.json is refused at the lower bound of eks.forcedDrainHours (1), not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_node_age_low" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-node-age-low"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.nodeMaxAgeHours must be >= 24")])
    error_message = "config/invalid/eks-node-age-low.json is refused at the lower bound of eks.nodeMaxAgeHours (24), not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_eks_frontend_nano" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "eks-frontend-nano"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "eks.frontendInstanceTypes[1] t3a.nano is of size nano, micro or small")])
    error_message = "config/invalid/eks-frontend-nano.json is refused for its nano frontend type, not only because platform eks is not built yet."
  }

  expect_failures = [output.config]
}

run "invalid_host_metrics_type" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "host-metrics-type"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "hostMetrics must be boolean")])
    error_message = "config/invalid/host-metrics-type.json is refused: hostMetrics is true, false or absent."
  }

  expect_failures = [output.config]
}

# Landings S1-06b and S1-06c: recording.offHost (absent: false) with the recording worker's size. Since S1-06c
# config/valid/recording-offhost.json passes every check and is no longer refused (notBuiltYet() of cdk/lib/config.ts).
run "valid_recording_offhost" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "recording-offhost"
    config_dir = "../config/valid"
  }

  assert {
    condition     = output.errors == [] && output.config.recording.offHost == true && output.config.recording.worker.cpu == 4096
    error_message = "config/valid/recording-offhost.json (recording.offHost true, a worker of 4 vCPU) passes every check and is not refused."
  }
}

# Fargate's CPU and memory pairs: 16 GiB is above 8 times 1 vCPU.
run "invalid_recording_worker_memory" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "recording-worker-mem"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "recording.worker.memoryMiB must be from 2 to 8 times recording.worker.cpu (Fargate), from 2048 to 8192 for cpu 1024, got 16384")])
    error_message = "config/invalid/recording-worker-mem.json is refused: 16384 MiB with 1024 CPU units is no Fargate size."
  }

  expect_failures = [output.config]
}

run "invalid_recording_hold_max" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "recording-hold-max"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "recording.handoffHoldMin must be <= 720")])
    error_message = "config/invalid/recording-hold-max.json is refused: 721 minutes is above the bound."
  }

  expect_failures = [output.config]
}

run "invalid_recording_hold_min" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "recording-hold-min"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "recording.handoffHoldMin must be >= 10")])
    error_message = "config/invalid/recording-hold-min.json is refused: 9 minutes is below the bound (landing S1-06e)."
  }

  expect_failures = [output.config]
}

run "invalid_recording_hold_frac" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "recording-hold-frac"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "recording.handoffHoldMin must be integer")])
    error_message = "config/invalid/recording-hold-frac.json is refused: 60.5 minutes is no whole number (landing S1-06e)."
  }

  expect_failures = [output.config]
}

run "invalid_recording_type" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "recording-type"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "recording.offHost must be boolean")])
    error_message = "config/invalid/recording-type.json is refused: recording.offHost is true or false."
  }

  expect_failures = [output.config]
}

run "invalid_recording_unknown" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "recording-unknown"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "recording.offhost is not a known setting")])
    error_message = "config/invalid/recording-unknown.json is refused: the recording block knows offHost only."
  }

  expect_failures = [output.config]
}

run "invalid_collabora_count" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "collabora-count"
    config_dir = "../config/invalid"
  }

  assert {
    condition     = anytrue([for e in output.errors : strcontains(e, "collabora.desiredCount must be <= 4")])
    error_message = "config/invalid/collabora-count.json is refused: at most 4 Collabora tasks."
  }

  expect_failures = [output.config]
}
