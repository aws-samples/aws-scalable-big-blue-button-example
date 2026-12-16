# Platform eks (landing E05), the counterpart of cdk/lib/frontend-eks.ts and cdk/lib/frontend-k8s.ts: the Kubernetes
# workloads of the Frontend layer from the same task specifications as the ECS services (local.tasks, local.environment,
# local.secrets of services.tf), filled into assets/k8s/frontend-*.json and applied by the Cluster layer's applier in
# three calls: everything but Greenlight; then the Job greenlight-setup, which the applier waits for; then Greenlight's
# Deployment and its bindings. No secret value: a secret is its ARN and JSON field, read by the Secrets Store CSI
# driver with the workload's Pod Identity. The add-ons EFS CSI driver (with the Pod Identity of its node plugin) and
# Secrets Store provider, and (landing E09) CloudWatch Observability with the container log groups, versions from
# eks.lock.json. tools/parity-check.mjs compares all of it with the CDK synth.

locals {
  eks       = !local.ecs
  k8s_dir   = "${path.module}/../../../assets/k8s"
  k8s_files = ["frontend-serviceaccount", "frontend-secrets", "frontend-volume", "frontend-networkpolicies", "frontend-service", "frontend-deployment", "frontend-job", "frontend-binding"]
  k8s_raw   = { for f in local.k8s_files : f => file("${local.k8s_dir}/${f}.json") }
  # A placeholder is a whole JSON string "${name}" (cdk/lib/k8s-manifests.ts fill()), as in modules/cluster/k8s.tf.
  k8s_templates = { for f, t in local.k8s_raw : f => replace(t, "/\"\\$\\{([A-Za-z]+)\\}\"/", "$${jsonencode(v.$1)}") }

  # The workloads in the order of frontend-stack.ts specs, then the setup (frontend-k8s.ts K8sWorkload).
  k8s_services   = ["scalelite-api", "scalelite-nginx", "scalelite-poller", "scalelite-recording-importer", "greenlight"]
  k8s_volumes    = ["spool", "recordings", "published", "greenlight"]
  k8s_restricted = { allowPrivilegeEscalation = false, capabilities = { drop = ["ALL"] }, readOnlyRootFilesystem = false }
  # Landing F4, FRONTEND_RUN of frontend-k8s.ts: per workload the user and group of its pods, the paths its image writes
  # as an emptyDir each (seed: an init container of the same image copies the image's files there first) and the pod's
  # sysctls; read from the pinned images (landings/F4.md, cdk/test/fixtures/frontend-images.json). Pod Security
  # "restricted" refuses root; 1000 is FRONTEND_USER, the uid and gid of the access points and Scalelite's user scalelite.
  k8s_greenlight_writable = [
    { volume = "rails-tmp", path = "/usr/src/app/tmp", seed = false },
    { volume = "rails-log", path = "/usr/src/app/log", seed = false },
    { volume = "assets-builds", path = "/usr/src/app/app/assets/builds", seed = false },
    { volume = "public-assets", path = "/usr/src/app/public/assets", seed = false },
  ]
  k8s_run = {
    "scalelite-api"                = { user = 1000, group = 1000, writable = [], sysctls = [] }
    "scalelite-poller"             = { user = 1000, group = 1000, writable = [], sysctls = [] }
    "scalelite-recording-importer" = { user = 1000, group = 1000, writable = [], sysctls = [] }
    # The image's user nginx owns /run/nginx and /var/lib/nginx; the templates listen on port 80 (frontend-k8s.ts).
    "scalelite-nginx"  = { user = 100, group = 101, writable = [{ volume = "nginx-http-d", path = "/etc/nginx/http.d", seed = true }], sysctls = [{ name = "net.ipv4.ip_unprivileged_port_start", value = "80" }] }
    "greenlight"       = { user = 1000, group = 1000, writable = local.k8s_greenlight_writable, sysctls = [] }
    "greenlight-setup" = { user = 1000, group = 1000, writable = local.k8s_greenlight_writable, sysctls = [] }
  }
  k8s_seed_dir = "/seed"
  k8s_pod_security = { for k, r in local.k8s_run : k => merge(
    { runAsNonRoot = true, runAsUser = r.user, runAsGroup = r.group, seccompProfile = { type = "RuntimeDefault" } },
    { for key, val in { sysctls = r.sysctls } : key => val if length(r.sysctls) > 0 },
  ) }
  # The one-off containers of the task definitions (services.tf): ECS command is Kubernetes args, entryPoint is command.
  k8s_init = {
    "scalelite-nginx"              = [{ name = local.nginx_includes.name, image = var.registry.images["scalelite-nginx"], command = null, args = local.nginx_includes_container.command, mounts = [{ volume = local.nginx_includes.name, path = local.nginx_includes.out, readOnly = false }] }]
    "scalelite-recording-importer" = [{ name = local.recording_work_dir.name, image = var.registry.images["scalelite-recording-importer"], command = null, args = local.recording_work_dir_container.command, mounts = [{ volume = "recordings", path = local.mounts.recordings, readOnly = false }] }]
    "greenlight"                   = [{ name = local.quiet_api_log.container, image = var.registry.images["greenlight"], command = local.quiet_api_log.entryPoint, args = null, mounts = [{ volume = local.quiet_api_log.volume, path = local.quiet_api_log.dir, readOnly = false }] }]
  }
  # The task's one-off containers, then the seed containers of k8s_run (frontend-k8s.ts pod()).
  k8s_init_all = { for k, r in local.k8s_run : k => concat(try(local.k8s_init[k], []), [for v in r.writable : {
    name   = "${v.volume}-seed", image = var.registry.images[local.tasks[k].image_key], command = ["cp", "-R", "${v.path}/.", local.k8s_seed_dir], args = null,
    mounts = [{ volume = v.volume, path = local.k8s_seed_dir, readOnly = false }]
  } if v.seed]) }
  k8s_scratch      = { "scalelite-nginx" = [local.nginx_includes.name], "greenlight" = [local.quiet_api_log.volume] }
  k8s_extra_mounts = { "scalelite-nginx" = [{ volume = local.nginx_includes.name, path = local.nginx_includes.dir, readOnly = true }], "greenlight" = [{ volume = local.quiet_api_log.volume, path = local.quiet_api_log.dir, readOnly = true }] }

  k8s_workloads = { for k in concat(local.k8s_services, ["greenlight-setup"]) : k => {
    name        = k
    image       = var.registry.images[local.tasks[k].image_key]
    cpu         = "${floor(local.tasks[k].cpu * 1000 / 1024 + 0.5)}m"
    memory      = "${local.tasks[k].memory}Mi"
    environment = k == "greenlight-setup" ? local.setup_environment : local.environment[k]
    secrets     = local.secrets[k]
    command     = k == "greenlight-setup" ? local.setup.entryPoint : null
    args        = k == "greenlight-setup" ? local.setup.command : null
    health      = local.tasks[k].health == null ? null : slice(local.tasks[k].health, 1, length(local.tasks[k].health))
    start       = local.tasks[k].start
    port        = local.tasks[k].port == null ? null : local.tasks[k].port.container_port
    mounts      = concat([for v in local.tasks[k].volumes : { volume = v.access_point, path = v.path, readOnly = v.read_only }], lookup(local.k8s_extra_mounts, k, []), [for v in local.k8s_run[k].writable : { volume = v.volume, path = v.path, readOnly = false }])
    singleton   = local.tasks[k].singleton
  } }

  # secretObjects() of frontend-k8s.ts: per secret ARN one object, a JSON path per field; jsonencode sorts the keys as
  # the CDK app writes them.
  k8s_secret_objects = { for k, w in local.k8s_workloads : k => format("[%s]", join(",", [for a in distinct([for s in w.secrets : s.arn]) :
    length([for s in w.secrets : s if s.arn == a && s.field == null]) == 0
    ? jsonencode({ jmesPath = [for s in w.secrets : { objectAlias = s.name, path = s.field } if s.arn == a], objectName = a, objectType = "secretsmanager" })
    : jsonencode({ objectAlias = one([for s in w.secrets : s.name if s.arn == a]), objectName = a, objectType = "secretsmanager" })
  ])) }

  # container() and pod() of frontend-k8s.ts.
  # Each value is JSON text, so that workloads of different shapes need no common type.
  k8s_main = { for k, w in local.k8s_workloads : k => jsonencode(merge(
    { name = k, image = w.image },
    { for key, val in { command = w.command, args = w.args } : key => val if val != null },
    { env = concat(
      [for n in sort([for e in w.environment : e.name]) : { name = n, value = one([for e in w.environment : e.value if e.name == n]) }],
      [for n in sort([for s in w.secrets : s.name]) : { name = n, valueFrom = { secretKeyRef = { name = k, key = n } } }],
    ) },
    { resources = { requests = { cpu = w.cpu, memory = w.memory }, limits = { cpu = w.cpu, memory = w.memory } } },
    { for key, val in { ports = [{ name = "http", containerPort = w.port, protocol = "TCP" }] } : key => val if w.port != null },
    { for key, val in {
      startupProbe  = { exec = { command = w.health }, periodSeconds = 30, timeoutSeconds = 10, failureThreshold = ceil(coalesce(w.start, 0) / 30) + 3 }
      livenessProbe = { exec = { command = w.health }, periodSeconds = 30, timeoutSeconds = 10, failureThreshold = 3 }
    } : key => val if w.health != null },
    { securityContext = local.k8s_restricted },
    { volumeMounts = concat([for m in w.mounts : { name = m.volume, mountPath = m.path, readOnly = m.readOnly }], [for s in range(length(w.secrets) > 0 ? 1 : 0) : { name = "secrets-store", mountPath = "/mnt/secrets-store", readOnly = true }]) },
  )) }
  k8s_pod = { for k, w in local.k8s_workloads : k => jsonencode({
    # Landing F5 (frontend-k8s.ts pod()): no docker-link variables of the namespace's Services (SCALELITE_API_PORT).
    serviceAccountName           = k
    automountServiceAccountToken = false
    enableServiceLinks           = false
    nodeSelector                 = { "karpenter.sh/nodepool" = "frontend" }
    restartPolicy                = k == "greenlight-setup" ? "Never" : "Always"
    securityContext              = local.k8s_pod_security[k]
    initContainers = [for i in local.k8s_init_all[k] : merge(
      { name = i.name, image = i.image },
      { for key, val in { command = i.command, args = i.args } : key => val if val != null },
      { securityContext = merge(local.k8s_restricted, { readOnlyRootFilesystem = true }) },
      { volumeMounts = [for m in i.mounts : { name = m.volume, mountPath = m.path, readOnly = m.readOnly }] },
    )]
    containers = [jsondecode(local.k8s_main[k])]
    volumes = concat(
      [for v in distinct([for m in w.mounts : m.volume]) : { name = v, persistentVolumeClaim = { claimName = v } } if !contains(concat(try(local.k8s_scratch[k], []), [for x in local.k8s_run[k].writable : x.volume]), v)],
      [for v in concat(try(local.k8s_scratch[k], []), [for x in local.k8s_run[k].writable : x.volume]) : { name = v, emptyDir = {} }],
      [for s in range(length(w.secrets) > 0 ? 1 : 0) : { name = "secrets-store", csi = { driver = "secrets-store.csi.k8s.io", readOnly = true, volumeAttributes = { secretProviderClass = k } } }],
    )
  }) }

  # BINDINGS of frontend-eks.ts.
  k8s_bindings = [
    { name = "scalelite-nginx", service = "scalelite-nginx", port = local.ports.scaleliteNginx },
    { name = "scalelite-nginx-internal", service = "scalelite-nginx", port = local.ports.scaleliteNginx },
    { name = "greenlight", service = "greenlight", port = local.ports.app },
    { name = "greenlight-internal", service = "greenlight", port = local.ports.app },
  ]
  tpl                 = local.k8s_templates
  k8s_binding_objects = { for b in local.k8s_bindings : b.name => templatestring(local.tpl["frontend-binding"], { v = { name = b.name, service = b.service, port = b.port, targetGroupArn = aws_lb_target_group.this[b.name].arn } }) }
  k8s_deployments = { for k in local.k8s_services : k => templatestring(local.tpl["frontend-deployment"], { v = {
    name     = k
    strategy = jsondecode(local.k8s_workloads[k].singleton ? jsonencode({ type = "Recreate" }) : jsonencode({ type = "RollingUpdate", rollingUpdate = { maxSurge = 1, maxUnavailable = 0 } }))
    pod      = jsondecode(local.k8s_pod[k])
  } }) }

  # frontendBase(), frontendSetup() and frontendGreenlight() of frontend-k8s.ts; filled only with platform eks.
  k8s_base = flatten([for on in(local.eks ? [true] : []) : concat(
    flatten([for k in concat(local.k8s_services, ["greenlight-setup"]) : jsondecode(templatestring(local.tpl["frontend-serviceaccount"], { v = { name = k } }))]),
    flatten([for k in concat(local.k8s_services, ["greenlight-setup"]) : jsondecode(templatestring(local.tpl["frontend-secrets"], { v = {
      name = k, region = local.region, objects = local.k8s_secret_objects[k], secretData = [for s in local.k8s_workloads[k].secrets : { key = s.name, objectName = s.name }]
    } })) if length(local.k8s_workloads[k].secrets) > 0]),
    flatten([for n in local.k8s_volumes : jsondecode(templatestring(local.tpl["frontend-volume"], { v = {
      name = n, pv = "bbb-frontend-${n}", volumeHandle = "${var.data.file_system.id}::${var.data.file_system.access_points[n].id}"
    } }))]),
    jsondecode(templatestring(local.tpl["frontend-networkpolicies"], { v = {
      vpcCidr      = var.config.vpcCidr, appPort = local.ports.app, nginxPort = local.ports.scaleliteNginx, httpsPort = local.ports.https,
      postgresPort = local.ports.postgres, valkeyPort = local.ports.valkey, smtpPort = local.ports.smtp
    } })),
    flatten([for k in local.k8s_services : jsondecode(templatestring(local.tpl["frontend-service"], { v = { name = k, port = local.k8s_workloads[k].port } })) if local.k8s_workloads[k].port != null]),
    flatten([for k in local.k8s_services : jsondecode(local.k8s_deployments[k]) if k != "greenlight"]),
    flatten([for b in local.k8s_bindings : jsondecode(local.k8s_binding_objects[b.name]) if b.service != "greenlight"]),
  )])
  # The Job's pod template carries karpenter.sh/do-not-disrupt "true" (frontend-job.json, landing F6): backoffLimit 0.
  k8s_setup = flatten([for on in(local.eks ? [true] : []) : jsondecode(templatestring(local.tpl["frontend-job"], { v = {
    name = "greenlight-setup", deadline = local.greenlight_setup_seconds, pod = jsondecode(local.k8s_pod["greenlight-setup"])
  } }))])
  k8s_greenlight = flatten([for on in(local.eks ? [true] : []) : concat(jsondecode(local.k8s_deployments["greenlight"]), flatten([for b in local.k8s_bindings : jsondecode(local.k8s_binding_objects[b.name]) if b.service == "greenlight"]))])
  # GREENLIGHT_SETUP_SECONDS of frontend-eks.ts (automation DEFAULT_TIMEOUT_SECONDS).
  greenlight_setup_seconds = 780

  # Per workload with secrets a role for Pod Identity that reads exactly those secrets, as its ECS execution role.
  pod_roles = { for k, w in local.k8s_workloads : k => distinct([for s in w.secrets : s.arn]) if local.eks && length(w.secrets) > 0 }
  pod_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = ["sts:AssumeRole", "sts:TagSession"]
      Principal = { Service = "pods.eks.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
    }]
  })
  ap_arns = { for n in local.k8s_volumes : n => var.data.file_system.access_points[n].arn }
  # With recording.offHost the slot pods' handoff access point (modules/media/k8s-slots, PV bbb-<g>-handoff; landing E09).
  handoff_arn = [for n in ["handoff"] : var.data.file_system.access_points[n].arn if contains(keys(var.data.file_system.access_points), n)]
}

