# The Fargate services of frontend-stack.ts and the Greenlight setup task:
# per task its own log group (/bbb/<stage>/<name>), task role (EFS only through its access points) and execution role,
# which pulls only its image and reads only its secrets: kms:Decrypt on the stage key only through Secrets Manager and
# only for those secrets, and through CloudWatch Logs for its log group.

locals {
  automation_dir = "${path.module}/../../../automation/dist"
  # The setup task's command and variable names, as automation/ builds them (automationBuild().setup).
  setup = jsondecode(file("${local.automation_dir}/greenlight-setup.json"))

  mounts     = { spool = "/mnt/spool", recordings = "/mnt/recordings", published = "/var/bigbluebutton/published", greenlight = "/usr/src/app/storage" }
  recordings = { access_point = "recordings", path = local.mounts.recordings, read_only = false }

  # What each task is, without anything an apply makes (the deploy helpers' results come in local.environment).
  tasks = {
    # bin/start creates or migrates the database, then starts puma. /health_check answers 200 also on failure; only its
    # body says "success" (health_check_controller.rb, v1.8.7).
    "scalelite-api" = {
      image_key = "scalelite-api", cpu = 1024, memory = 2048, start = 180, singleton = false
      health    = ["CMD", "ruby", "-rnet/http", "-e", "exit Net::HTTP.get(URI('http://127.0.0.1:${local.ports.app}/health_check')) == 'success'"]
      port      = { name = "api", container_port = local.ports.app }
      volumes   = [local.recordings]
      connect   = { port_name = "api", discovery_name = "scalelite-api", dns_name = "scalelite-api", port = local.ports.app }
    }
    # Everything to the API under the name scalelite-api (a Service Connect client only), recording files from EFS.
    "scalelite-nginx" = {
      image_key = "scalelite-nginx", cpu = 512, memory = 1024, start = 60, singleton = false
      health    = ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:${local.ports.scaleliteNginx}/playback/presentation/2.3/"]
      port      = { name = "web", container_port = local.ports.scaleliteNginx }
      volumes   = [{ access_point = "published", path = local.mounts.published, read_only = true }]
      connect   = null
    }
    # shortcut: liveness only (the rake loop runs); upgrade when Scalelite gives the poller a status to read.
    "scalelite-poller" = {
      image_key = "scalelite-poller", cpu = 256, memory = 512, start = 60, singleton = true
      health    = ["CMD", "pgrep", "-f", "rake poll"]
      port      = null
      volumes   = []
      connect   = null
    }
    "scalelite-recording-importer" = {
      image_key = "scalelite-recording-importer", cpu = 256, memory = 512, start = 60, singleton = true
      health    = ["CMD", "test", "-w", local.mounts.spool]
      port      = null
      volumes   = [{ access_point = "spool", path = local.mounts.spool, read_only = false }, local.recordings]
      connect   = null
    }
    # bin/start precompiles the assets and runs db:create, db:migrate and db:migrate:with_data (about 2 minutes).
    "greenlight" = {
      image_key = "greenlight", cpu = 1024, memory = 2048, start = 300, singleton = false
      health    = ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:${local.ports.app}/health_check"]
      port      = { name = "web", container_port = local.ports.app }
      volumes   = [{ access_point = "greenlight", path = local.mounts.greenlight, read_only = false }]
      connect   = null
    }
    # The one-off task the greenlight-setup helper runs (GREENLIGHT_SETUP): Greenlight's own image and bin/rails.
    "greenlight-setup" = {
      image_key = "greenlight", cpu = 1024, memory = 2048, start = null, singleton = false
      health    = null
      port      = null
      volumes   = []
      connect   = null
    }
  }
  # The Service Connect services: the API serves its name, nginx calls it (Greenlight reaches nginx through the
  # internal ALB, so nginx serves no name of its own).
  service_connect = ["scalelite-api", "scalelite-nginx"]

  # The database through PGUSER/PGPASSWORD (libpq), never a URL with a password; TLS required (rds.force_ssl).
  database_url = { for app, d in var.data.app_databases : app => "postgres://${var.data.database.endpoint}:${local.ports.postgres}/${d.database}?sslmode=require" }
  db_secrets = { for app, d in var.data.app_databases : app => [
    { name = "PGUSER", arn = d.secret_arn, field = "username" },
    { name = "PGPASSWORD", arn = d.secret_arn, field = "password" },
  ] }
  scalelite_secrets = concat(local.db_secrets.scalelite, [
    { name = "SECRET_KEY_BASE", arn = var.data.secret_arns["scaleliteSecretKeyBase"], field = null },
    { name = "REDIS_URL", arn = var.data.redis_url_secret_arns["scalelite"], field = null },
  ])
  greenlight_secrets = concat(local.db_secrets.greenlight, [
    { name = "SECRET_KEY_BASE", arn = var.data.secret_arns["greenlightSecretKeyBase"], field = null },
    { name = "REDIS_URL", arn = var.data.redis_url_secret_arns["greenlight"], field = null },
  ])
  secrets = {
    "scalelite-api"    = concat(local.scalelite_secrets, [{ name = "LOADBALANCER_SECRET", arn = var.data.secret_arns["scaleliteApiSecret"], field = null }])
    "scalelite-nginx"  = []
    "scalelite-poller" = local.scalelite_secrets
    # The importer signs the recording_ready callback to Greenlight with LOADBALANCER_SECRET; without it no callback
    # is sent (landing RC3, finding D10). The poller signs nothing.
    "scalelite-recording-importer" = concat(local.scalelite_secrets, [{ name = "LOADBALANCER_SECRET", arn = var.data.secret_arns["scaleliteApiSecret"], field = null }])
    "greenlight" = concat(local.greenlight_secrets, [
      { name = "BIGBLUEBUTTON_SECRET", arn = var.data.secret_arns["scaleliteApiSecret"], field = null },
      { name = "SMTP_USERNAME", arn = aws_secretsmanager_secret.smtp.arn, field = "username" },
      { name = "SMTP_PASSWORD", arn = aws_secretsmanager_secret.smtp.arn, field = "password" },
    ])
    "greenlight-setup" = concat(local.greenlight_secrets, [
      { name = "BIGBLUEBUTTON_SECRET", arn = var.data.secret_arns["scaleliteApiSecret"], field = null },
      { name = local.setup.variables.adminEmail, arn = aws_secretsmanager_secret.admin.arn, field = "email" },
      { name = local.setup.variables.adminPassword, arn = aws_secretsmanager_secret.admin.arn, field = "password" },
    ])
  }
  # Each execution role reads exactly the secrets of its container (cluster.ecsSecret).
  secret_arns = { for k, list in local.secrets : k => distinct([for s in list : s.arn]) }

  # The version id of each application user's secret after the db-users helper applied it, and the SMTP key's version:
  # not read by the applications; a rotated password or a new key changes the task definition, so the tasks restart.
  db_version   = { for app, d in var.data.app_databases : app => jsondecode(aws_lambda_invocation.db_users.result).data[d.user] }
  smtp_version = jsondecode(aws_lambda_invocation.smtp.result).data.CredentialsVersion

  scalelite_environment = [
    { name = "DATABASE_URL", value = local.database_url.scalelite },
    { name = "DATABASE_CREDENTIALS_VERSION", value = local.db_version.scalelite },
    { name = "RAILS_LOG_LEVEL", value = "info" },
    # On while any deployed generation records, and until bbb.recordingsDeleted.
    { name = "RECORDING_DISABLED", value = tostring(!var.recording_services) },
    # On whatever Greenlight's default visibility is: a recording marked protected is never served without a token.
    { name = "PROTECTED_RECORDINGS_ENABLED", value = "true" },
    { name = "RECORDING_WORK_DIR", value = local.recording_work_dir.dir },
    { name = "RECORDING_PUBLISH_DIR", value = "${local.mounts.recordings}/published" },
    { name = "RECORDING_UNPUBLISH_DIR", value = "${local.mounts.recordings}/unpublished" },
  ]
  greenlight_base_environment = [
    { name = "DATABASE_URL", value = local.database_url.greenlight },
    { name = "LOG_LEVEL", value = "info" },
  ]
  environment = {
    # Not info: Rails would log every request's path, query and parameters, with only passwords
    # filtered: the signed addServer and updateServer URLs, the BigBlueButton secret and participants' names.
    "scalelite-api"   = [for e in local.scalelite_environment : e.name == "RAILS_LOG_LEVEL" ? { name = e.name, value = "warn" } : e]
    "scalelite-nginx" = [{ name = "NGINX_BEHIND_PROXY", value = "true" }]
    "scalelite-poller" = [
      { name = "DATABASE_URL", value = local.database_url.scalelite },
      { name = "DATABASE_CREDENTIALS_VERSION", value = local.db_version.scalelite },
      { name = "RAILS_LOG_LEVEL", value = "info" },
    ]
    "scalelite-recording-importer" = concat(local.scalelite_environment, [{ name = "RECORDING_SPOOL_DIR", value = local.mounts.spool }])
    "greenlight" = concat(local.greenlight_base_environment, [
      { name = "DATABASE_CREDENTIALS_VERSION", value = local.db_version.greenlight },
      { name = "URL_HOST", value = local.greenlight_name },
      # Inside the VPC this name resolves to the internal ALB (private zone): HTTPS under the public name.
      { name = "BIGBLUEBUTTON_ENDPOINT", value = local.scalelite_endpoint },
      # The SMTP check fails whenever SMTP_AUTH is set, and the database check is false on an unused pooled
      # connection: both would keep a healthy task from ever turning healthy (Phase 1, Greenlight 3.9.1).
      { name = "SMTP_HEALTH_CHECK_DISABLED", value = "true" },
      { name = "DATABASE_HEALTH_CHECK_DISABLED", value = "true" },
      { name = "SMTP_SERVER", value = "email-smtp.${local.region}.amazonaws.com" },
      { name = "SMTP_PORT", value = tostring(local.ports.smtp) },
      { name = "SMTP_DOMAIN", value = var.config.domain },
      { name = "SMTP_AUTH", value = "login" },
      { name = "SMTP_STARTTLS_AUTO", value = "true" },
      { name = "SMTP_SSL_VERIFY", value = "true" },
      { name = "SMTP_SENDER_EMAIL", value = local.sender },
      { name = "SMTP_SENDER_NAME", value = "BigBlueButton" },
      { name = "SMTP_CREDENTIALS_VERSION", value = local.smtp_version },
      { name = "RUBYOPT", value = local.quiet_api_log.rubyopt },
    ])
  }
  # The site settings in the order of GREENLIGHT_SITE_SETTINGS (JSON.stringify keeps it; jsonencode would sort).
  # BrandingImage: greenlight.brandingImage, or DEMO_LOGO of frontend-stack.ts (landing RC2A, finding D7).
  site_settings = {
    RegistrationMethod         = { invite = "invite", approval = "approval", open = "open" }[var.config.greenlight.registration]
    DefaultRecordingVisibility = { unpublished = "Unpublished", published = "Published", protected = "Protected" }[var.config.greenlight.recordingDefault]
    BrandingImage              = try(var.config.greenlight.brandingImage, "data:image/svg+xml;base64,${filebase64("${path.module}/../../../assets/greenlight/demo-logo.svg")}")
  }
  # A string as JSON.stringify writes it: jsonencode escapes <, > and & as \u003c, \u003e and \u0026 (the schema admits
  # only printable ASCII, so nothing else differs).
  branding_image_json = replace(replace(replace(jsonencode(local.site_settings.BrandingImage), "\\u003c", "<"), "\\u003e", ">"), "\\u0026", "&")
  setup_environment = concat(local.greenlight_base_environment, [
    { name = "BIGBLUEBUTTON_ENDPOINT", value = local.scalelite_endpoint },
    {
      name  = local.setup.variables.siteSettings
      value = "{\"RegistrationMethod\":\"${local.site_settings.RegistrationMethod}\",\"DefaultRecordingVisibility\":\"${local.site_settings.DefaultRecordingVisibility}\",\"BrandingImage\":${local.branding_image_json}}"
  }])
  scalelite_endpoint = "https://${local.scalelite_name}/bigbluebutton/api/"
}

