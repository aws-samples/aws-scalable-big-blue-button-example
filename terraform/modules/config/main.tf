# Reads and checks config/<name>.json, the deployment configuration the CDK app reads with -c config=<name>
# (cdk/lib/config.ts), and reads the shared lock files. No provider and no data source: the checks run offline, in
# `terraform test` and in `terraform console`. tools/config-parity.mjs feeds the same valid and invalid files to this
# module and to the CDK loader and fails when one accepts what the other refuses.
#
# Two parts, in the order of cdk/lib/config.ts:
# 1. config/schema.json, read from the schema file itself, so that the rules cannot drift: the walk below applies each
#    schema node's keywords (type, const, enum, pattern, maxLength, minimum, maximum, multipleOf, minItems, maxItems,
#    uniqueItems, required, additionalProperties false; properties and items to go deeper). Terraform cannot recurse,
#    so each level is one expression, six levels, the depth of the schema today; a value the walk would have to follow
#    further is refused (local.too_deep), never passed unchecked.
# 2. the checks a schema cannot express, only on a file the schema accepts, in the CDK loader's words.

locals {
  repo_root = "${path.module}/../../.."
  file      = "${var.config_dir}/${var.name}.json"

  schema      = jsondecode(file("${local.repo_root}/config/schema.json"))
  lock_root   = var.image_lock_dir == null ? local.repo_root : var.image_lock_dir
  images      = jsondecode(file("${local.lock_root}/images.lock.json"))
  generations = jsondecode(file("${local.repo_root}/generations.lock.json"))
  # The generations bbb.generation and bbb.retiring may name: the repository's lock, or a test's fixture.
  locked     = keys(var.generations_lock == null ? local.generations.generations : jsondecode(file(var.generations_lock)).generations)
  not_locked = "is not in generations.lock.json: a generation gets its hash there before it is deployed (cdk/test/generation-freeze.test.ts)"

  # The keys of images.lock.json: images holds SHARED_IMAGE_KEYS of cdk/lib/upstream-image.ts, each
  # host image set of hostImageSets HOST_IMAGE_KEYS; tools/config-parity.mjs fails when the lists differ. The lock is
  # refused, as by loadImageLock() there and in its words, when its keys are others, a reference is not
  # name:tag@sha256:<digest> by the pattern of images.lock.schema.json, a generation of generations.lock.json names no
  # set or an unknown one, or a set has no generation; the rest of that schema is checked by the CDK loader, which reads
  # the same files. var.image_lock_dir: a directory with both lock files instead of the repository (tests only).
  host_image_keys = [
    "bbb-web", "bbb-apps-akka", "bbb-graphql-server", "bbb-graphql-middleware", "bbb-graphql-actions", "bbb-webrtc-sfu",
    "bbb-nginx", "bbb-livekit", "bbb-recordings", "bbb-webrtc-recorder", "bbb-shared-notes-server", "bbb-export-annotations",
    "bbb-caddy", "postgres", "redis", "alpine",
  ]
  shared_image_keys = [
    "collabora", "coturn", "greenlight", "scalelite-api", "scalelite-nginx", "scalelite-poller", "scalelite-recording-importer",
  ]
  image_ref  = jsondecode(file("${local.repo_root}/images.lock.schema.json")).properties.images.additionalProperties.properties.ref.pattern
  lock_keys  = keys(try(local.images.images, {}))
  image_sets = try(local.images.hostImageSets, {})
  # generation -> the set it names, "" when it names none
  image_generations = { for g, e in jsondecode(file("${local.lock_root}/generations.lock.json")).generations : g => try(tostring(e.images), "") }
  image_errors = compact(concat(
    [for k in local.lock_keys : can(regex(local.image_ref, try(local.images.images[k].ref, ""))) ? "" : "/images/${k}/ref must match pattern \"${local.image_ref}\""],
    flatten([for s, set in local.image_sets : [for k in keys(try(set.images, {})) : can(regex(local.image_ref, try(set.images[k].ref, ""))) ? "" : "/hostImageSets/${s}/images/${k}/ref must match pattern \"${local.image_ref}\""]]),
    [can(local.images.hostImageSets) ? "" : "/ must have required property 'hostImageSets'"],
    [length(setsubtract(local.shared_image_keys, local.lock_keys)) == 0 ? "" : "missing images: ${join(", ", [for k in local.shared_image_keys : k if !contains(local.lock_keys, k)])}"],
    [length(setsubtract(local.lock_keys, local.shared_image_keys)) == 0 ? "" : "images not in SHARED_IMAGE_KEYS (cdk/lib/upstream-image.ts): ${join(", ", [for k in local.lock_keys : k if !contains(local.shared_image_keys, k)])}"],
    [for s, set in local.image_sets : length(setsubtract(local.host_image_keys, keys(try(set.images, {})))) == 0 ? "" :
    "image set ${s}: missing images: ${join(", ", [for k in local.host_image_keys : k if !contains(keys(try(set.images, {})), k)])}"],
    [for s, set in local.image_sets : length(setsubtract(keys(try(set.images, {})), local.host_image_keys)) == 0 ? "" :
    "image set ${s}: images not in HOST_IMAGE_KEYS (cdk/lib/upstream-image.ts): ${join(", ", [for k in keys(try(set.images, {})) : k if !contains(local.host_image_keys, k)])}"],
    [for g, s in local.image_generations : s == "" ? "generation ${g} names no image set (field images of generations.lock.json)" :
    contains(keys(local.image_sets), s) ? "" : "generation ${g}: image set ${jsonencode(s)} is not in images.lock.json hostImageSets"],
    [for s, _ in local.image_sets : contains(values(local.image_generations), s) ? "" : "image set ${s}: no generation of generations.lock.json points at it"],
  ))
  # Every image by the label of lockEntries() in cdk/lib/upstream-image.ts: a shared image by its key, an image of a host
  # image set as <set>/<key> (the Registry layer makes the repositories of all of them, as the CDK stack does).
  images_by_key = merge(try(local.images.images, {}), merge([for s, set in local.image_sets : { for k, e in try(set.images, {}) : "${s}/${k}" => e }]...))
  # Every name Node.js 24 accepts as a time zone (the CDK loader and the scaler: new Intl.DateTimeFormat does not throw),
  # aliases like Europe/Kyiv included, written by tools/time-zones.mjs; Node.js ignores case, so the test compares
  # lower-cased. Terraform has no time zone database; tools/config-parity.mjs fails when this file and Node.js differ.
  time_zones = [for z in jsondecode(file("${path.module}/time-zones.json")) : lower(z)]

  # eks.lock.json (landing E02): the add-ons of platform eks by version. EKS_ADDONS of cdk/lib/eks-cluster-stack.ts;
  # tools/config-parity.mjs fails when the lists differ. Refused, as by loadEksLock() there and in its words, when its
  # add-ons are others, a version is not v<x.y.z>-eksbuild.<n> by the pattern of eks.lock.schema.json, or, with platform
  # eks, an add-on is not pinned for eks.kubernetesVersion; the rest of that schema is checked by the CDK loader.
  # EKS_NOT_BUILT of cdk/lib/config.ts, the refusal of platform eks.
  eks_not_built   = "platform eks is not built yet: landings E02 to E09b build its Network, Data, Registry, Cluster, Frontend, Media and Scaler layers with their alarms only as a preview (without office conversion, recording worker and retention run; run on EKS Auto Mode in stage proofs PE1e and PE2 to PE2g, where Karpenter's own expiry path and the scaler with a meeting still open at the node's deadline were not measured), with cdk -c eksPreview=true or terraform -var eks_preview=true, and landing E10 removes this guard; set platform ecs or leave it out"
  eks_addon_names = ["aws-efs-csi-driver", "aws-secrets-store-csi-driver-provider", "amazon-cloudwatch-observability"]
  eks_lock_root   = var.eks_lock_dir == null ? local.repo_root : var.eks_lock_dir
  eks_lock        = jsondecode(file("${local.eks_lock_root}/eks.lock.json"))
  eks_version_ref = jsondecode(file("${local.eks_lock_root}/eks.lock.schema.json")).properties.addons.additionalProperties.properties.version.pattern
  eks_addons      = try(local.eks_lock.addons, {})
  eks_kubernetes  = try(tostring(local.c.eks.kubernetesVersion), null)
  eks_lock_errors = compact(concat(
    [for k, a in local.eks_addons : can(regex(local.eks_version_ref, try(a.version, ""))) ? "" : "/addons/${k}/version must match pattern \"${local.eks_version_ref}\""],
    [length(setsubtract(local.eks_addon_names, keys(local.eks_addons))) == 0 ? "" : "missing add-ons: ${join(", ", [for k in local.eks_addon_names : k if !contains(keys(local.eks_addons), k)])}"],
    [length(setsubtract(keys(local.eks_addons), local.eks_addon_names)) == 0 ? "" : "add-ons not in EKS_ADDONS (cdk/lib/eks-cluster-stack.ts): ${join(", ", [for k in keys(local.eks_addons) : k if !contains(local.eks_addon_names, k)])}"],
    [for k, a in local.eks_addons : local.eks_kubernetes == null || contains(try(a.kubernetesVersions, []), local.eks_kubernetes) ? "" :
    "add-on ${k} ${a.version} is not pinned for Kubernetes ${local.eks_kubernetes} (eks.kubernetesVersion); kubernetesVersions: ${join(", ", a.kubernetesVersions)}"],
  ))

  stage_hint = "must be lower-case letters, digits and hyphens, starting with a letter, at most 20 characters"
  stage_ok   = can(regex("^[a-z][a-z0-9-]{0,19}$", var.name))
  exists     = local.stage_ok && var.name != "schema" && fileexists(local.file)
  json_ok    = local.exists && can(jsondecode(file(local.file)))
  raw        = local.json_ok ? jsondecode(file(local.file)) : null

  # What cdk/lib/config.ts loadConfig() refuses before it reads the file.
  load_errors = compact([
    local.stage_ok ? "" : "Config name ${jsonencode(var.name)} ${local.stage_hint}.",
    local.stage_ok && var.name == "schema" ? "config/schema.json is the schema, not a configuration; choose another name." : "",
    local.stage_ok && var.name != "schema" && !local.exists ? "config/${var.name}.json does not exist. Copy config/example.json and fill in your values." : "",
    local.exists && !local.json_ok ? "config/${var.name}.json is not valid JSON" : "",
  ])

  # ---- 1. The schema walk. A node: a value, its path as the CDK loader prints it, and the schema node for it.
  # Children: the properties the schema names (unknown ones are reported below, not walked) and an array's items.
  # The same expression on every level; only the level it reads changes.
  level0 = local.json_ok ? [{ path = "", value = local.raw, schema = local.schema }] : []
  level1 = flatten([for n in local.level0 : concat(
    [for k in(substr(jsonencode(n.value), 0, 1) == "{" ? keys(n.value) : []) : { path = n.path == "" ? k : "${n.path}.${k}", value = n.value[k], schema = n.schema.properties[k] } if contains(keys(try(n.schema.properties, {})), k)],
    [for i in range(substr(jsonencode(n.value), 0, 1) == "[" && can(n.schema.items) ? length(n.value) : 0) : { path = "${n.path}[${i}]", value = n.value[i], schema = n.schema.items }],
  )])
  level2 = flatten([for n in local.level1 : concat(
    [for k in(substr(jsonencode(n.value), 0, 1) == "{" ? keys(n.value) : []) : { path = n.path == "" ? k : "${n.path}.${k}", value = n.value[k], schema = n.schema.properties[k] } if contains(keys(try(n.schema.properties, {})), k)],
    [for i in range(substr(jsonencode(n.value), 0, 1) == "[" && can(n.schema.items) ? length(n.value) : 0) : { path = "${n.path}[${i}]", value = n.value[i], schema = n.schema.items }],
  )])
  level3 = flatten([for n in local.level2 : concat(
    [for k in(substr(jsonencode(n.value), 0, 1) == "{" ? keys(n.value) : []) : { path = n.path == "" ? k : "${n.path}.${k}", value = n.value[k], schema = n.schema.properties[k] } if contains(keys(try(n.schema.properties, {})), k)],
    [for i in range(substr(jsonencode(n.value), 0, 1) == "[" && can(n.schema.items) ? length(n.value) : 0) : { path = "${n.path}[${i}]", value = n.value[i], schema = n.schema.items }],
  )])
  level4 = flatten([for n in local.level3 : concat(
    [for k in(substr(jsonencode(n.value), 0, 1) == "{" ? keys(n.value) : []) : { path = n.path == "" ? k : "${n.path}.${k}", value = n.value[k], schema = n.schema.properties[k] } if contains(keys(try(n.schema.properties, {})), k)],
    [for i in range(substr(jsonencode(n.value), 0, 1) == "[" && can(n.schema.items) ? length(n.value) : 0) : { path = "${n.path}[${i}]", value = n.value[i], schema = n.schema.items }],
  )])
  level5 = flatten([for n in local.level4 : concat(
    [for k in(substr(jsonencode(n.value), 0, 1) == "{" ? keys(n.value) : []) : { path = n.path == "" ? k : "${n.path}.${k}", value = n.value[k], schema = n.schema.properties[k] } if contains(keys(try(n.schema.properties, {})), k)],
    [for i in range(substr(jsonencode(n.value), 0, 1) == "[" && can(n.schema.items) ? length(n.value) : 0) : { path = "${n.path}[${i}]", value = n.value[i], schema = n.schema.items }],
  )])
  level6 = flatten([for n in local.level5 : concat(
    [for k in(substr(jsonencode(n.value), 0, 1) == "{" ? keys(n.value) : []) : { path = n.path == "" ? k : "${n.path}.${k}", value = n.value[k], schema = n.schema.properties[k] } if contains(keys(try(n.schema.properties, {})), k)],
    [for i in range(substr(jsonencode(n.value), 0, 1) == "[" && can(n.schema.items) ? length(n.value) : 0) : { path = "${n.path}[${i}]", value = n.value[i], schema = n.schema.items }],
  )])
  nodes = concat(local.level0, local.level1, local.level2, local.level3, local.level4, local.level5, local.level6)

  # The walk stops after level 6: a schema node there that would lead deeper means the walk needs another level.
  too_deep = [for n in local.level6 : n.path if can(n.schema.properties) || can(n.schema.items)]
  # The keywords the walk applies. A schema node with another one (minLength, oneOf, format ...) is refused, so that a
  # new rule in config/schema.json cannot pass Terraform unchecked.
  keywords = ["$schema", "title", "description", "type", "const", "enum", "pattern", "maxLength", "minimum", "maximum",
  "multipleOf", "minItems", "maxItems", "uniqueItems", "required", "additionalProperties", "properties", "items"]
  unknown_keywords = sort(distinct(flatten([for n in local.nodes : [for k in keys(n.schema) : k if !contains(local.keywords, k)]])))

  # The keywords of one node, each an error message or "", in the words of describe() in cdk/lib/config.ts:
  # `<path> must be <description>, got <value>` for pattern and const, `<path> <ajv message> (<description>), got <value>`
  # otherwise. A node's JSON text tells its type: Terraform's own types convert into each other ("7" == 7 after conversion).
  schema_errors = flatten([for n in local.nodes : [for e in flatten([
    for x in [{
      at   = n.path == "" ? "config" : n.path
      pre  = n.path == "" ? "" : "${n.path}."
      json = jsonencode(n.value)
      hint = try(" (${n.schema.description})", "")
      desc = try(n.schema.description, "")
      kind = substr(jsonencode(n.value), 0, 1) == "\"" ? "string" : substr(jsonencode(n.value), 0, 1) == "{" ? "object" : substr(jsonencode(n.value), 0, 1) == "[" ? "array" : contains(["true", "false"], jsonencode(n.value)) ? "boolean" : jsonencode(n.value) == "null" ? "null" : "number"
      }] : concat(
      # type; "integer" is a number without a fraction
      [!can(n.schema.type) ? "" : (
        n.schema.type == x.kind || (n.schema.type == "integer" && x.kind == "number" && try(floor(n.value) == n.value, false))
      ) ? "" : "${x.at} must be ${n.schema.type}${x.hint}, got ${x.json}"],
      [!can(n.schema.const) || x.json == jsonencode(try(n.schema.const, null)) ? "" : "${x.at} must be ${x.desc}, got ${x.json}"],
      [!can(n.schema.enum) || contains([for v in try(n.schema.enum, []) : jsonencode(v)], x.json) ? "" : "${x.at} must be one of ${join(", ", [for v in try(n.schema.enum, []) : jsonencode(v)])}, got ${x.json}"],
      # string keywords
      [x.kind != "string" || !can(n.schema.pattern) || can(regex(try(n.schema.pattern, ""), n.value)) ? "" : "${x.at} must be ${x.desc}, got ${x.json}"],
      [x.kind != "string" || !can(n.schema.maxLength) || try(length(n.value) <= n.schema.maxLength, true) ? "" : "${x.at} must NOT have more than ${try(n.schema.maxLength, "")} characters${x.hint}, got ${x.json}"],
      # number keywords
      [x.kind != "number" || !can(n.schema.minimum) || try(n.value >= n.schema.minimum, true) ? "" : "${x.at} must be >= ${try(n.schema.minimum, "")}${x.hint}, got ${x.json}"],
      [x.kind != "number" || !can(n.schema.maximum) || try(n.value <= n.schema.maximum, true) ? "" : "${x.at} must be <= ${try(n.schema.maximum, "")}${x.hint}, got ${x.json}"],
      [x.kind != "number" || !can(n.schema.multipleOf) || try(floor(n.value / n.schema.multipleOf) == n.value / n.schema.multipleOf, true) ? "" : "${x.at} must be multiple of ${try(n.schema.multipleOf, "")}${x.hint}, got ${x.json}"],
      # array keywords
      [x.kind != "array" || !can(n.schema.minItems) || try(length(n.value) >= n.schema.minItems, true) ? "" : "${x.at} must NOT have fewer than ${try(n.schema.minItems, "")} items${x.hint}, got ${x.json}"],
      [x.kind != "array" || !can(n.schema.maxItems) || try(length(n.value) <= n.schema.maxItems, true) ? "" : "${x.at} must NOT have more than ${try(n.schema.maxItems, "")} items${x.hint}, got ${x.json}"],
      [x.kind != "array" || !try(n.schema.uniqueItems, false) || try(length(distinct([for v in n.value : jsonencode(v)])) == length(n.value), true) ? "" : "${x.at} must NOT have duplicate items${x.hint}, got ${x.json}"],
      # object keywords
      # (keys() inside a for is type-checked even when it iterates nothing, hence the try)
      [for k in(x.kind == "object" ? try(n.schema.required, []) : []) : "${x.pre}${k} is missing" if !contains(try(keys(n.value), []), k)],
      [for k in(x.kind == "object" && try(n.schema.additionalProperties == false, false) ? keys(n.value) : []) : "${x.pre}${k} is not a known setting" if !contains(keys(try(n.schema.properties, {})), k)],
    )
  ]) : e if e != ""]])

  # ---- 2. What the schema cannot express, as in parseConfig() after the schema; c is a file of the right shape.
  c = length(local.schema_errors) == 0 && local.json_ok ? local.raw : null

  # first address and size of an IPv4 CIDR the schema accepted
  ranges = local.c == null ? {} : { for cidr in distinct(concat(local.c.allowedIngressCidrs, [local.c.vpcCidr, "10.7.7.0/24"])) : cidr => {
    first = sum([for i, o in split(".", split("/", cidr)[0]) : tonumber(o) * pow(256, 3 - i)])
    size  = pow(2, 32 - tonumber(split("/", cidr)[1]))
  } }
  host_bits = "has host bits set (the address is not the first of its network)"
  # Graviton families carry a g after the generation digit (c6g, c7gn, m6gd, t4g).
  arm_family = "^[a-z]+[0-9]+[a-z]*g[a-z]*\\."

  # platformOf() of cdk/lib/config.ts: platform, absent ecs.
  platform = try(local.c.platform, "ecs")
  # Sizes EKS Auto Mode does not launch ("Instance size is not nano, micro or small", Auto Mode managed instances).
  auto_mode_small      = "\\.(nano|micro|small)$"
  auto_mode_small_hint = "is of size nano, micro or small, which EKS Auto Mode does not launch; choose medium or larger"
  # AUTO_MODE_ONE_CPU of cdk/lib/config.ts: size medium outside the t family has 1 vCPU; Auto Mode needs more than 1 CPU.
  auto_mode_one_cpu      = "^[a-su-z][a-z0-9-]*\\.medium$"
  auto_mode_one_cpu_hint = "has 1 vCPU (size medium outside the t family), and EKS Auto Mode launches only types with more than 1 CPU; choose large or larger, or a t type such as t3a.medium"
  # maintenanceGapHours() of cdk/lib/config.ts: the longest run of hours of the week (mon 0:00 is hour 0, read in
  # maintenance.timeZone, over the end of the week) that no maintenance window covers; 168 when none covers an hour.
  # shortcut: local hours of a 168-hour week, as there; in the week of a daylight saving change the real gap is one hour
  # longer or shorter (Europe/Berlin, window Saturday 2-5: 166 real hours instead of 165), which eks.forcedDrainHours
  # (at least 1) covers. Upgrade together with cdk/lib/config.ts.
  weekdays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
  maintenance_hours = [for i in range(168) : i if anytrue([for w in try(local.c.maintenance.windows, []) :
  contains(w.days, local.weekdays[floor(i / 24)]) && w.fromHour <= i % 24 && i % 24 < w.toHour])]
  maintenance_gap = length(local.maintenance_hours) == 0 ? 168 : max([for h in range(168) : min([for c in local.maintenance_hours : (c - h + 168) % 168]...)]...)

  rule_errors = local.c == null ? [] : compact(concat(
    [for i, cidr in local.c.allowedIngressCidrs : local.ranges[cidr].first % local.ranges[cidr].size == 0 ? "" : "allowedIngressCidrs[${i}] ${jsonencode(cidr)} ${local.host_bits}"],
    [local.ranges[local.c.vpcCidr].first % local.ranges[local.c.vpcCidr].size == 0 ? "" : "vpcCidr ${jsonencode(local.c.vpcCidr)} ${local.host_bits}"],
    [local.ranges[local.c.vpcCidr].first < local.ranges["10.7.7.0/24"].first + local.ranges["10.7.7.0/24"].size && local.ranges["10.7.7.0/24"].first < local.ranges[local.c.vpcCidr].first + local.ranges[local.c.vpcCidr].size ? "vpcCidr ${local.c.vpcCidr} contains 10.7.7.0/24, the addresses built into the BigBlueButton images; choose another range like 10.20.0.0/16" : ""],
    [local.c.aurora.maxCapacity < local.c.aurora.minCapacity ? "aurora.maxCapacity must not be below aurora.minCapacity" : ""],
    # Fargate's CPU and memory pairs, as in parseConfig(); the schema has the steps and 30 GiB.
    [try(local.c.recording.worker, null) == null ? "" : (
      local.c.recording.worker.memoryMiB >= 2 * local.c.recording.worker.cpu && local.c.recording.worker.memoryMiB <= 8 * local.c.recording.worker.cpu ? "" :
      "recording.worker.memoryMiB must be from 2 to 8 times recording.worker.cpu (Fargate), from ${2 * local.c.recording.worker.cpu} to ${min(8 * local.c.recording.worker.cpu, 30720)} for cpu ${local.c.recording.worker.cpu}, got ${local.c.recording.worker.memoryMiB}"
    )],
    [can(regex(local.arm_family, local.c.bbb.instanceType)) ? "bbb.instanceType ${local.c.bbb.instanceType} is an arm64 (Graviton) type; the BigBlueButton images run on x86_64 only" : ""],
    [can(regex(local.arm_family, local.c.turn.instanceType)) ? "turn.instanceType ${local.c.turn.instanceType} is an arm64 (Graviton) type; the TURN hosts boot the x86_64 ECS-optimized AMI" : ""],
    [local.c.turn.relayPorts.to < local.c.turn.relayPorts.from ? "turn.relayPorts.to must not be below turn.relayPorts.from" : ""],
    [contains(["conference", "scalelite", "bbb", "collabora"], local.c.turn.label) ? "turn.label ${jsonencode(local.c.turn.label)} is taken; choose another, like turn" : ""],
    [local.c.bbb.maxHosts < local.c.bbb.minHosts ? "bbb.maxHosts must not be below bbb.minHosts" : ""],
    [local.c.bbb.warmPool > local.c.bbb.maxHosts ? "bbb.warmPool must not be above bbb.maxHosts" : ""],
    [contains(local.locked, local.c.bbb.generation) ? "" : "bbb.generation ${jsonencode(local.c.bbb.generation)} ${local.not_locked}"],
    [for i, r in try(local.c.bbb.retiring, []) : r.generation == local.c.bbb.generation ?
      "bbb.retiring[${i}].generation must not be bbb.generation (${local.c.bbb.generation}): the generation that drains is another one" :
    contains(local.locked, r.generation) ? "" : "bbb.retiring[${i}].generation ${jsonencode(r.generation)} ${local.not_locked}"],
    [contains(local.time_zones, lower(local.c.scaler.minHostsSchedule.timeZone)) ? "" : "scaler.minHostsSchedule.timeZone ${jsonencode(local.c.scaler.minHostsSchedule.timeZone)} is not a time zone this runtime knows, like Europe/Berlin"],
    flatten([for i, w in local.c.scaler.minHostsSchedule.windows : [
      w.toHour <= w.fromHour ? "scaler.minHostsSchedule.windows[${i}].toHour must be above fromHour (a window over midnight is two windows)" : "",
      w.minHosts > local.c.bbb.maxHosts ? "scaler.minHostsSchedule.windows[${i}].minHosts must not be above bbb.maxHosts" : "",
    ]]),
    [try(local.c.maintenance, null) == null ? "" : contains(local.time_zones, lower(local.c.maintenance.timeZone)) ? "" : "maintenance.timeZone ${jsonencode(local.c.maintenance.timeZone)} is not a time zone this runtime knows, like Europe/Berlin"],
    [for i, w in try(local.c.maintenance.windows, []) : w.toHour <= w.fromHour ? "maintenance.windows[${i}].toHour must be above fromHour (a window over midnight is two windows)" : ""],
    [local.platform == "eks" && try(local.c.eks, null) == null ? "eks is missing: platform eks needs the eks block" : ""],
    [local.platform != "eks" && try(local.c.eks, null) != null ? "eks must not be set unless platform is eks (absent: ecs)" : ""],
    flatten([for i, t in try(local.c.eks.frontendInstanceTypes, []) : [
      can(regex(local.arm_family, t)) ? "eks.frontendInstanceTypes[${i}] ${t} is an arm64 (Graviton) type; the Greenlight and Scalelite nodes are x86_64 only" : "",
      can(regex(local.auto_mode_one_cpu, t)) ? "eks.frontendInstanceTypes[${i}] ${t} ${local.auto_mode_one_cpu_hint}" : "",
      can(regex(local.auto_mode_small, t)) ? "eks.frontendInstanceTypes[${i}] ${t} ${local.auto_mode_small_hint}" : "",
    ]]),
    [try(local.c.eks, null) == null ? "" : local.c.eks.nodeMaxAgeHours + 2 * local.c.eks.forcedDrainHours <= 504 ? "" :
    "eks.nodeMaxAgeHours plus twice eks.forcedDrainHours must be at most 504 (21 days, the longest a node runs on EKS Auto Mode; its terminationGracePeriod is twice eks.forcedDrainHours), got ${local.c.eks.nodeMaxAgeHours + 2 * local.c.eks.forcedDrainHours}"],
    [local.platform == "eks" && local.c.bbb.warmPool != 0 ? "bbb.warmPool must be 0 with platform eks: EKS Auto Mode keeps no stopped hosts" : ""],
    # Landing F11 (PE2b finding F4): EKS_NO_RECORDING_WORKER of cdk/lib/config.ts.
    [local.platform == "eks" && try(local.c.recording.offHost, false) == true ? "recording.offHost must be false with platform eks: platform eks has no recording worker yet, so no recording a host hands off would be processed or published; leave recording out or set offHost false" : ""],
    [local.platform == "eks" && can(regex(local.auto_mode_one_cpu, local.c.bbb.instanceType)) ? "bbb.instanceType ${local.c.bbb.instanceType} ${local.auto_mode_one_cpu_hint}" : ""],
    [local.platform == "eks" && can(regex(local.auto_mode_small, local.c.bbb.instanceType)) ? "bbb.instanceType ${local.c.bbb.instanceType} ${local.auto_mode_small_hint}" : ""],
    [local.platform == "eks" && can(regex(local.auto_mode_one_cpu, local.c.turn.instanceType)) ? "turn.instanceType ${local.c.turn.instanceType} ${local.auto_mode_one_cpu_hint}" : ""],
    [local.platform == "eks" && can(regex(local.auto_mode_small, local.c.turn.instanceType)) ? "turn.instanceType ${local.c.turn.instanceType} ${local.auto_mode_small_hint}" : ""],
    [local.platform == "eks" && try(local.c.maintenance, null) == null ? "maintenance is missing: platform eks needs it, so that the scaler replaces each node in a window before EKS Auto Mode does" : ""],
    [local.platform != "eks" || try(local.c.maintenance, null) == null || try(local.c.eks, null) == null ? "" : (
      local.c.eks.nodeMaxAgeHours >= local.c.maintenance.hostMaxAgeHours + local.maintenance_gap + local.c.scaler.drainNotifyHours ? "" :
      "eks.nodeMaxAgeHours must be at least maintenance.hostMaxAgeHours plus the longest time without a maintenance window (${local.maintenance_gap} hours) plus scaler.drainNotifyHours, so that the scaler replaces a node before EKS Auto Mode does: at least ${local.c.maintenance.hostMaxAgeHours + local.maintenance_gap + local.c.scaler.drainNotifyHours}, got ${local.c.eks.nodeMaxAgeHours}"
    )],
    [try(local.c.dockerHubCredentialArn, "") == "" ? "" : (
      split(":", local.c.dockerHubCredentialArn)[3] == local.c.region && split(":", local.c.dockerHubCredentialArn)[4] == local.c.account ? "" :
      "dockerHubCredentialArn must name a secret in account ${local.c.account} and region ${local.c.region}, got ${split(":", local.c.dockerHubCredentialArn)[4]} and ${split(":", local.c.dockerHubCredentialArn)[3]}"
    )],
  ))

  # Every problem at once, like the CDK loader; parseConfig() also checks the name, which loadConfig() has checked.
  errors = concat(
    local.load_errors,
    length(local.too_deep) == 0 ? [] : ["config/schema.json is deeper than the walk in terraform/modules/config/main.tf reads (${join(", ", local.too_deep)}); add a level"],
    length(local.unknown_keywords) == 0 ? [] : ["config/schema.json uses ${join(", ", local.unknown_keywords)}, which terraform/modules/config/main.tf does not evaluate; add it to the walk"],
    local.schema_errors,
    local.rule_errors,
  )

  # recordingAnywhere() of cdk/lib/config.ts. Whether any deployed generation records: bbb.recording of
  # the active one, or the entry of bbb.retiring. What serves recordings outside the hosts follows it (the recording
  # files group, the access point /recordings/unpublished; Scalelite's RECORDING_DISABLED and the retention
  # run); each generation's own tasks follow their own value. tools/config-parity.mjs compares it with the CDK value.
  recording_anywhere = local.c == null ? null : local.c.bbb.recording || anytrue([for r in try(local.c.bbb.retiring, []) : r.recording])

  # recordingServices() of cdk/lib/config.ts. The recording parts outside the hosts follow this, not
  # recording_anywhere: they stay while a generation records or bbb.recordingsDeleted (absent: false) is not set, so the
  # recordings stored before recording was turned off stay reachable and the retention run deletes them.
  recording_services = local.c == null ? null : local.recording_anywhere || !try(local.c.bbb.recordingsDeleted, false)
}