resource "aws_iam_role" "pod" {
  for_each           = local.pod_roles
  name_prefix        = "bbb-${local.stage}-p-"
  description        = "${local.stage}: ${each.key} pods (Pod Identity), reads its secrets"
  assume_role_policy = local.pod_trust
}

resource "aws_iam_role_policy" "pod" {
  for_each = local.pod_roles
  name     = "secrets"
  role     = aws_iam_role.pod[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"], Resource = each.value },
      {
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = var.data.key_arn
        Condition = { StringEquals = {
          "kms:ViaService"                  = "secretsmanager.${local.region}.amazonaws.com"
          "kms:EncryptionContext:SecretARN" = each.value
        } }
      },
    ]
  })
}

resource "aws_eks_pod_identity_association" "this" {
  for_each        = local.pod_roles
  cluster_name    = var.cluster.eks.cluster_name
  namespace       = "bbb-frontend"
  service_account = each.key
  role_arn        = aws_iam_role.pod[each.key].arn
}

# The EFS CSI node plugin mounts the frontend's access points (mount options tls and iam), as the task roles do, and
# with recording.offHost the slot pods' handoff access point (landing E09), as the base task role does on ECS.
resource "aws_iam_role" "efs_csi" {
  count              = local.eks ? 1 : 0
  name_prefix        = "bbb-${local.stage}-efs-"
  description        = "${local.stage}: EFS CSI driver node plugin (Pod Identity), mounts the frontend's access points"
  assume_role_policy = local.pod_trust
}

