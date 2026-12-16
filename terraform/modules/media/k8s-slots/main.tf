# The slot objects of one BigBlueButton generation on platform eks (landing E06), the counterpart of slotManifests()
# in cdk/lib/k8s-slots.ts: per generation its service account, its host files as one ConfigMap, its SecretProviderClass
# and, while it records, the EFS volumes of the spool (and of the hand-off with recording.offHost); per slot gN-k a
# Service, a PodDisruptionBudget, a Deployment of 0 replicas and two TargetGroupBindings. The pod runs what the ECS tasks
# of the slot run (slots.tf slot_specs), with the differences k8s-slots.ts lists. tools/parity-check.mjs compares this
# module's objects with the CDK app's for the same configuration and values.
# The media module calls this module per generation with platform eks (modules/media/eks.tf, landing E06b).
# shortcut: the container specs below repeat slots.tf slot_specs instead of sharing them; tools/parity-check.mjs
# compares the objects with the CDK app's. Share them when the ECS line changes a container next.

locals {
  g         = var.generation
  root      = "${path.module}/../../../.."
  stage     = var.config.stage
  off_host  = try(var.config.recording.offHost, false)
  collabora = try(var.config.collabora.enabled, false)
  grace     = var.config.eks.forcedDrainHours * 3600
  namespace = "bbb-media"
  part_of   = { "app.kubernetes.io/part-of" = "scalable-bigbluebutton", "app.kubernetes.io/managed-by" = "bbb-applier" }
  names = {
    config_map = "bbb-${local.g}-host-files", secrets = "bbb-${local.g}-secrets", account = "bbb-${local.g}-slot",
    spool      = "bbb-${local.g}-spool", handoff = "bbb-${local.g}-handoff",
  }
  # SlotSecret in the order of cdk/lib/bbb-slot-generation.ts.
  secret_names = ["bbb", "postgres", "hasura", "livekit", "livekitKeys", "turn", "defaultPresentation"]
  zones        = ["eu-central-1a", "eu-central-1b"]
  config_root  = "/etc/bbb/"
  efs_capacity = "5Gi"

  # The host side, as slots.tf reads it (assets/bbb-host/host-files.json).
  host_dir    = "${local.root}/assets/bbb-host"
  host_layout = jsondecode(file("${local.host_dir}/host-files.json"))
  host_files  = [for f in local.host_layout.files : f if local.off_host || !try(f.offHost, false)]
  host_mounts = [for m in local.host_layout.mounts : m if local.off_host || !try(m.offHost, false)]
  # The empty placeholder a container fills (default.pdf): an emptyDir of the pod, not part of the ConfigMap.
  writable     = [for f in local.host_files : f.host if try(f.empty, false) && anytrue([for m in local.host_mounts : m.host == f.host && !try(m.readOnly, false)])]
  config_files = [for f in local.host_files : f if !contains(local.writable, f.host)]
  stun_servers = ["global.stun.twilio.com:3478"]
  file_content = { for f in local.config_files : f.host => (
    try(f.empty, false) ? "" : try(f.upstream, null) != null ? var.upstream_files[f.upstream]
    : replace(replace(file("${local.host_dir}/${f.asset}"), "$${stun_servers}", jsonencode(local.stun_servers)), "$${greenlight_host}", "conference.${var.config.domain}")
  ) }
  unfilled   = flatten([for f in local.host_layout.files : try(f.asset, null) == null ? [] : regexall("\\$\\{(\\w+)\\}", replace(replace(file("${local.host_dir}/${f.asset}"), "$${stun_servers}", ""), "$${greenlight_host}", ""))])
  config_key = { for f in local.host_files : f.host => replace(trimprefix(f.host, local.config_root), "/", "_") }

  # The scripts of bbb-slot-generation.ts (as slots.tf, turn.tf and presentation.tf write them).
  presentation = jsondecode(file("${local.root}/automation/dist/environment.json")).defaultPresentation
  default_presentation_start = chomp(<<-EOT
    if printf '%s' "$DEFAULT_PRESENTATION" | base64 -d 2> /dev/null > /out/default.pdf && printf '%s  %s\n' ${local.presentation.sha256} /out/default.pdf | sha256sum -c -s; then
      echo "default-presentation: /www/default.pdf written (${local.presentation.bytes} bytes, SHA-256 ${local.presentation.sha256})"
    else
      : > /out/default.pdf
      echo "default-presentation: the stored default.pdf is missing or its SHA-256 is not ${local.presentation.sha256}; meetings start without the default slide" >&2
      exit 1
    fi
    EOT
  )
  livekit_start = chomp(<<-EOT
    token=$(printf 'PUT /latest/api/token HTTP/1.0\r\nHost: 169.254.169.254\r\nX-aws-ec2-metadata-token-ttl-seconds: 60\r\n\r\n' | nc -w 5 169.254.169.254 80 | tail -n 1)
    ip=$(wget -q -T 5 -O - --header "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/public-ipv4)
    case $ip in *[!0-9.]*) ip= ;; esac
    if ! printf '%s\n' "$ip" | grep -Eqx '[0-9]{1,3}(\.[0-9]{1,3}){3}'; then echo "livekit: no public IPv4 from the instance metadata (IMDSv2), not starting" >&2; exit 1; fi
    exec /livekit-server --node-ip "$ip" "$@"
    EOT
  )
  # RECORDINGS_START and RECORDINGS_LIVENESS (k8s-slots.ts) of landing F15, PE2e-F2: the watched directories before the
  # image's entry point, and a liveness probe that restarts the container when rap_starter or rap_caption_inbox is
  # not running (supervisorctl status ends with 3 on STOPPED, EXITED or FATAL); its grace cuts preStop to 60 s.
  recordings_start    = join("\n", ["set -e", "mkdir -p /var/bigbluebutton/recording/status/ended /var/bigbluebutton/recording/status/archived /var/bigbluebutton/recording/status/recorded /var/bigbluebutton/captions/inbox", "exec /entrypoint.sh"])
  recordings_liveness = { exec = { command = ["supervisorctl", "status", "rap_starter", "rap_caption_inbox"] }, initialDelaySeconds = 120, periodSeconds = 60, timeoutSeconds = 30, failureThreshold = 3, terminationGracePeriodSeconds = 60 }
  office_convert_path = "/usr/share/bbb-libreoffice-conversion/convert.sh"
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
  turn_host = var.config.turn.hosts > 0 ? "${var.config.turn.label}.${var.config.domain}" : ""
  # EXTRA_HOSTS of cdk/lib/bbb-host.ts as hostAliases: one address each.
  host_aliases = [for h in [
    ["host.docker.internal", "10.7.7.1"], ["bbb-web", "10.7.7.2"], ["redis", "10.7.7.5"], ["apps-akka", "10.7.7.15"], ["greenlight", "10.7.7.21"],
    ["postgres", "10.7.7.22"], ["bbb-shared-notes-server", "10.7.7.23"], ["bbb-graphql-actions", "10.7.7.30"], ["bbb-graphql-server", "10.7.7.31"],
    ["bbb-graphql-middleware", "10.7.7.32"], ["nginx", "10.7.7.34"], ["webrtc-sfu", "10.7.7.40"],
  ] : { ip = h[1], hostnames = [h[0]] }]
  container_images = {
    "init-lo"            = "alpine", "default-presentation" = "alpine", redis = "redis", postgres = "postgres", caddy = "bbb-caddy", nginx = "bbb-nginx", livekit = "bbb-livekit",
    "shared-notes"       = "bbb-shared-notes-server", "export-annotations" = "bbb-export-annotations", recordings = "bbb-recordings",
    "webrtc-recorder"    = "bbb-webrtc-recorder", "bbb-web" = "bbb-web", "apps-akka" = "bbb-apps-akka", "graphql-server" = "bbb-graphql-server",
    "graphql-middleware" = "bbb-graphql-middleware", "graphql-actions" = "bbb-graphql-actions", "webrtc-sfu" = "bbb-webrtc-sfu",
  }

  # podContainerNames() of k8s-slots.ts: wait-for-base is gone, redis and postgres are sidecars.
  init     = ["init-lo", "default-presentation"]
  sidecars = ["redis", "postgres"]
  main     = [for n in ["caddy", "nginx", "livekit", "shared-notes", "export-annotations", "recordings", "webrtc-recorder", "bbb-web", "apps-akka", "graphql-server", "graphql-middleware", "graphql-actions", "webrtc-sfu"] : n if var.recording || !contains(["recordings", "webrtc-recorder"], n)]
  pod      = concat(local.init, local.sidecars, local.main)

  slots = [for i in range(var.config.bbb.maxHosts) : { name = "${local.g}-${i + 1}", zone = local.zones[i % 2], domain = "${local.g}-${i + 1}.bbb.${var.config.domain}" }]

  # containers() of bbb-slot-generation.ts per slot: command (ECS entry point), args (ECS command), env in order,
  # secrets in order ([variable, SlotSecret]), tmpfs, startup probe (ECS health check without CMD). Landing F13
  # (PE2d-F10): postgres runs with log_min_error_statement panic, so its log holds no statement text after an error;
  # landing F16 (PE2f-N1): log_error_verbosity terse, so an error writes no DETAIL, HINT, QUERY or CONTEXT line.
  specs = { for s in local.slots : s.name => {
    "init-lo"              = { memory = 16, command = null, args = ["ip", "addr", "replace", "10.7.7.1/24", "dev", "lo"], env = [], secrets = [], tmpfs = [], probe = null }
    "default-presentation" = { memory = 16, command = ["/bin/sh", "-c", "(\n${local.default_presentation_start}\n) || true"], args = null, env = [], secrets = [["DEFAULT_PRESENTATION", "defaultPresentation"]], tmpfs = [], probe = null }
    redis                  = { memory = 128, command = null, args = ["valkey-server", "--bind", "10.7.7.5", "--protected-mode", "no", "--dir", "/data", "--appendonly", "yes"], env = [], secrets = [], tmpfs = [], probe = ["valkey-cli", "-h", "10.7.7.5", "ping"] }
    postgres               = { memory = 256, command = null, args = ["postgres", "-c", "listen_addresses=10.7.7.22", "-c", "log_min_error_statement=panic", "-c", "log_error_verbosity=terse"], env = [["POSTGRES_USER", "postgres"]], secrets = [["POSTGRES_PASSWORD", "postgres"]], tmpfs = [], probe = ["pg_isready", "-h", "10.7.7.22", "-U", "postgres"] }
    caddy                  = { memory = 64, command = null, args = null, env = [], secrets = [], tmpfs = [], probe = null }
    nginx                  = { memory = 128, command = null, args = null, env = [], secrets = [], tmpfs = ["/tmp"], probe = null }
    livekit                = { memory = 512, command = ["/bin/sh", "-c", local.livekit_start, "livekit"], args = ["--config", "/etc/livekit/livekit.yaml"], env = [], secrets = [["LIVEKIT_KEYS", "livekitKeys"]], tmpfs = [], probe = null }
    "shared-notes"         = { memory = 256, command = null, args = null, env = [], secrets = [["POSTGRES_PASSWORD", "postgres"]], tmpfs = [], probe = null }
    "export-annotations"   = { memory = 256, command = null, args = null, env = [["NODE_OPTIONS", "--import=/etc/bbb-preload/redact-upload-token.mjs"]], secrets = [], tmpfs = ["/tmp"], probe = null }
    recordings             = { memory = 1024, command = ["/bin/sh", "-c", local.recordings_start, "recordings"], args = null, env = [for e in [["DOMAIN", s.domain], ["HANDOFF_STAGE", local.stage]] : e if e[0] == "DOMAIN" || local.off_host], secrets = [["SHARED_SECRET", "bbb"]], tmpfs = ["/var/log/bigbluebutton", "/tmp"], probe = null }
    "webrtc-recorder"      = { memory = 256, command = null, args = null, env = [["BBBRECORDER_LIVEKIT_APIKEY", "bbb"], ["BBBRECORDER_LIVEKIT_HOST", "ws://10.7.7.1:7880"], ["BBBRECORDER_LOG_LEVEL", "info"]], secrets = [["BBBRECORDER_LIVEKIT_APISECRET", "livekit"]], tmpfs = [], probe = null }
    "bbb-web" = {
      memory = 1024, command = local.collabora ? ["/bin/sh", "-c", local.bbb_web_start, "bbb-web"] : null, args = null, secrets = [["SHARED_SECRET", "bbb"], ["TURN_SECRET", "turn"]], tmpfs = [], probe = null
      env = concat([
        ["DOMAIN", s.domain], ["ENABLE_RECORDING", tostring(var.recording)], ["ENABLE_LEARNING_DASHBOARD", "true"], ["IGNORE_TLS_CERT_ERRORS", "false"],
        ["STUN_SERVER", local.turn_host == "" ? "" : "stun:${local.turn_host}:3478"], ["TURN_HOST", local.turn_host],
        ["WELCOME_MESSAGE", ""], ["WELCOME_FOOTER", ""], ["DEFAULT_DIAL_ACCESS_NUMBER", ""], ["SPRING_APPLICATION_JSON", local.bbb_web_log_levels],
      ], [for e in [["COLLABORA_URL", "https://collabora.${var.config.domain}/cool"]] : e if local.collabora])
    }
    "apps-akka"          = { memory = 1024, command = null, args = null, env = [["DOMAIN", s.domain], ["JAVA_OPTS", "-Dpekko.loglevel=WARNING -Dhttp.interface=10.7.7.15"]], secrets = [["SHARED_SECRET", "bbb"], ["POSTGRES_PASSWORD", "postgres"]], tmpfs = [], probe = null }
    "graphql-server"     = { memory = 512, command = null, args = null, env = [["POSTGRES_USER", "postgres"]], secrets = [["POSTGRES_PASSWORD", "postgres"], ["HASURA_GRAPHQL_ADMIN_SECRET", "hasura"]], tmpfs = [], probe = null }
    "graphql-middleware" = { memory = 256, command = null, args = null, env = [], secrets = [], tmpfs = [], probe = null }
    "graphql-actions"    = { memory = 256, command = null, args = null, env = [], secrets = [], tmpfs = [], probe = null }
    "webrtc-sfu"         = { memory = 512, command = null, args = null, env = [["MEDIA_SERVER_ADAPTERS", "[]"]], secrets = [["LIVEKIT_SECRET", "livekit"]], tmpfs = [], probe = null }
  } }

  slug = { for h in distinct([for m in local.host_mounts : m.host]) : h => lower(replace(replace(h, "/^/(etc|var/lib)/bbb//", ""), "/[^a-zA-Z0-9]+/", "-")) }
  # The volume mounts of each container: its host mounts in the order of host-files.json, its tmpfs, the spool and the
  # hand-off (recordings), the SecretProviderClass (default-presentation).
  mounts = { for c in local.pod : c => concat(
    [for m in local.host_mounts : merge(
      {
        name      = startswith(m.host, "/var/lib/bbb/") ? "data-${local.slug[m.host]}" : contains(local.writable, m.host) ? "out-${local.slug[m.host]}" : "host-files"
        mountPath = contains(local.writable, m.host) && !try(m.readOnly, false) ? dirname(m.path) : m.path
      },
      # A config file: its path below /etc/bbb; a reader of the placeholder: its one file.
      { for k, v in { subPath = contains(local.writable, m.host) ? basename(m.host) : trimprefix(m.host, local.config_root) } : k => v if !startswith(m.host, "/var/lib/bbb/") && (try(m.readOnly, false) || !contains(local.writable, m.host)) },
      { for k, v in { readOnly = true } : k => v if !startswith(m.host, "/var/lib/bbb/") && (try(m.readOnly, false) || !contains(local.writable, m.host)) },
    ) if contains(m.containers, c)],
    [for i, p in local.specs[local.slots[0].name][c].tmpfs : { name = "tmp-${c}-${i + 1}", mountPath = p }],
    [for x in [{ name = "spool", mountPath = "/mnt/spool" }] : x if c == "recordings" && var.recording],
    [for x in [{ name = "handoff", mountPath = "/mnt/handoff" }] : x if c == "recordings" && var.recording && local.off_host],
    [for x in [{ name = "secrets", mountPath = "/mnt/secrets-store", readOnly = true }] : x if c == "default-presentation"],
  ) }
  volume_defs = merge(
    { for m in local.host_mounts : "data-${local.slug[m.host]}" => { name = "data-${local.slug[m.host]}", emptyDir = {} } if startswith(m.host, "/var/lib/bbb/") },
    { for h in local.writable : "out-${local.slug[h]}" => { name = "out-${local.slug[h]}", emptyDir = {} } },
    { "host-files" = { name = "host-files", configMap = { name = local.names.config_map, items = [for f in local.config_files : { key = local.config_key[f.host], path = trimprefix(f.host, local.config_root) }] } } },
    merge([for c in local.pod : { for i, p in local.specs[local.slots[0].name][c].tmpfs : "tmp-${c}-${i + 1}" => { name = "tmp-${c}-${i + 1}", emptyDir = { medium = "Memory", sizeLimit = "256Mi" } } }]...),
    { spool = { name = "spool", persistentVolumeClaim = { claimName = local.names.spool } } },
    { handoff = { name = "handoff", persistentVolumeClaim = { claimName = local.names.handoff } } },
    { secrets = { name = "secrets", csi = { driver = "secrets-store.csi.k8s.io", readOnly = true, volumeAttributes = { secretProviderClass = local.names.secrets } } } },
  )
  used    = distinct(flatten([for c in local.pod : [for m in local.mounts[c] : m.name]]))
  volumes = [for n in sort(local.used) : local.volume_defs[n]]

  capabilities = { for c in local.pod : c => merge({ drop = contains(local.init, c) ? ["ALL"] : ["NET_RAW"] }, { for k, v in { add = ["NET_ADMIN"] } : k => v if c == "init-lo" }) }
  containers = { for s in local.slots : s.name => { for c in local.pod : c => merge(
    { name = c, image = var.images[local.container_images[c]] },
    { for k, v in { command = local.specs[s.name][c].command } : k => v if v != null },
    { for k, v in { args = local.specs[s.name][c].args } : k => v if v != null },
    { for k, v in { env = concat(
      [for e in local.specs[s.name][c].env : { name = e[0], value = e[1] }],
      [for e in local.specs[s.name][c].secrets : { name = e[0], valueFrom = { secretKeyRef = { name = local.names.secrets, key = e[1] } } }],
    ) } : k => v if length(v) > 0 },
    { resources = { requests = { memory = "${local.specs[s.name][c].memory}Mi" } } },
    { securityContext = merge({ capabilities = local.capabilities[c] }, { for k, v in { readOnlyRootFilesystem = true } : k => v if c == "default-presentation" }) },
    { for k, v in { restartPolicy = "Always" } : k => v if contains(local.sidecars, c) },
    { for k, v in { startupProbe = { exec = { command = local.specs[s.name][c].probe }, periodSeconds = 10, timeoutSeconds = 5, failureThreshold = 9 } } : k => v if local.specs[s.name][c].probe != null },
    { for k, v in { livenessProbe = local.recordings_liveness } : k => v if c == "recordings" },
    { for k, v in { lifecycle = { preStop = { sleep = { seconds = local.grace } } } } : k => v if contains(local.main, c) },
    { for k, v in { volumeMounts = local.mounts[c] } : k => v if length(v) > 0 },
  ) } }

  meta = { for n in ["account", "config_map", "secrets", "spool", "handoff"] : n => { name = local.names[n], namespace = local.namespace, labels = merge(local.part_of, { "bbb-generation" = local.g }) } }
  efs = { for n, ap in { spool = var.access_points.spool, handoff = var.access_points.handoff } : n => [
    {
      apiVersion = "v1", kind = "PersistentVolume", metadata = { name = local.names[n], labels = merge(local.part_of, { "bbb-generation" = local.g }) }
      spec = {
        capacity     = { storage = local.efs_capacity }, volumeMode = "Filesystem", accessModes = ["ReadWriteMany"], persistentVolumeReclaimPolicy = "Retain", storageClassName = ""
        mountOptions = ["tls", "iam"], csi = { driver = "efs.csi.aws.com", volumeHandle = "${var.file_system_id}::${coalesce(ap, "none")}" }
        claimRef     = { namespace = local.namespace, name = local.names[n] }
      }
    },
    {
      apiVersion = "v1", kind = "PersistentVolumeClaim", metadata = local.meta[n]
      spec       = { accessModes = ["ReadWriteMany"], storageClassName = "", volumeName = local.names[n], resources = { requests = { storage = local.efs_capacity } } }
    },
  ] }

  generation_objects = concat(
    [
      { apiVersion = "v1", kind = "ServiceAccount", metadata = local.meta.account, automountServiceAccountToken = false },
      { apiVersion = "v1", kind = "ConfigMap", metadata = local.meta.config_map, data = { for f in local.config_files : local.config_key[f.host] => local.file_content[f.host] } },
      {
        apiVersion = "secrets-store.csi.x-k8s.io/v1", kind = "SecretProviderClass", metadata = local.meta.secrets
        spec = {
          provider      = "aws"
          parameters    = { usePodIdentity = "true", objects = jsonencode([for s in local.secret_names : { objectName = var.secret_arns[s], objectType = "secretsmanager", objectAlias = s }]) }
          secretObjects = [{ secretName = local.names.secrets, type = "Opaque", data = [for s in local.secret_names : { objectName = s, key = s }] }]
        }
      },
    ],
    slice(local.efs.spool, 0, var.recording ? 2 : 0),
    slice(local.efs.handoff, 0, var.recording && local.off_host ? 2 : 0),
  )

  slot_objects = flatten([for s in local.slots : [
    {
      apiVersion = "v1", kind = "Service", metadata = merge(local.meta.account, { name = "slot-${s.name}", labels = merge(local.meta.account.labels, { "bbb-slot" = s.name }) })
      spec       = { selector = { "bbb-slot" = s.name }, ports = [{ name = "https", port = 8443, targetPort = 8443, protocol = "TCP" }] }
    },
    {
      apiVersion = "policy/v1", kind = "PodDisruptionBudget", metadata = merge(local.meta.account, { name = "slot-${s.name}", labels = merge(local.meta.account.labels, { "bbb-slot" = s.name }) })
      spec       = { maxUnavailable = 0, selector = { matchLabels = { "bbb-slot" = s.name } } }
    },
    {
      # The scaler and the generation guard list the slot Deployments by app.kubernetes.io/name (automation
      # src/kube.ts SLOT_SELECTOR), as they list the pods (landing F7). The selector stays bbb-slot alone.
      apiVersion = "apps/v1", kind = "Deployment", metadata = merge(local.meta.account, { name = "slot-${s.name}", labels = merge(local.meta.account.labels, { "app.kubernetes.io/name" = "bbb-slot", "bbb-slot" = s.name }) })
      spec = {
        # The value at creation; on an existing Deployment the applier sends it only with its live value, the scaler
        # owns it (automation src/k8s-apply.ts applied(), landing F11).
        replicas = 0
        strategy = { type = "Recreate" }
        selector = { matchLabels = { "bbb-slot" = s.name } }
        template = {
          metadata = { labels = merge(local.part_of, { "bbb-generation" = local.g, "app.kubernetes.io/name" = "bbb-slot", "bbb-slot" = s.name }), annotations = { "karpenter.sh/do-not-disrupt" = "true" } }
          spec = {
            hostNetwork                   = true
            dnsPolicy                     = "ClusterFirstWithHostNet"
            enableServiceLinks            = false
            serviceAccountName            = local.names.account
            automountServiceAccountToken  = false
            hostAliases                   = local.host_aliases
            nodeSelector                  = { "karpenter.sh/nodepool" = "bbb-${local.g}", "topology.kubernetes.io/zone" = s.zone }
            tolerations                   = [{ key = "bbb-generation", operator = "Equal", value = local.g, effect = "NoSchedule" }]
            affinity                      = { podAntiAffinity = { requiredDuringSchedulingIgnoredDuringExecution = [{ labelSelector = { matchLabels = { "app.kubernetes.io/name" = "bbb-slot" } }, topologyKey = "kubernetes.io/hostname" }] } }
            terminationGracePeriodSeconds = local.grace
            initContainers                = [for c in concat(local.init, local.sidecars) : local.containers[s.name][c]]
            containers                    = [for c in local.main : local.containers[s.name][c]]
            volumes                       = local.volumes
          }
        }
      }
    },
    [for which in ["public", "internal"] : {
      apiVersion = "eks.amazonaws.com/v1", kind = "TargetGroupBinding", metadata = merge(local.meta.account, { name = "slot-${s.name}-${which}", labels = merge(local.meta.account.labels, { "bbb-slot" = s.name }) })
      spec       = { serviceRef = { name = "slot-${s.name}", port = 8443 }, targetGroupARN = var.target_groups[s.name][which], targetType = "ip" }
    }],
  ]])

  manifests = concat(local.generation_objects, local.slot_objects)
}
