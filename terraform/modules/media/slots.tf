# The BigBlueButton slot generations (cdk/lib/bbb-slot-generation.ts).
# Every generation of the config: bbb.generation and the entries of
# bbb.retiring, each with bbb.maxHosts slots gN-1 to gN-maxHosts. Per slot a launch template, an Auto Scaling group of 0
# or 1 instance in one subnet (odd k zone a, even k zone b), one target group per ALB, and two ECS daemon services with
# the slot's DOMAIN fixed. Per generation one instance role and, per task kind, one task and one execution role.
# Each generation runs its host image set (generations.lock.json, field images) and records by its own flag: the
# active one by bbb.recording, a retiring one by its entry's recording. Only the scaler sets a slot's desired capacity.
# The host files are the repository's (assets/bbb-host, host-files.json), read here, never copied.

locals {
  # WARM_UP_HOOK of cdk/lib/bbb-slot-generation.ts: 60 s, cloud-init was done after 12 s in a proof run.
  warm_up_hook = { name = "bbb-warm-up", transition = "autoscaling:EC2_INSTANCE_LAUNCHING", heartbeat_seconds = 60, default_result = "CONTINUE" }
  # TERMINATION_HOOK: the scaler holds a host with meetings or recordings.
  drain_hook = { name = "bbb-drain", transition = "autoscaling:EC2_INSTANCE_TERMINATING", heartbeat_seconds = 3600, default_result = "ABANDON" }
  # TASKS: the two tasks of a slot, 10 + 8 containers; the first is the init container.
  slot_kinds = {
    base = ["init-lo", "redis", "postgres", "caddy", "nginx", "livekit", "shared-notes", "export-annotations", "recordings", "webrtc-recorder"]
    meet = ["init-lo", "wait-for-base", "bbb-web", "apps-akka", "graphql-server", "graphql-middleware", "graphql-actions", "webrtc-sfu", "default-presentation"]
  }
  recording_only = ["recordings", "webrtc-recorder"]
  # CONTAINER_IMAGES: the image key of each container, from the generation's host image set.
  container_images = {
    "init-lo"            = "alpine", "wait-for-base" = "alpine", "default-presentation" = "alpine", redis = "redis", postgres = "postgres", caddy = "bbb-caddy", nginx = "bbb-nginx", livekit = "bbb-livekit",
    "shared-notes"       = "bbb-shared-notes-server", "export-annotations" = "bbb-export-annotations", recordings = "bbb-recordings",
    "webrtc-recorder"    = "bbb-webrtc-recorder", "bbb-web" = "bbb-web", "apps-akka" = "bbb-apps-akka", "graphql-server" = "bbb-graphql-server",
    "graphql-middleware" = "bbb-graphql-middleware", "graphql-actions" = "bbb-graphql-actions", "webrtc-sfu" = "bbb-webrtc-sfu",
  }
  # LOOPBACK and EXTRA_HOSTS of cdk/lib/bbb-host.ts: the images' bridge addresses, all on lo of the host.
  loopback = { cidr = "10.7.7.1/24", host_gateway = "10.7.7.1", redis = "10.7.7.5", postgres = "10.7.7.22" }
  # START_WAIT of bbb-slot-generation.ts: the meet task starts its services only once the base task's redis and
  # postgres accept connections (BASE_LISTENERS), and gives up after 180 s so that ECS starts it again.
  one_off            = ["init-lo", "wait-for-base", "default-presentation"]
  base_listeners     = [[local.loopback.redis, 6379], [local.loopback.postgres, 5432]]
  start_wait_seconds = 180
  # LIVEKIT_START of bbb-slot-generation.ts (landing RC3, T1): the public IPv4 from IMDSv2 as --node-ip, no start without
  # it; LiveKit then asks no STUN server. A heredoc, so that its backslashes stay as they are.
  livekit_start = chomp(<<-EOT
    ${local.public_ipv4_from_metadata}
    case $ip in *[!0-9.]*) ip= ;; esac
    if ! printf '%s\n' "$ip" | grep -Eqx '[0-9]{1,3}(\.[0-9]{1,3}){3}'; then echo "livekit: no public IPv4 from the instance metadata (IMDSv2), not starting" >&2; exit 1; fi
    exec /livekit-server --node-ip "$ip" "$@"
    EOT
  )
  # OFFICE_CONVERT and BBB_WEB_START of bbb-slot-generation.ts (landing S1-04), only with collabora.enabled: bbb-web's
  # own office conversion over HTTPS with the certificate checked, the PDF only from a complete answer 200, written over
  # the image's script (whose curl takes any certificate) before the image's entry point, which set -e keeps from
  # starting when the write fails (landing S1-04b). COLLABORA_URL: Collabora's API below /cool (collabora.tf).
  # RECORDINGS_START of bbb-slot-generation.ts (landing F15, PE2e-F2): the directories rap_starter and
  # rap_caption_inbox watch, created before the image's entry point; bbb-web, which creates them too, can start later.
  recordings_start    = join("\n", ["set -e", "mkdir -p /var/bigbluebutton/recording/status/ended /var/bigbluebutton/recording/status/archived /var/bigbluebutton/recording/status/recorded /var/bigbluebutton/captions/inbox", "exec /entrypoint.sh"])
  office_convert_path = "/usr/share/bbb-libreoffice-conversion/convert.sh"
  collabora_url       = "https://${local.collabora_name}/cool"
  bbb_web_start = chomp(<<-EOT
    set -e
    cat > ${local.office_convert_path} <<'CONVERT'
    #!/bin/sh
    set -eu
    code=$(curl --fail --silent --show-error --proto =https --max-time "$${4:-60}" --form "data=@$1" --output "$2.part" --write-out '%%{http_code}' "$COLLABORA_URL/convert-to/$${3:-pdf}") || { rm -f "$2.part"; exit 1; }
    [ "$code" = 200 ] || { rm -f "$2.part"; echo "office conversion: HTTP $code, no PDF written" >&2; exit 1; }
    mv "$2.part" "$2"
    CONVERT
    chmod 0755 ${local.office_convert_path}
    exec /entrypoint.sh
    EOT
  )
  start_wait = join("\n", [
    "end=$(($(date +%s) + ${local.start_wait_seconds}))",
    "until ${join(" && ", [for l in local.base_listeners : "nc -z -w 1 ${l[0]} ${l[1]}"])}; do",
    "  if [ \"$(date +%s)\" -ge \"$end\" ]; then echo \"wait-for-base: redis or postgres of the base task not up after ${local.start_wait_seconds} s\" >&2; exit 1; fi",
    "  sleep 1",
    "done",
  ])
  extra_hosts = [for h in [
    ["host.docker.internal", "10.7.7.1"], ["bbb-web", "10.7.7.2"], ["redis", "10.7.7.5"], ["apps-akka", "10.7.7.15"], ["greenlight", "10.7.7.21"],
    ["postgres", "10.7.7.22"], ["bbb-shared-notes-server", "10.7.7.23"], ["bbb-graphql-actions", "10.7.7.30"], ["bbb-graphql-server", "10.7.7.31"],
    ["bbb-graphql-middleware", "10.7.7.32"], ["nginx", "10.7.7.34"], ["webrtc-sfu", "10.7.7.40"],
  ] : { hostname = h[0], ipAddress = h[1] }]

  # The generations in the order of their numbers, so that swapping bbb.generation and bbb.retiring changes nothing.
  generation_entries = [for e in concat([{ generation = var.config.bbb.generation, recording = var.config.bbb.recording }], try(var.config.bbb.retiring, [])) : {
    generation = e.generation, recording = e.recording, number = tonumber(substr(e.generation, 1, -1)), images = var.generations[e.generation].images
  }]
  generation_order = [for n in sort([for e in local.generation_entries : format("%06d", e.number)]) : one([for e in local.generation_entries : e.generation if format("%06d", e.number) == n])]
  generations      = { for e in local.generation_entries : e.generation => e }
  slot_names       = flatten([for g in local.generation_order : [for i in range(var.config.bbb.maxHosts) : "${g}-${i + 1}"]])
  slots = merge([for g, e in local.generations : { for i in range(var.config.bbb.maxHosts) : "${g}-${i + 1}" => merge(e, {
    k = i + 1, index = i, warm = i < var.config.bbb.warmPool, domain = "${g}-${i + 1}.bbb.${var.config.domain}"
  }) }]...)
  generation_kinds = merge([for g, e in local.generations : { for kind, names in local.slot_kinds : "${g}/${kind}" => merge(e, {
    kind = kind, names = [for n in names : n if e.recording || !contains(local.recording_only, n)]
  }) }]...)
  # The hooks of each slot: the drain hook, and the warm-up hook where a warm pool is.
  slot_hooks = { for s, v in local.slots : s => concat([local.drain_hook], v.warm ? [local.warm_up_hook] : []) }
  slot_tasks = merge([for s, v in local.slots : { for kind in keys(local.slot_kinds) : "${s}/${kind}" => merge(v, { slot = s, kind = kind, names = local.generation_kinds["${v.generation}/${kind}"].names }) }]...)
  # The hosts, tasks and their roles: platform ecs only. Platform eks runs the same slots as pods (eks.tf), behind the
  # same target groups (type ip) and host rules.
  ecs_generations      = local.eks ? {} : local.generations
  ecs_generation_kinds = local.eks ? {} : local.generation_kinds
  ecs_slots            = local.eks ? {} : local.slots
  ecs_slot_tasks       = local.eks ? {} : local.slot_tasks

  # The secrets the containers read, by ARN; the TURN name bbb-web hands out, '' without TURN hosts (only STUN then).
  slot_secrets = {
    bbb                 = var.data.secret_arns["bbbSharedSecret"], postgres = var.data.secret_arns["bbbPostgresPassword"], hasura = var.data.secret_arns["hasuraAdminSecret"],
    livekit             = var.data.secret_arns["livekitApiSecret"], livekitKeys = var.data.livekit_keys_secret_arn, turn = var.data.secret_arns["turnSharedSecret"],
    defaultPresentation = aws_secretsmanager_secret.default_presentation.arn,
  }
  turn_host = local.turn == 1 ? local.turn_name : ""

  # The containers of one slot (containers() of bbb-slot-generation.ts). Absent fields are null. Landing F13 (PE2d-F10):
  # postgres runs with log_min_error_statement panic, so its log holds no statement text after an error; landing F16
  # (PE2f-N1): log_error_verbosity terse, so an error writes no DETAIL, HINT, QUERY or CONTEXT line.
  slot_specs = { for s, v in local.slots : s => {
    "init-lo" = { memory = 16, command = ["ip", "addr", "replace", local.loopback.cidr, "dev", "lo"], environment = null, secrets = null, capabilities = null, tmpfs = null, health = null, waits = [] }
    # Its entry point is START_WAIT under busybox sh (task_containers).
    "wait-for-base" = { memory = 16, command = null, environment = null, secrets = null, capabilities = null, tmpfs = null, health = null, waits = [] }
    # Its entry point is default_presentation_start (presentation.tf); it writes the stored default.pdf for nginx.
    "default-presentation" = { memory = 16, command = null, environment = null, secrets = [["DEFAULT_PRESENTATION", "defaultPresentation"]], capabilities = null, tmpfs = null, health = null, waits = [] }
    # The bus (landing S1-02): Valkey under the key and name redis the images address; no password, bound to lo only.
    # AOF in /data (host path /var/lib/bbb/redis, host-files.json): a container restart on the same host keeps the state.
    redis    = { memory = 128, command = ["valkey-server", "--bind", local.loopback.redis, "--protected-mode", "no", "--dir", "/data", "--appendonly", "yes"], environment = null, secrets = null, capabilities = null, tmpfs = null, health = ["CMD", "valkey-cli", "-h", local.loopback.redis, "ping"], waits = [] }
    postgres = { memory = 256, command = ["postgres", "-c", "listen_addresses=${local.loopback.postgres}", "-c", "log_min_error_statement=panic", "-c", "log_error_verbosity=terse"], environment = { POSTGRES_USER = "postgres" }, secrets = [["POSTGRES_PASSWORD", "postgres"]], capabilities = null, tmpfs = null, health = ["CMD", "pg_isready", "-h", local.loopback.postgres, "-U", "postgres"], waits = [] }
    caddy    = { memory = 64, command = null, environment = null, secrets = null, capabilities = null, tmpfs = null, health = null, waits = [] }
    nginx    = { memory = 128, command = null, environment = null, secrets = null, capabilities = null, tmpfs = ["/tmp"], health = null, waits = [] }
    # FIFO scheduling and raised limits for the media threads.
    livekit              = { memory = 512, command = ["--config", "/etc/livekit/livekit.yaml"], environment = null, secrets = [["LIVEKIT_KEYS", "livekitKeys"]], capabilities = ["SYS_NICE", "SYS_RESOURCE"], tmpfs = null, health = null, waits = ["redis"] }
    "shared-notes"       = { memory = 256, command = null, environment = null, secrets = [["POSTGRES_PASSWORD", "postgres"]], capabilities = null, tmpfs = null, health = null, waits = ["redis", "postgres"] }
    "export-annotations" = { memory = 256, command = null, environment = { NODE_OPTIONS = local.export_annotations_node_options }, secrets = null, capabilities = null, tmpfs = ["/tmp"], health = null, waits = ["redis"] }
    # HANDOFF_STAGE only with recording.offHost: the dimension Stage of the hand-off's failure line (landing S1-06f).
    recordings = { memory = 1024, command = null, environment = merge({ DOMAIN = v.domain }, local.off_host ? { HANDOFF_STAGE = local.stage } : {}), secrets = [["SHARED_SECRET", "bbb"]], capabilities = null, tmpfs = ["/var/log/bigbluebutton", "/tmp"], health = null, waits = ["redis"] }
    "webrtc-recorder" = {
      memory      = 256, command = null, secrets = [["BBBRECORDER_LIVEKIT_APISECRET", "livekit"]], capabilities = null, tmpfs = null, health = null, waits = ["redis"]
      environment = { BBBRECORDER_LIVEKIT_APIKEY = "bbb", BBBRECORDER_LIVEKIT_HOST = "ws://${local.loopback.host_gateway}:7880", BBBRECORDER_LOG_LEVEL = "info" }
    }
    # Every variable bbb-web's templates read is set; TURN and STUN at our own coturn, '' without TURN hosts.
    # The image fixes the heap at 384 MiB; heap pages, metaspace and threads come on top (723 MiB on test1, landing RC2A).
    "bbb-web" = {
      memory = 1024, command = null, secrets = [["SHARED_SECRET", "bbb"], ["TURN_SECRET", "turn"]], capabilities = null, tmpfs = null, health = null, waits = []
      environment = merge({
        DOMAIN                  = v.domain, ENABLE_RECORDING = tostring(v.recording), ENABLE_LEARNING_DASHBOARD = "true", IGNORE_TLS_CERT_ERRORS = "false",
        STUN_SERVER             = local.turn_host == "" ? "" : "stun:${local.turn_host}:${local.ports.turn}", TURN_HOST = local.turn_host,
        WELCOME_MESSAGE         = "", WELCOME_FOOTER = "", DEFAULT_DIAL_ACCESS_NUMBER = "",
        SPRING_APPLICATION_JSON = local.bbb_web_log_levels,
      }, local.collabora ? { COLLABORA_URL = local.collabora_url } : {})
    }
    "apps-akka" = { memory = 1024, command = null, environment = { DOMAIN = v.domain, JAVA_OPTS = local.apps_akka_java_opts }, secrets = [["SHARED_SECRET", "bbb"], ["POSTGRES_PASSWORD", "postgres"]], capabilities = null, tmpfs = null, health = null, waits = [] }
    # The Hasura admin secret replaces the image's fixed default.
    "graphql-server"     = { memory = 512, command = null, environment = { POSTGRES_USER = "postgres" }, secrets = [["POSTGRES_PASSWORD", "postgres"], ["HASURA_GRAPHQL_ADMIN_SECRET", "hasura"]], capabilities = null, tmpfs = null, health = null, waits = [] }
    "graphql-middleware" = { memory = 256, command = null, environment = null, secrets = null, capabilities = null, tmpfs = null, health = null, waits = [] }
    "graphql-actions"    = { memory = 256, command = null, environment = null, secrets = null, capabilities = null, tmpfs = null, health = null, waits = [] }
    # mediasoup and FreeSWITCH off: LiveKit carries all media.
    "webrtc-sfu" = { memory = 512, command = null, environment = { MEDIA_SERVER_ADAPTERS = "[]" }, secrets = [["LIVEKIT_SECRET", "livekit"]], capabilities = null, tmpfs = null, health = null, waits = [] }
  } }
  # The ordered environment of each container: the CDK app writes its variables in the order above.
  environment_order = {
    postgres             = ["POSTGRES_USER"], recordings = local.off_host ? ["DOMAIN", "HANDOFF_STAGE"] : ["DOMAIN"], "apps-akka" = ["DOMAIN", "JAVA_OPTS"], "graphql-server" = ["POSTGRES_USER"], "webrtc-sfu" = ["MEDIA_SERVER_ADAPTERS"],
    "export-annotations" = ["NODE_OPTIONS"],
    "webrtc-recorder"    = ["BBBRECORDER_LIVEKIT_APIKEY", "BBBRECORDER_LIVEKIT_HOST", "BBBRECORDER_LOG_LEVEL"],
    "bbb-web"            = concat(["DOMAIN", "ENABLE_RECORDING", "ENABLE_LEARNING_DASHBOARD", "IGNORE_TLS_CERT_ERRORS", "STUN_SERVER", "TURN_HOST", "WELCOME_MESSAGE", "WELCOME_FOOTER", "DEFAULT_DIAL_ACCESS_NUMBER", "SPRING_APPLICATION_JSON"], local.collabora ? ["COLLABORA_URL"] : []),
  }
  # bbb-web's loggers that write API credentials at INFO, raised to WARN (proof run P3b Nr. 3): the received and the
  # computed checksum of every call, every query string, the join redirect with its session token. Spring Boot applies
  # logging.level from SPRING_APPLICATION_JSON over the image's logback.xml; every other logger keeps its level.
  # Landing RC2A: BaseUrlRedirectValidator each callback URL it checks (Greenlight's meeting-end token), MeetingService
  # its analytics lines with meeting and user ids and names. Landing RC3: CallbackUrlService its callback_success,
  # callback_failed_retry and callback_failed_validation lines, each with the callback URL and its meeting-end token.
  # Landing RC5: DocumentConversionServiceImp and PresentationFileProcessor their presentation_conversion_* lines with the
  # presentation's upload authorisation authzToken. Landing E12c: PasswordValidator its "Validating password [<value>]"
  # line for each password parameter of create and join (the meeting's attendee and moderator passwords).
  bbb_web_log_levels = jsonencode({ logging = { level = {
    "org.bigbluebutton.api.MeetingService"                         = "WARN"
    "org.bigbluebutton.api.ParamsProcessorUtil"                    = "WARN"
    "org.bigbluebutton.api.model.validator.GetChecksumValidator"   = "WARN"
    "org.bigbluebutton.api.model.validator.PasswordValidator"      = "WARN"
    "org.bigbluebutton.api.service.ValidationService"              = "WARN"
    "org.bigbluebutton.api.service.impl.BaseUrlRedirectValidator"  = "WARN"
    "org.bigbluebutton.presentation.DocumentConversionServiceImp"  = "WARN"
    "org.bigbluebutton.presentation.imp.PresentationFileProcessor" = "WARN"
    "org.bigbluebutton.web.controllers.ApiController"              = "WARN"
    "org.bigbluebutton.web.services.callback.CallbackUrlService"   = "WARN"
  } } })
  # apps-akka's Pekko log level, WARNING instead of the image's DEBUG: its AnalyticsActor writes at INFO the whole JSON
  # of the messages it sees, with the user's authToken and sessionToken, the LiveKit token and chat messages. Its INFO
  # lines through Pekko go; WARNING and ERROR stay. The image's start script puts JAVA_OPTS first on the java command line.
  # http.interface: its HTTP endpoint (8901) on its own address on lo instead of the image's 0.0.0.0, which an EKS Auto
  # Mode node's network policy agent blocks with its 127.0.0.1:8901 (landing F8); both callers call 10.7.7.15.
  apps_akka_java_opts = "-Dpekko.loglevel=WARNING -Dhttp.interface=10.7.7.15"
  # export-annotations preloads our redact-upload-token.mjs (assets/bbb-host): its master.js logs each export job's JSON
  # at info with the presentationUploadToken, whatever level its settings.json names; the module redacts the token.
  export_annotations_node_options = "--import=/etc/bbb-preload/redact-upload-token.mjs"

  # The host side (assets/bbb-host/host-files.json): what cloud-init writes and the host paths the tasks mount; the
  # entries with offHost true only with recording.offHost (loadHostLayout() of cdk/lib/bbb-host.ts, landing S1-06b).
  host_dir    = "${path.module}/../../../assets/bbb-host"
  host_layout = jsondecode(file("${local.host_dir}/host-files.json"))
  off_host    = try(var.config.recording.offHost, false)
  host_files  = [for f in local.host_layout.files : f if local.off_host || !try(f.offHost, false)]
  host_mounts = [for m in local.host_layout.mounts : m if local.off_host || !try(m.offHost, false)]
  # LIVEKIT_STUN_SERVERS: the list LiveKit hands its clients on the host; LiveKit itself asks none (livekit_start).
  # Greenlight's name: the one private name bbb-web may call (bbb-web.custom.properties, landing RC2A).
  greenlight_host = "conference.${var.config.domain}"
  stun_servers    = ["global.stun.twilio.com:3478"]
  # JSON as JavaScript's JSON.stringify writes it: jsonencode escapes <, > and & as \u003c, \u003e and \u0026.
  host_file_content = [for f in local.host_files : (
    try(f.empty, false) ? "" : try(f.upstream, null) != null ? var.upstream_files[f.upstream]
    : replace(replace(file("${local.host_dir}/${f.asset}"), "$${stun_servers}", jsonencode(local.stun_servers)), "$${greenlight_host}", local.greenlight_host)
  )]
  write_files = join("\n", [for i, f in local.host_files : join("\n", [
    "  - path: ${f.host}", "    permissions: \"0644\"",
    "    content: ${replace(replace(replace(jsonencode(local.host_file_content[i]), "\\u003c", "<"), "\\u003e", ">"), "\\u0026", "&")}",
  ])])
  slot_cloud_config_template = file("${local.host_dir}/cloud-config.yaml")
  # A value the template or an asset names that nobody fills is an error, as in fill() of cdk/lib/bbb-host.ts.
  unfilled = concat(
    regexall("\\$\\{(\\w+)\\}", replace(replace(replace(local.slot_cloud_config_template, "$${cluster}", ""), "$${slot}", ""), "$${write_files}", "")),
    flatten([for f in local.host_layout.files : try(f.asset, null) == null ? [] : regexall("\\$\\{(\\w+)\\}", replace(replace(file("${local.host_dir}/${f.asset}"), "$${stun_servers}", ""), "$${greenlight_host}", ""))]),
  )
  slot_cloud_config = { for s, v in local.ecs_slots : s => "${replace(replace(replace(local.slot_cloud_config_template, "$${cluster}", var.cluster.cluster_name), "$${slot}", s), "$${write_files}", local.write_files)}${local.host_metrics_part}" }
}