resource "aws_cloudwatch_log_group" "task" {
  for_each          = local.ecs_tasks
  name              = "/bbb/${local.stage}/${each.key}"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.data.key_arn
  skip_destroy      = var.config.retainData
}

resource "aws_iam_role" "task" {
  for_each           = local.ecs_tasks
  name_prefix        = "bbb-${local.stage}-t-"
  description        = "${local.project} ${local.stage}: ${each.key} task role"
  assume_role_policy = local.task_trust
}

# EFS only through the task's access points (read-only mounts: ClientMount only); ECS Exec's channel only with
# debugAccess, and only for the services (the setup task never runs with execute command).
resource "aws_iam_role_policy" "task" {
  for_each = { for k, t in local.ecs_tasks : k => t if length(t.volumes) > 0 || (var.config.debugAccess && t.health != null) }
  name     = "task"
  role     = aws_iam_role.task[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [for v in each.value.volumes : {
        Effect    = "Allow"
        Action    = v.read_only ? ["elasticfilesystem:ClientMount"] : ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
        Resource  = var.data.file_system.arn
        Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = var.data.file_system.access_points[v.access_point].arn } }
      }],
      [for x in local.exec_statements : x if each.value.health != null && var.config.debugAccess],
    )
  })
}

resource "aws_iam_role" "execution" {
  for_each           = local.ecs_tasks
  name_prefix        = "bbb-${local.stage}-e-"
  description        = "${local.project} ${local.stage}: ECS task execution role (${each.value.image_key})"
  assume_role_policy = local.task_trust
}

