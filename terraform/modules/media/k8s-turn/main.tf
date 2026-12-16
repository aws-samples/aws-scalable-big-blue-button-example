# turnManifests() of cdk/lib/turn-service.ts: assets/k8s/turn-nodes.json and turn-coturn.json, filled the way
# modules/cluster/k8s.tf fills assets/k8s (a whole JSON string "${name}" becomes jsonencode of the value; any other
# "${" or "%{", or a name without a value, stops the plan). tools/parity-check.mjs compares the filled list with the
# CDK app's.

locals {
  k8s_dir = "${path.module}/../../../../assets/k8s"
  files   = ["turn-nodes", "turn-coturn"]
  raw     = { for f in local.files : f => file("${local.k8s_dir}/${f}.json") }
  # TURN_ROOT_VOLUME_GIB, TURN_DRAIN_SECONDS and TURN_POD_GRACE_SECONDS of turn-service.ts; PORTS.turn of network-stack.ts.
  values = {
    nodeRole          = var.refs.node_role
    publicSubnetTerms = [for s in var.refs.public_subnet_ids : { id = s }]
    turnGroupTerms    = [{ id = var.refs.host_group }]
    turnVolumeSize    = "30Gi"
    stageKeyArn       = var.refs.stage_key_arn
    turnHosts         = var.config.turn.hosts
    turnInstanceTypes = [var.config.turn.instanceType]
    turnNodeLimit     = tostring(var.config.turn.hosts + 1)
    expireAfter       = "${var.config.eks.nodeMaxAgeHours}h"
    region            = var.refs.region
    # jsonencode writes the keys in code point order, as the CDK app does on purpose.
    secretObjects  = jsonencode([{ objectAlias = "turn", objectName = var.refs.secret_arn, objectType = "secretsmanager" }])
    turnPort       = 3478
    graceSeconds   = 330
    drainSeconds   = 300
    image          = var.refs.image
    command        = var.entry_point
    args           = var.arguments
    tcpTargetGroup = var.refs.target_groups.tcp
    udpTargetGroup = var.refs.target_groups.udp
  }
  names     = { for f, t in local.raw : f => distinct([for m in regexall("\"\\$\\{([A-Za-z]+)\\}\"", t) : m[0]]) }
  unfilled  = flatten([for f, n in local.names : [for x in n : "${f}: $${${x}}" if !contains(keys(local.values), x)]])
  stray     = [for f, t in local.raw : f if length(regexall("\\$\\{|%\\{", replace(t, "/\"\\$\\{([A-Za-z]+)\\}\"/", ""))) > 0]
  templates = { for f, t in local.raw : f => replace(t, "/\"\\$\\{([A-Za-z]+)\\}\"/", "$${jsonencode(v.$1)}") }
  # Filled only when every placeholder has its value; the output's preconditions name what is missing.
  manifests = flatten([for ok in(length(local.unfilled) + length(local.stray) == 0 ? [true] : []) : [for f in local.files : jsondecode(templatestring(local.templates[f], { v = local.values }))]])
}