# The hosts' role, one per generation: the ECS agent only (with hostMetrics also the CloudWatch agent); Session Manager
# only with debugAccess.
resource "aws_iam_role" "slot_instance" {
  for_each           = local.ecs_generations
  name_prefix        = "bbb-${local.stage}-${each.key}-host-"
  description        = "scalable-bigbluebutton ${local.stage}: BigBlueButton slot hosts of ${each.key} (${local.instance_role_rights})"
  assume_role_policy = local.ec2_trust
  tags               = { "bbb:generation" = each.key }
}

resource "aws_iam_role_policy" "slot_instance" {
  for_each = local.ecs_generations
  name     = "ecs-agent"
  role     = aws_iam_role.slot_instance[each.key].id
  policy   = local.ecs_agent_policy
}

# hostMetrics: the CloudWatch agent's one right.
resource "aws_iam_role_policy" "slot_instance_host_metrics" {
  for_each = local.host_metrics ? local.ecs_generations : {}
  name     = "host-metrics"
  role     = aws_iam_role.slot_instance[each.key].id
  policy   = local.host_metrics_policy
}

resource "aws_iam_role_policy_attachment" "slot_instance_ssm" {
  for_each   = var.config.debugAccess ? local.ecs_generations : {}
  role       = aws_iam_role.slot_instance[each.key].name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "slot" {
  for_each    = local.ecs_generations
  name_prefix = "bbb-${local.stage}-${each.key}-"
  role        = aws_iam_role.slot_instance[each.key].name
}

# One log group per generation and task kind: /bbb/<stage>/bbb-<kind>-<gN>.
resource "aws_cloudwatch_log_group" "slot" {
  for_each          = local.ecs_generation_kinds
  name              = "/bbb/${local.stage}/bbb-${each.value.kind}-${each.value.generation}"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.data.key_arn
  skip_destroy      = var.config.retainData
  tags              = { "bbb:generation" = each.value.generation }
}

# recording.offHost (landing S1-06f): one JSON line per failed hand-off in the base task's log (recording-handoff.rb
# report_failures), counted for the alarm recording-handoff-failed of modules/scaler; one filter per recording generation.
resource "aws_cloudwatch_log_metric_filter" "handoff_failures" {
  for_each       = { for k, v in local.ecs_generation_kinds : k => v if v.kind == "base" && contains(v.names, "recordings") && local.off_host }
  name           = "HandoffFailures"
  log_group_name = aws_cloudwatch_log_group.slot[each.key].name
  pattern        = "{ $.recordingHandoff = \"failed\" }"

  metric_transformation {
    namespace  = "BBB/Cluster"
    name       = "HandoffFailures"
    value      = "1"
    dimensions = { Stage = "$.stage" }
  }
}

# One task role per generation and kind: the base task may mount only the recording spool (with recording.offHost also
# the hand-off access point), and only while recording.
resource "aws_iam_role" "slot_task" {
  for_each           = local.ecs_generation_kinds
  name_prefix        = "bbb-${local.stage}-${each.value.generation}-${each.value.kind}-t-"
  description        = "scalable-bigbluebutton ${local.stage}: bbb-${each.value.kind} tasks of ${each.value.generation}"
  assume_role_policy = local.task_trust
  tags               = { "bbb:generation" = each.value.generation }
}

resource "aws_iam_role_policy" "slot_task" {
  for_each = { for k, v in local.ecs_generation_kinds : k => v if contains(v.names, "recordings") || var.config.debugAccess }
  name     = "task"
  role     = aws_iam_role.slot_task[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(slice([{
      Effect    = "Allow"
      Action    = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
      Resource  = var.data.file_system.arn
      Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = var.data.file_system.access_points["spool"].arn } }
      # recording.offHost: the hand-off access point too, in a statement of its own (as in taskRoles()).
      }, {
      Effect    = "Allow"
      Action    = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
      Resource  = var.data.file_system.arn
      Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = try(var.data.file_system.access_points["handoff"].arn, "") } }
    }], 0, contains(each.value.names, "recordings") ? (local.off_host ? 2 : 1) : 0), local.exec_statements)
  })
}