resource "aws_iam_role_policy" "execution" {
  for_each = local.ecs_tasks
  name     = "execution"
  role     = aws_iam_role.execution[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      # Empty when the image comes straight from Docker Hub (no dockerHubCredentialArn): then no ECR right at all.
      [for _ in range(var.registry.repository_arns[each.value.image_key] == null ? 0 : 1) : { Effect = "Allow", Action = var.registry.pull.repository_actions, Resource = var.registry.repository_arns[each.value.image_key] }],
      [for _ in range(var.registry.repository_arns[each.value.image_key] == null ? 0 : 1) : { Effect = "Allow", Action = var.registry.pull.authorization_actions, Resource = "*" }],
      [
        { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.task[each.key].arn}:*" },
        local.log_key_statement,
      ],
      [for _ in range(length(local.secret_arns[each.key]) == 0 ? 0 : 1) : {
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = var.data.key_arn
        Condition = { StringEquals = {
          "kms:ViaService"                  = "secretsmanager.${local.region}.amazonaws.com"
          "kms:EncryptionContext:SecretARN" = local.secret_arns[each.key]
        } }
      }],
      [for _ in range(length(local.secret_arns[each.key]) == 0 ? 0 : 1) : { Effect = "Allow", Action = ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"], Resource = local.secret_arns[each.key] }],
    )
  })
}

