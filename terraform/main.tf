# The Terraform form of the CDK app: one root module, one state per stage, one
# module per CDK stack with the same name and the same order. CDK leads: a module follows its stack
# once that has landed, and tools/config-parity.mjs keeps configuration and order equal.
#
# The configuration, images.lock.json and generations.lock.json are read once, in modules/config, from the files the
# CDK app reads; nothing here keeps a copy.

module "config" {
  source           = "./modules/config"
  name             = var.config
  config_dir       = var.config_dir
  generations_lock = var.generations_lock
  eks_preview      = var.eks_preview
}

locals {
  config = module.config.config
  tags   = module.config.tags
}

# The seven layers in the order of cdk/lib/app.ts DEPENDS_ON. Network and Data, Registry, Cluster
# and Media, Frontend and Scaler hold their resources. Where a layer takes
# another's outputs, the dependency follows from them as well; depends_on stays as the order tools/config-parity.mjs compares, and comes first
# in each block.
module "network" {
  source             = "./modules/network"
  config             = local.config
  recording_services = module.config.recording_services
}

module "data" {
  source             = "./modules/data"
  depends_on         = [module.network]
  config             = local.config
  recording_services = module.config.recording_services
  network            = module.network
}

module "registry" {
  source     = "./modules/registry"
  depends_on = [module.network]
  config     = local.config
  # Collabora's image only with collabora.enabled (landing S1-04), as the CDK Registry stack filters it.
  images = { for k, e in module.config.images.by_key : k => e if k != "collabora" || try(local.config.collabora.enabled, false) }
  tags   = local.tags
}

# The CDK synth warning of the Registry stack without dockerHubCredentialArn, as a check: a warning in
# plan and apply, never a stop.
check "docker_hub_direct" {
  assert {
    condition = length(module.registry.direct_images) == 0
    error_message = join("", [
      "dockerHubCredentialArn is not set: ${length(module.registry.direct_images)} of ${length(module.registry.images)} images are pulled anonymously and directly ",
      "from Docker Hub (docker.io, pinned by digest), without the ECR pull-through cache. Docker Hub allows anonymous users ",
      "100 pulls per 6 hours per IPv4 address or IPv6 /64 subnet (docs.docker.com/docker-hub/usage); every start of a task ",
      "or host pulls again. For customer-facing operation, store a Docker Hub access token and set dockerHubCredentialArn ",
      "(cdk/README.md, \"Docker Hub credentials\").",
    ])
  }
}

module "cluster" {
  source     = "./modules/cluster"
  depends_on = [module.network, module.data]
  config     = local.config
  vpc_id     = module.network.vpc_id
  key_arn    = module.data.key_arn
  # Platform eks (landing E02): the control plane in the isolated subnets with its group, the role of the Data layer.
  # Landing E04: the applier in the isolated subnets with its group; the nodes in the public subnets with the groups of
  # the BigBlueButton hosts and of Greenlight and Scalelite.
  subnet_ids                   = module.network.isolated_subnet_ids
  control_plane_security_group = try(module.network.security_group_ids["eksControlPlane"], null)
  cluster_role_arn             = module.data.eks_cluster_role_arn
  public_subnet_ids            = module.network.public_subnet_ids
  node_security_groups         = { bbbHost = module.network.security_group_ids["bbbHost"], tasks = module.network.security_group_ids["tasks"] }
  applier_security_group       = try(module.network.security_group_ids["eksApplier"], null)
}

module "frontend" {
  source             = "./modules/frontend"
  depends_on         = [module.network, module.data, module.registry, module.cluster]
  config             = local.config
  recording_services = module.config.recording_services
  network            = module.network
  data               = module.data
  registry           = module.registry
  cluster            = module.cluster
  # Platform eks (landing E05): the add-on versions of eks.lock.json.
  eks_addons = module.config.eks_addons
}

# Platform eks (landing E06b): the slots as pods of the EKS cluster, in the preview as well (output config).
module "media" {
  source     = "./modules/media"
  depends_on = [module.network, module.data, module.registry, module.cluster, module.frontend]
  config     = module.config.config
  network    = module.network
  data       = module.data
  registry   = module.registry
  cluster    = module.cluster
  # The generations' image sets and the upstream host files; the Frontend's HTTPS listeners
  # for the slots' host rules.
  generations    = module.config.generations
  upstream_files = { for k, d in data.http.upstream : k => d.response_body }
  listeners      = module.frontend.listeners
  # The operator's time-bound teardown decision for the generation guard.
  teardown_until = var.teardown_until
}

# The single upstream files of images.lock.json the BigBlueButton hosts get (scalelite_post_publish.rb), fetched at
# plan and used only with the SHA-256 the lock pins, as the CDK synth does (upstreamFile()). Here in the root module, so
# that the plan reads them (a data source inside a module with depends_on is read only at apply). No AWS call; the
# plan needs the network to the URL once.
data "http" "upstream" {
  for_each = module.config.images.files
  url      = each.value.url

  lifecycle {
    postcondition {
      condition     = self.status_code == 200 && sha256(self.response_body) == each.value.sha256
      error_message = "${each.key}: ${each.value.url} has SHA-256 ${sha256(self.response_body)} (HTTP ${self.status_code}), images.lock.json pins ${each.value.sha256}; not used."
    }
  }
}

# The scaler finds the slot groups by their tags and name prefix, as in CDK; it takes nothing from Media.
# Except the TURN NLB's and target groups' full names for an alarm and the dashboard, as the CDK Scaler
# stack imports them; the load balancers, target groups and services of Frontend likewise.
# Platform ecs only, as buildApp() builds ScalerStack only for ecs (landing F10): with platform eks none, so that plan,
# apply and destroy of an eks stage need no -target.
module "scaler" {
  source             = "./modules/scaler"
  depends_on         = [module.network, module.data, module.cluster, module.frontend, module.media]
  count              = try(local.config.platform, "ecs") == "ecs" ? 1 : 0
  config             = local.config
  recording_services = module.config.recording_services
  network            = module.network
  data               = module.data
  frontend           = module.frontend
  media              = module.media
}

# An ECS state from before landing F10 keeps its Scaler layer where it is.
moved {
  from = module.scaler
  to   = module.scaler[0]
}

# Platform eks (landing E06c): the Scaler layer of EksScalerStack (cdk/lib/eks-scaler-stack.ts), the scaler, its probe
# and its kube function, which fills the prefix list bbb-<stage>-own-hosts from the Auto Mode nodes (TURN relays to the
# BigBlueButton nodes through it). One instance with platform eks, none with ecs; module.scaler above has the reverse.
module "scaler_eks" {
  source     = "./modules/scaler/eks"
  depends_on = [module.network, module.data, module.cluster, module.frontend, module.media]
  count      = try(local.config.platform, "ecs") == "eks" ? 1 : 0
  config     = local.config
  network    = module.network
  data       = module.data
  frontend   = module.frontend
  media      = module.media
  cluster = {
    name                  = module.cluster.eks.cluster_name
    endpoint              = module.cluster.eks.endpoint
    certificate_authority = module.cluster.eks.ca_data
  }
}