# One execution role per generation and kind: it pulls only that kind's images of the generation's set, writes only its
# log group, reads only its secrets, and may use the stage key only through Secrets Manager for exactly those.
locals {
  kind_images  = { for k, v in local.generation_kinds : k => distinct([for n in v.names : local.container_images[n]]) }
  kind_repos   = { for k, v in local.generation_kinds : k => distinct(compact([for i in local.kind_images[k] : var.registry.repository_arns["${v.images}/${i}"]])) }
  kind_secrets = { for k, v in local.generation_kinds : k => distinct(flatten([for n in v.names : [for s in(local.slot_specs["${v.generation}-1"][n].secrets == null ? [] : local.slot_specs["${v.generation}-1"][n].secrets) : local.slot_secrets[s[1]]]])) }
}

resource "aws_iam_role" "slot_execution" {
  for_each           = local.ecs_generation_kinds
  name_prefix        = "bbb-${local.stage}-${each.value.generation}-${each.value.kind}-e-"
  description        = "scalable-bigbluebutton ${local.stage}: ECS task execution role (${join(", ", local.kind_images[each.key])})"
  assume_role_policy = local.task_trust
  tags               = { "bbb:generation" = each.value.generation }
}

resource "aws_iam_role_policy" "slot_execution" {
  for_each = local.ecs_generation_kinds
  name     = "execution"
  role     = aws_iam_role.slot_execution[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      # No ECR right at all when every image comes straight from Docker Hub (no dockerHubCredentialArn).
      slice([
        { Effect = "Allow", Action = var.registry.pull.repository_actions, Resource = local.kind_repos[each.key] },
        { Effect = "Allow", Action = var.registry.pull.authorization_actions, Resource = "*" },
      ], 0, length(local.kind_repos[each.key]) == 0 ? 0 : 2),
      [
        { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.slot[each.key].arn}:*" },
        {
          Effect   = "Allow"
          Action   = "kms:Decrypt"
          Resource = var.data.key_arn
          Condition = { StringEquals = {
            "kms:ViaService"                  = "secretsmanager.${local.region}.amazonaws.com"
            "kms:EncryptionContext:SecretARN" = local.kind_secrets[each.key]
          } }
        },
        { Effect = "Allow", Action = ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"], Resource = local.kind_secrets[each.key] },
        local.log_key_statement,
      ],
    )
  })
}