locals {
  # One container per task, in ECS notation; a field a task does not have is null (ECS treats it as absent). The lists
  # ECS returns, empty, for every container are written out, so that a plan after the apply is empty.
  container = { for k, t in local.tasks : k => {
    name        = k
    image       = var.registry.images[t.image_key]
    essential   = true
    entryPoint  = k == "greenlight-setup" ? local.setup.entryPoint : null
    command     = k == "greenlight-setup" ? local.setup.command : null
    secrets     = [for s in local.secrets[k] : { name = s.name, valueFrom = s.field == null ? s.arn : "${s.arn}:${s.field}::" }]
    healthCheck = t.health == null ? null : { command = t.health, interval = 30, timeout = 10, retries = 3, startPeriod = t.start }
    mountPoints = concat(
      [for i, v in t.volumes : { containerPath = v.path, readOnly = v.read_only, sourceVolume = "efs-${i}" }],
      k == "scalelite-nginx" ? [{ containerPath = local.nginx_includes.dir, readOnly = true, sourceVolume = local.nginx_includes.name }] : [],
      k == "greenlight" ? [{ containerPath = local.quiet_api_log.dir, readOnly = true, sourceVolume = local.quiet_api_log.volume }] : [],
    )
    dependsOn = (k == "scalelite-nginx" ? [{ containerName = local.nginx_includes.name, condition = "SUCCESS" }]
      : k == "scalelite-recording-importer" ? [{ containerName = local.recording_work_dir.name, condition = "SUCCESS" }]
    : k == "greenlight" ? [{ containerName = local.quiet_api_log.container, condition = "SUCCESS" }] : null)
    portMappings    = t.port == null ? [] : [{ name = t.port.name, containerPort = t.port.container_port, protocol = "tcp", appProtocol = "http" }]
    systemControls  = []
    volumesFrom     = []
    linuxParameters = { initProcessEnabled = true }
    logConfiguration = {
      logDriver = "awslogs"
      # LOG_MODE of cdk/lib/cluster-stack.ts: non-blocking, 25 MiB buffer.
      options = { "awslogs-group" = try(aws_cloudwatch_log_group.task[k].name, null), "awslogs-stream-prefix" = k, "awslogs-region" = local.region, mode = "non-blocking", "max-buffer-size" = "26214400b" }
    }
  } }

  # NGINX_INCLUDES of frontend-stack.ts: Scalelite's nginx without access log, which held the
  # getServers URL (its answer: every host's secret) and every join URL. The pinned image includes <dir>/*.nginx inside
  # its one server block; `access_log off;` there ends both access logs of the http level, the error log stays. A
  # one-off container of the same image copies the image's files of that directory into a task-local volume and adds
  # the line (exec form: find hands the files to awk); nginx mounts the volume read-only in the directory's place and
  # starts after it succeeded. It logs as nginx does.
  nginx_includes = { name = "nginx-includes", dir = "/etc/bigbluebutton/nginx", out = "/includes", file = "zz-no-access-log.nginx" }
  nginx_includes_container = {
    name                   = local.nginx_includes.name
    image                  = var.registry.images["scalelite-nginx"]
    essential              = false
    readonlyRootFilesystem = true
    command = [
      "find", local.nginx_includes.dir, "-maxdepth", "1", "-name", "*.nginx", "-exec", "awk",
      "BEGIN { print \"access_log off;\\nerror_log stderr crit;\" > \"${local.nginx_includes.out}/${local.nginx_includes.file}\" } { f = FILENAME; sub(\".*/\", \"\", f); print > (\"${local.nginx_includes.out}/\" f) }",
      "{}", "+",
    ]
    environment      = []
    mountPoints      = [{ containerPath = local.nginx_includes.out, readOnly = false, sourceVolume = local.nginx_includes.name }]
    portMappings     = []
    systemControls   = []
    volumesFrom      = []
    logConfiguration = local.container["scalelite-nginx"].logConfiguration
  }

  # RECORDING_WORK_DIR of frontend-stack.ts (landing RC2A, finding D1): the importer extracts each recording with
  # Dir.mktmpdir below RECORDING_WORK_DIR, which does not create the parent, and an access point creates only its
  # root. A one-off container of the importer's image creates it on the recordings volume at every task start; the
  # importer starts after it succeeded. Mode 750 as the access points; uid/gid 1000 through the access point.
  recording_work_dir = { name = "recording-work-dir", dir = "${local.mounts.recordings}/work" }
  recording_work_dir_container = {
    name                   = local.recording_work_dir.name
    image                  = var.registry.images["scalelite-recording-importer"]
    essential              = false
    readonlyRootFilesystem = true
    command                = ["mkdir", "-p", "-m", "750", local.recording_work_dir.dir]
    environment            = []
    mountPoints            = [for m in local.container["scalelite-recording-importer"].mountPoints : m if m.containerPath == local.mounts.recordings]
    portMappings           = []
    systemControls         = []
    volumesFrom            = []
    logConfiguration       = local.container["scalelite-recording-importer"].logConfiguration
  }
  # QUIET_API_LOG of automation/src/greenlight-command.ts (landing RC3, finding D11): Greenlight's BigBlueButton API
  # client logs every call URL with its checksum at INFO on a logger of its own. A one-off container of the Greenlight
  # image writes the preload that sets it to WARN into a task-local volume; Greenlight mounts it read-only, requires it
  # through RUBYOPT and starts after it succeeded.
  quiet_api_log = local.setup.quietApiLog
  quiet_api_log_container = {
    name                   = local.quiet_api_log.container
    image                  = var.registry.images["greenlight"]
    essential              = false
    readonlyRootFilesystem = true
    entryPoint             = local.quiet_api_log.entryPoint
    environment            = []
    mountPoints            = [{ containerPath = local.quiet_api_log.dir, readOnly = false, sourceVolume = local.quiet_api_log.volume }]
    portMappings           = []
    systemControls         = []
    volumesFrom            = []
    logConfiguration       = local.container["greenlight"].logConfiguration
  }
  # The one-off containers beside a service's own (CDK: addContainer after the service's container).
  extra_containers = {
    "scalelite-nginx"              = [local.nginx_includes_container]
    "scalelite-recording-importer" = [local.recording_work_dir_container]
    "greenlight"                   = [local.quiet_api_log_container]
  }
}