resource "aws_iam_role_policy" "efs_csi" {
  count = local.eks ? 1 : 0
  name  = "efs"
  role  = aws_iam_role.efs_csi[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "elasticfilesystem:ClientMount", Resource = var.data.file_system.arn, Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = concat([for n in local.k8s_volumes : local.ap_arns[n]], local.handoff_arn) } } },
      { Effect = "Allow", Action = "elasticfilesystem:ClientWrite", Resource = var.data.file_system.arn, Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = concat([for n in ["spool", "recordings", "greenlight"] : local.ap_arns[n]], local.handoff_arn) } } },
    ]
  })
}

# SECRETS_STORE_CONFIGURATION and EFS_CSI_SERVICE_ACCOUNT of frontend-eks.ts.
resource "aws_eks_addon" "efs_csi" {
  count                       = local.eks ? 1 : 0
  cluster_name                = var.cluster.eks.cluster_name
  addon_name                  = "aws-efs-csi-driver"
  addon_version               = var.eks_addons["aws-efs-csi-driver"]
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"
  preserve                    = false

  pod_identity_association {
    role_arn        = aws_iam_role.efs_csi[0].arn
    service_account = "efs-csi-node-sa"
  }

  depends_on = [aws_iam_role_policy.efs_csi]
}

resource "aws_eks_addon" "secrets_store" {
  count                       = local.eks ? 1 : 0
  cluster_name                = var.cluster.eks.cluster_name
  addon_name                  = "aws-secrets-store-csi-driver-provider"
  addon_version               = var.eks_addons["aws-secrets-store-csi-driver-provider"]
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"
  preserve                    = false
  configuration_values        = jsonencode({ "secrets-store-csi-driver" = { syncSecret = { enabled = true } } })
}