# The host of a slot: ECS AMI, IMDSv2 only, an encrypted gp3 root volume, a public IPv4 for the media, its
# cloud-config, detailed monitoring for the scaler's CPU signal.
resource "aws_launch_template" "slot" {
  #checkov:skip=CKV_AWS_88:BigBlueButton media (WebRTC over UDP) goes straight to the host, which needs a public IPv4; the security group admits TCP only from the ALBs.
  for_each      = local.ecs_slots
  name_prefix   = "bbb-${local.stage}-${each.key}-"
  image_id      = local.ecs_ami
  instance_type = var.config.bbb.instanceType

  iam_instance_profile {
    arn = aws_iam_instance_profile.slot[each.value.generation].arn
  }

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  monitoring {
    enabled = true
  }

  # The AWS managed EBS key: Auto Scaling's service-linked role may use it without a grant in the stage key.
  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = 130
      volume_type           = "gp3"
      encrypted             = "true"
      delete_on_termination = "true"
    }
  }

  network_interfaces {
    device_index                = 0
    associate_public_ip_address = "true"
    security_groups             = [var.network.security_group_ids["bbbHost"]]
    delete_on_termination       = "true"
  }

  user_data = base64gzip(local.slot_cloud_config[each.key])

  dynamic "tag_specifications" {
    for_each = ["instance", "volume"]
    content {
      resource_type = tag_specifications.value
      tags          = { project = "scalable-bigbluebutton", stage = local.stage, owner = var.config.tags.owner, "bbb:generation" = each.value.generation, "bbb:slot" = each.key }
    }
  }

  lifecycle {
    precondition {
      condition     = startswith(local.slot_cloud_config[each.key], "#cloud-config\n") && length(local.unfilled) == 0
      error_message = "assets/bbb-host/cloud-config.yaml must start with #cloud-config, and it and its assets may name only cluster, slot, write_files, stun_servers and greenlight_host; unknown: ${jsonencode(local.unfilled)}"
    }
    precondition {
      condition     = length(base64gzip(local.slot_cloud_config[each.key])) < 16384 * 0.75
      error_message = "The user data of ${each.key} uses more than 75 % of the 16 KB EC2 allows (USER_DATA_LIMIT, USER_DATA_HEADROOM)."
    }
  }
}