# Only configuration that is not secret is environment; every secret comes from Secrets Manager through ECS secrets.
resource "aws_ecs_task_definition" "service" {
  for_each                 = { for k, t in local.ecs_tasks : k => t if t.health != null }
  family                   = "bbb-${local.stage}-${each.key}"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(each.value.cpu)
  memory                   = tostring(each.value.memory)
  execution_role_arn       = aws_iam_role.execution[each.key].arn
  task_role_arn            = aws_iam_role.task[each.key].arn
  container_definitions    = jsonencode(concat([merge(local.container[each.key], { environment = local.environment[each.key] })], lookup(local.extra_containers, each.key, [])))

  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }

  # A task-local volume (Fargate ephemeral storage) for nginx's include directory and for Greenlight's preload.
  dynamic "volume" {
    for_each = each.key == "scalelite-nginx" ? [local.nginx_includes.name] : each.key == "greenlight" ? [local.quiet_api_log.volume] : []
    content {
      name = volume.value
    }
  }

  dynamic "volume" {
    for_each = { for i, v in each.value.volumes : "efs-${i}" => v }
    content {
      name = volume.key
      efs_volume_configuration {
        file_system_id     = var.data.file_system.id
        transit_encryption = "ENABLED"
        authorization_config {
          access_point_id = var.data.file_system.access_points[volume.value.access_point].id
          iam             = "ENABLED"
        }
      }
    }
  }
}