# Landing E09, containerLogs() of frontend-eks.ts: the container logs. The add-on amazon-cloudwatch-observability runs
# Fluent Bit and the CloudWatch agent on every node (the chart's default toleration takes the tainted pools too); they
# write to the four log groups below, made first with the stage's retention and key, with the Pod Identity of the
# add-on's service account cloudwatch-agent. The add-on goes before its groups on destroy (depends_on), so no shipper
# recreates a group without key and retention (auto_create_group of the chart's outputs).
# shortcut: the rights are the logs and EC2 reads of CloudWatchAgentServerPolicy without X-Ray, SSM and PutMetricData,
# not measured on a cluster; widen them if E10 shows a refusal in the add-on's pods.
resource "aws_cloudwatch_log_group" "container" {
  for_each          = toset(local.eks ? ["application", "dataplane", "host", "performance"] : [])
  name              = "/aws/containerinsights/${var.cluster.eks.cluster_name}/${each.key}"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.data.key_arn
  skip_destroy      = var.config.retainData
}

resource "aws_iam_role" "observability" {
  count              = local.eks ? 1 : 0
  name_prefix        = "bbb-${local.stage}-obs-"
  description        = "${local.stage}: CloudWatch agent and Fluent Bit (Pod Identity), write the container logs"
  assume_role_policy = local.pod_trust
}