# TLS ends at the ALBs: HTTPS to Caddy on 8443, health through nginx to bbb-web. One target
# group per ALB, because a target group belongs to at most one load balancer.
resource "aws_lb_target_group" "slot" {
  for_each             = merge([for s, v in local.slots : { "${s}/public" = v, "${s}/internal" = v }]...)
  vpc_id               = var.network.vpc_id
  target_type          = local.eks ? "ip" : "instance"
  protocol             = "HTTPS"
  port                 = local.ports.bbbHost
  deregistration_delay = "30"
  # Platform eks: the tag the TargetGroupBinding of the slot asks for (EKS_CLUSTER_NAME_TAG of eks-media-stack.ts).
  tags = merge({ "bbb:generation" = each.value.generation, "bbb:slot" = split("/", each.key)[0] }, local.eks ? { "eks:eks-cluster-name" = var.cluster.eks.cluster_name } : {})

  health_check {
    path                = "/bigbluebutton/api"
    protocol            = "HTTPS"
    port                = "traffic-port"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  stickiness {
    type    = "lb_cookie"
    enabled = false
  }
}

# The host rule gN-k.bbb.<domain> on each ALB, priority 100 x generation number + k. The listeners come from the
# Frontend layer; until then there are no rules (a known difference of tools/parity-check.mjs).
resource "aws_lb_listener_rule" "slot" {
  for_each     = var.listeners == null ? {} : merge([for s, v in local.slots : { "${s}/public" = merge(v, { listener = var.listeners.public }), "${s}/internal" = merge(v, { listener = var.listeners.internal }) }]...)
  listener_arn = each.value.listener
  priority     = 100 * each.value.number + each.value.k

  condition {
    host_header {
      values = [each.value.domain]
    }
  }

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.slot[each.key].arn
  }
}