# The setup task on its own: its environment needs nothing a deploy helper returns, so the helper that runs it can
# name it in its role without a cycle.
resource "aws_ecs_task_definition" "setup" {
  count                    = local.ecs ? 1 : 0
  family                   = "bbb-${local.stage}-greenlight-setup"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(local.tasks["greenlight-setup"].cpu)
  memory                   = tostring(local.tasks["greenlight-setup"].memory)
  execution_role_arn       = aws_iam_role.execution["greenlight-setup"].arn
  task_role_arn            = aws_iam_role.task["greenlight-setup"].arn
  container_definitions    = jsonencode([merge(local.container["greenlight-setup"], { environment = local.setup_environment })])

  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }
}

# The target groups of the ALB rules: IP targets (awsvpc), HTTP inside the VPC. A target group belongs to at most one
# load balancer, so nginx has one per ALB.
resource "aws_lb_target_group" "this" {
  #checkov:skip=CKV_AWS_378:TLS ends at the ALBs (as in the CDK stack); inside the VPC the ALB reaches the Fargate tasks over HTTP, and only the ALB security groups reach the task port.
  for_each = {
    "scalelite-nginx"          = { port = local.ports.scaleliteNginx, path = "/playback/presentation/2.3/" }
    "scalelite-nginx-internal" = { port = local.ports.scaleliteNginx, path = "/playback/presentation/2.3/" }
    "greenlight"               = { port = local.ports.app, path = "/health_check" }
    "greenlight-internal"      = { port = local.ports.app, path = "/health_check" }
  }
  vpc_id               = var.network.vpc_id
  target_type          = "ip"
  protocol             = "HTTP"
  port                 = each.value.port
  deregistration_delay = "30"
  # Platform eks: the TargetGroupBinding of eks.tf asks for this tag (design 6.2); none with platform ecs.
  tags = local.ecs ? null : { "eks:eks-cluster-name" = try(var.cluster.eks.cluster_name, null) }

  stickiness {
    enabled = false
    type    = "lb_cookie"
  }

  health_check {
    protocol            = "HTTP"
    path                = each.value.path
    matcher             = "200"
    interval            = 30
    timeout             = 10
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

locals {
  # Per service what all three service blocks below share. Public subnets and a public IPv4: no NAT gateway (owner's
  # decision 4); the task group admits only the ALBs and tasks.
  services = { for k, t in local.tasks : k => {
    singleton = t.singleton
    grace     = t.port == null ? null : t.start + 120
    targets   = lookup({ "scalelite-nginx" = ["scalelite-nginx", "scalelite-nginx-internal"], "greenlight" = ["greenlight", "greenlight-internal"] }, k, [])
    port      = t.port == null ? null : t.port.container_port
    connect   = contains(local.service_connect, k)
    serves    = t.connect == null ? [] : [t.connect]
  } if t.health != null }
}

# Three blocks with the same arguments, because Terraform orders whole resources only: Scalelite api, poller and
# importer after their database user (the db-users helper); nginx after the API whose Service Connect name it
# calls; Greenlight after nginx, the private name of Scalelite, its setup and its user.
resource "aws_ecs_service" "scalelite" {
  #checkov:skip=CKV_AWS_333:Public subnets and a public IPv4 instead of a NAT gateway, as in the CDK stack; the task security group admits only the ALBs and the tasks (modules/network).
  for_each                           = { for k, s in local.services : k => s if local.ecs && contains(["scalelite-api", "scalelite-poller", "scalelite-recording-importer"], k) }
  name                               = "bbb-${local.stage}-${each.key}"
  cluster                            = var.cluster.cluster_arn
  task_definition                    = aws_ecs_task_definition.service[each.key].arn
  desired_count                      = 1
  platform_version                   = "1.4.0"
  deployment_minimum_healthy_percent = each.value.singleton ? 0 : 100
  deployment_maximum_percent         = each.value.singleton ? 100 : 200
  health_check_grace_period_seconds  = each.value.grace
  enable_execute_command             = var.config.debugAccess
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"

  capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
    base              = 0
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = var.network.public_subnet_ids
    security_groups  = [var.network.security_group_ids["tasks"]]
    assign_public_ip = true
  }

  dynamic "service_connect_configuration" {
    for_each = each.value.connect ? [1] : []
    content {
      enabled   = true
      namespace = var.cluster.namespace.arn
      log_configuration {
        log_driver = "awslogs"
        options    = { "awslogs-group" = aws_cloudwatch_log_group.task[each.key].name, "awslogs-stream-prefix" = "service-connect", "awslogs-region" = local.region }
      }
      dynamic "service" {
        for_each = each.value.serves
        content {
          port_name      = service.value.port_name
          discovery_name = service.value.discovery_name
          client_alias {
            dns_name = service.value.dns_name
            port     = service.value.port
          }
        }
      }
    }
  }

  depends_on = [aws_lambda_invocation.db_users, aws_iam_role_policy.task]
}

resource "aws_ecs_service" "nginx" {
  #checkov:skip=CKV_AWS_333:Public subnets and a public IPv4 instead of a NAT gateway, as in the CDK stack; the task security group admits only the ALBs and the tasks (modules/network).
  count                              = local.ecs ? 1 : 0
  name                               = "bbb-${local.stage}-scalelite-nginx"
  cluster                            = var.cluster.cluster_arn
  task_definition                    = aws_ecs_task_definition.service["scalelite-nginx"].arn
  desired_count                      = 1
  platform_version                   = "1.4.0"
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = local.services["scalelite-nginx"].grace
  enable_execute_command             = var.config.debugAccess
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"

  capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
    base              = 0
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = var.network.public_subnet_ids
    security_groups  = [var.network.security_group_ids["tasks"]]
    assign_public_ip = true
  }

  dynamic "load_balancer" {
    for_each = local.services["scalelite-nginx"].targets
    content {
      container_name   = "scalelite-nginx"
      container_port   = local.services["scalelite-nginx"].port
      target_group_arn = aws_lb_target_group.this[load_balancer.value].arn
    }
  }

  # A Service Connect client only: it calls the API under the name scalelite-api.
  service_connect_configuration {
    enabled   = true
    namespace = var.cluster.namespace.arn
    log_configuration {
      log_driver = "awslogs"
      options    = { "awslogs-group" = aws_cloudwatch_log_group.task["scalelite-nginx"].name, "awslogs-stream-prefix" = "service-connect", "awslogs-region" = local.region }
    }
  }

  # A target group takes targets only once a listener rule ties it to its ALB.
  depends_on = [aws_ecs_service.scalelite, aws_lb_listener_rule.this, aws_iam_role_policy.task]
}