resource "aws_iam_role_policy" "observability" {
  count = local.eks ? 1 : 0
  name  = "logs"
  role  = aws_iam_role.observability[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:DescribeLogStreams", "logs:PutLogEvents"], Resource = "arn:aws:logs:${local.region}:${local.account}:log-group:/aws/containerinsights/${var.cluster.eks.cluster_name}/*" },
      { Effect = "Allow", Action = ["ec2:DescribeTags", "ec2:DescribeVolumes", "logs:DescribeLogGroups"], Resource = "*" },
      local.log_key_statement,
    ]
  })
}

resource "aws_eks_addon" "observability" {
  count                       = local.eks ? 1 : 0
  cluster_name                = var.cluster.eks.cluster_name
  addon_name                  = "amazon-cloudwatch-observability"
  addon_version               = var.eks_addons["amazon-cloudwatch-observability"]
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"
  preserve                    = false
  # Landing F3 (OBSERVABILITY_CONFIGURATION of frontend-eks.ts): Application Signals' auto monitor off, so the operator's
  # pod webhook puts no instrumentation into the product's pods.
  configuration_values = jsonencode({ containerLogs = { enabled = true }, manager = { applicationSignals = { autoMonitor = { monitorAllServices = false } } } })

  pod_identity_association {
    role_arn        = aws_iam_role.observability[0].arn
    service_account = "cloudwatch-agent"
  }

  depends_on = [aws_cloudwatch_log_group.container, aws_iam_role_policy.observability]
}

# The input has the names of the k8s-apply helper's contract (automation dist/environment.json, k8sApply). Landing E11:
# each call names the target groups its bindings may fill (TargetGroups), as the CDK app; its objects go with the cluster.
resource "aws_lambda_invocation" "k8s_frontend" {
  count           = local.eks ? 1 : 0
  function_name   = var.cluster.eks.applier_function
  lifecycle_scope = "CRUD"
  input           = jsonencode({ ClusterName = var.cluster.eks.cluster_name, Region = local.region, Endpoint = var.cluster.eks.endpoint, CaData = var.cluster.eks.ca_data, Manifests = jsonencode(local.k8s_base), TargetGroups = jsonencode([for b in local.k8s_bindings : aws_lb_target_group.this[b.name].arn if b.service != "greenlight"]), OnDelete = "keep" })

  lifecycle {
    precondition {
      condition     = alltrue([for t in values(local.k8s_raw) : length(regexall("\\$\\{|%\\{", replace(t, "/\"\\$\\{([A-Za-z]+)\\}\"/", ""))) == 0])
      error_message = "assets/k8s: a placeholder must be a whole JSON string \"$${name}\" (cdk/lib/k8s-manifests.ts fill())."
    }
  }

  # After the database users too: the manifests carry their secrets' versions (local.db_version), as in the CDK app.
  # After the log shipper too (landing E09), so that the first pods' lines reach CloudWatch.
  depends_on = [aws_eks_addon.efs_csi, aws_eks_addon.secrets_store, aws_eks_addon.observability, aws_eks_pod_identity_association.this, aws_iam_role_policy.pod]
}

resource "aws_lambda_invocation" "k8s_setup" {
  count           = local.eks ? 1 : 0
  function_name   = var.cluster.eks.applier_function
  lifecycle_scope = "CRUD"
  input           = jsonencode({ ClusterName = var.cluster.eks.cluster_name, Region = local.region, Endpoint = var.cluster.eks.endpoint, CaData = var.cluster.eks.ca_data, Manifests = jsonencode(local.k8s_setup), TargetGroups = "[]", OnDelete = "keep" })
  depends_on      = [aws_lambda_invocation.k8s_frontend]
}

resource "aws_lambda_invocation" "k8s_greenlight" {
  count           = local.eks ? 1 : 0
  function_name   = var.cluster.eks.applier_function
  lifecycle_scope = "CRUD"
  input           = jsonencode({ ClusterName = var.cluster.eks.cluster_name, Region = local.region, Endpoint = var.cluster.eks.endpoint, CaData = var.cluster.eks.ca_data, Manifests = jsonencode(local.k8s_greenlight), TargetGroups = jsonencode([for b in local.k8s_bindings : aws_lb_target_group.this[b.name].arn if b.service == "greenlight"]), OnDelete = "keep" })
  depends_on      = [aws_lambda_invocation.k8s_setup]
}