# 0 or 1 instance in one subnet, EC2 health only, no desired capacity (only the scaler sets it). The termination hook
# holds a host with meetings; a warm slot has a stopped instance in its pool and the warm-up hook.
resource "aws_autoscaling_group" "slot" {
  for_each = local.ecs_slots
  # The prefix CloudFormation gives the groups of the stack Bbb-<stage>-Media: the scaler's lifecycle rule matches it
  # (modules/scaler).
  name_prefix               = "Bbb-${local.stage}-Media-${each.key}-"
  min_size                  = 0
  max_size                  = 1
  vpc_zone_identifier       = [var.network.public_subnet_ids[each.value.index % 2]]
  health_check_type         = "EC2"
  target_group_arns         = [aws_lb_target_group.slot["${each.key}/public"].arn, aws_lb_target_group.slot["${each.key}/internal"].arn]
  wait_for_capacity_timeout = "0"
  # As in CDK: no scale-in protection; a host with meetings leaves only through the termination hook.
  protect_from_scale_in = false

  launch_template {
    id      = aws_launch_template.slot[each.key].id
    version = aws_launch_template.slot[each.key].latest_version
  }

  # The hooks exist before the first instance (the warm pool's launches at creation). Afterwards they are
  # aws_autoscaling_lifecycle_hook.slot's: initial_lifecycle_hook is read only at creation and forces a new group on
  # any change (provider 6.72, ForceNew), which would terminate the host and end its meetings.
  dynamic "initial_lifecycle_hook" {
    for_each = local.slot_hooks[each.key]
    content {
      name                 = initial_lifecycle_hook.value.name
      lifecycle_transition = initial_lifecycle_hook.value.transition
      heartbeat_timeout    = initial_lifecycle_hook.value.heartbeat_seconds
      default_result       = initial_lifecycle_hook.value.default_result
    }
  }

  dynamic "warm_pool" {
    for_each = each.value.warm ? [1] : []
    content {
      pool_state                  = "Stopped"
      min_size                    = 0
      max_group_prepared_capacity = 1
    }
  }

  dynamic "tag" {
    for_each = { project = "scalable-bigbluebutton", stage = local.stage, owner = var.config.tags.owner, "bbb:generation" = each.value.generation, "bbb:slot" = each.key }
    content {
      key                 = tag.key
      value               = tag.value
      propagate_at_launch = true
    }
  }

  lifecycle {
    ignore_changes = [initial_lifecycle_hook]
  }
}