resource "aws_ecs_service" "greenlight" {
  #checkov:skip=CKV_AWS_333:Public subnets and a public IPv4 instead of a NAT gateway, as in the CDK stack; the task security group admits only the ALBs and the tasks (modules/network).
  count                              = local.ecs ? 1 : 0
  name                               = "bbb-${local.stage}-greenlight"
  cluster                            = var.cluster.cluster_arn
  task_definition                    = aws_ecs_task_definition.service["greenlight"].arn
  desired_count                      = 1
  platform_version                   = "1.4.0"
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = local.services["greenlight"].grace
  enable_execute_command             = var.config.debugAccess
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"

  capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
    base              = 0
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = var.network.public_subnet_ids
    security_groups  = [var.network.security_group_ids["tasks"]]
    assign_public_ip = true
  }

  dynamic "load_balancer" {
    for_each = local.services["greenlight"].targets
    content {
      container_name   = "greenlight"
      container_port   = local.services["greenlight"].port
      target_group_arn = aws_lb_target_group.this[load_balancer.value].arn
    }
  }

  # No Greenlight task, and so no user, before registration is set and the administrator exists;
  # its health check asks Scalelite through the private name of the internal ALB.
  depends_on = [aws_lambda_invocation.db_users, aws_lambda_invocation.greenlight_setup, aws_ecs_service.nginx, aws_route53_record.private_scalelite, aws_lb_listener_rule.this, aws_iam_role_policy.task]
}

# Landing E05: these four have count (none with platform eks); an existing ECS stage keeps them where they are.
moved {
  from = aws_ecs_task_definition.setup
  to   = aws_ecs_task_definition.setup[0]
}

moved {
  from = aws_ecs_service.nginx
  to   = aws_ecs_service.nginx[0]
}

moved {
  from = aws_ecs_service.greenlight
  to   = aws_ecs_service.greenlight[0]
}

moved {
  from = aws_lambda_invocation.greenlight_setup
  to   = aws_lambda_invocation.greenlight_setup[0]
}