# The hooks of every slot group (TERMINATION_HOOK and WARM_UP_HOOK of bbb-slot-generation.ts), managed after creation:
# a new heartbeat, or the warm-up hook of a slot that becomes warm, reaches the existing group
# in place, as CloudFormation updates LifecycleHookSpecificationList. PutLifecycleHook creates or updates, so the first
# apply puts the hooks initial_lifecycle_hook made once more, unchanged. Shortcut: a slot that becomes warm on an
# existing group gets its warm pool in the group's update and its warm-up hook a moment later (terraform/README.md).
resource "aws_autoscaling_lifecycle_hook" "slot" {
  for_each               = merge([for s, hooks in local.slot_hooks : { for h in hooks : "${s}/${h.name}" => merge(h, { slot = s }) } if !local.eks]...)
  name                   = each.value.name
  autoscaling_group_name = aws_autoscaling_group.slot[each.value.slot].name
  lifecycle_transition   = each.value.transition
  heartbeat_timeout      = each.value.heartbeat_seconds
  default_result         = each.value.default_result
}

# One task definition per slot and kind in host network mode (daemon() of bbb-slot-generation.ts).
locals {
  task_volumes = { for st, t in local.ecs_slot_tasks : st => distinct(flatten([for n in t.names : [for m in local.host_mounts : m.host if contains(m.containers, n)]])) }
  # One volume per host path; a host file may be mounted at two paths (no-access-log.nginx).
  volume_name = { for h in distinct([for m in local.host_mounts : m.host]) : h => "host${replace(h, "/[^a-zA-Z0-9]+/", "-")}" }
  task_containers = { for st, t in local.ecs_slot_tasks : st => [for n in t.names : {
    name              = n
    image             = var.registry.images["${t.images}/${local.container_images[n]}"]
    memoryReservation = local.slot_specs[t.slot][n].memory
    # The one-off containers run once and end; every other container restarts in place.
    essential              = !contains(local.one_off, n)
    restartPolicy          = contains(local.one_off, n) ? null : { enabled = true, restartAttemptPeriod = 60 }
    readonlyRootFilesystem = contains(["wait-for-base", "default-presentation"], n) ? true : null
    entryPoint = (n == "wait-for-base" ? ["/bin/sh", "-c", local.start_wait] : n == "livekit" ? ["/bin/sh", "-c", local.livekit_start, "livekit"]
      : n == "default-presentation" ? ["/bin/sh", "-c", local.default_presentation_start] : n == "recordings" ? ["/bin/sh", "-c", local.recordings_start, "recordings"]
    : n == "bbb-web" && local.collabora ? ["/bin/sh", "-c", local.bbb_web_start, "bbb-web"] : null)
    command     = local.slot_specs[t.slot][n].command
    environment = local.slot_specs[t.slot][n].environment == null ? [] : [for k in local.environment_order[n] : { name = k, value = local.slot_specs[t.slot][n].environment[k] }]
    secrets     = local.slot_specs[t.slot][n].secrets == null ? null : [for s in local.slot_specs[t.slot][n].secrets : { name = s[0], valueFrom = local.slot_secrets[s[1]] }]
    extraHosts  = local.extra_hosts
    # ECS returns these lists, empty, for every container; written out so that a plan after the apply is empty.
    portMappings   = []
    systemControls = []
    volumesFrom    = []
    linuxParameters = {
      initProcessEnabled = !contains(local.one_off, n)
      # The start wait needs no capability; every other container loses NET_RAW, which in the host network namespace
      # reads lo and eth0.
      capabilities = n == t.names[0] ? { add = ["NET_ADMIN"], drop = ["ALL"] } : contains(local.one_off, n) ? { add = [], drop = ["ALL"] } : { add = coalesce(local.slot_specs[t.slot][n].capabilities, []), drop = ["NET_RAW"] }
      tmpfs        = local.slot_specs[t.slot][n].tmpfs == null ? null : [for p in local.slot_specs[t.slot][n].tmpfs : { containerPath = p, size = 256 }]
    }
    healthCheck = local.slot_specs[t.slot][n].health == null ? null : { command = local.slot_specs[t.slot][n].health, interval = 10, timeout = 5, retries = 6, startPeriod = 30 }
    logConfiguration = {
      logDriver = "awslogs"
      options   = merge({ "awslogs-group" = aws_cloudwatch_log_group.slot["${t.generation}/${t.kind}"].name, "awslogs-stream-prefix" = t.slot, "awslogs-region" = local.region }, local.log_mode)
    }
    mountPoints = concat(
      [for m in local.host_mounts : { sourceVolume = local.volume_name[m.host], containerPath = m.path, readOnly = try(m.readOnly, false) } if contains(m.containers, n)],
      n == "recordings" ? [{ sourceVolume = "spool", containerPath = "/mnt/spool", readOnly = false }] : [],
      n == "recordings" && local.off_host ? [{ sourceVolume = "handoff", containerPath = "/mnt/handoff", readOnly = false }] : [],
    )
    # Every container waits for the init container, the meet task's services for the start wait, and each for the
    # healthy containers of this task it names.
    dependsOn = n == t.names[0] ? null : concat([{ containerName = t.names[0], condition = "SUCCESS" }],
      contains(t.names, "wait-for-base") && !contains(local.one_off, n) ? [{ containerName = "wait-for-base", condition = "SUCCESS" }] : [],
      [for w in local.slot_specs[t.slot][n].waits : { containerName = w, condition = "HEALTHY" } if contains(t.names, w)],
      # bbb-web loads the default presentation at each meeting start: after default-presentation ended, also on failure.
    n == "bbb-web" && contains(t.names, "default-presentation") ? [{ containerName = "default-presentation", condition = "COMPLETE" }] : [])
  }] }
}

resource "aws_ecs_task_definition" "slot" {
  for_each                 = local.ecs_slot_tasks
  family                   = "bbb-${local.stage}-${each.value.kind}-${each.value.slot}"
  network_mode             = "host"
  requires_compatibilities = ["EC2"]
  execution_role_arn       = aws_iam_role.slot_execution["${each.value.generation}/${each.value.kind}"].arn
  task_role_arn            = aws_iam_role.slot_task["${each.value.generation}/${each.value.kind}"].arn
  container_definitions    = jsonencode(local.task_containers[each.key])
  tags                     = { "bbb:generation" = each.value.generation, "bbb:slot" = each.value.slot }

  dynamic "volume" {
    for_each = local.task_volumes[each.key]
    content {
      name      = local.volume_name[volume.value]
      host_path = volume.value
    }
  }

  # The recording chain hands published recordings to Scalelite through the spool access point (TLS, IAM).
  dynamic "volume" {
    for_each = contains(each.value.names, "recordings") ? [1] : []
    content {
      name = "spool"
      efs_volume_configuration {
        file_system_id     = var.data.file_system.id
        transit_encryption = "ENABLED"
        authorization_config {
          access_point_id = var.data.file_system.access_points["spool"].id
          iam             = "ENABLED"
        }
      }
    }
  }

  # recording.offHost: recording-handoff.rb copies each archived recording to the hand-off access point (TLS, IAM).
  dynamic "volume" {
    for_each = contains(each.value.names, "recordings") && local.off_host ? [1] : []
    content {
      name = "handoff"
      efs_volume_configuration {
        file_system_id     = var.data.file_system.id
        transit_encryption = "ENABLED"
        authorization_config {
          access_point_id = var.data.file_system.access_points["handoff"].id
          iam             = "ENABLED"
        }
      }
    }
  }

  lifecycle {
    precondition {
      condition     = length(each.value.names) <= 10
      error_message = "${each.key} has ${length(each.value.names)} containers; ECS allows 10 (MAX_CONTAINERS)."
    }
  }
}

# One daemon service per slot and kind, placed only on the slot's host. A generation's services are created once and
# never updated (generations.lock.json): a change would restart the host's tasks and end its meetings.
resource "aws_ecs_service" "slot" {
  for_each                           = local.ecs_slot_tasks
  name                               = "bbb-${local.stage}-${each.value.kind}-${each.value.slot}"
  cluster                            = var.cluster.cluster_arn
  task_definition                    = aws_ecs_task_definition.slot[each.key].arn
  launch_type                        = "EC2"
  scheduling_strategy                = "DAEMON"
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100
  enable_execute_command             = var.config.debugAccess
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"
  tags                               = { "bbb:generation" = each.value.generation, "bbb:slot" = each.value.slot }

  placement_constraints {
    type       = "memberOf"
    expression = "attribute:bbb-slot == ${each.value.slot}"
  }

  # The meet task reads the stored default.pdf at its start (presentation.tf).
  depends_on = [aws_iam_role_policy.slot_task, aws_lambda_invocation.default_presentation]
}
