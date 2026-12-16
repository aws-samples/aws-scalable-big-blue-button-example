# The Registry layer, the counterpart of the CDK stack Bbb-<stage>-Registry (cdk/lib/registry-stack.ts):
# the upstream images in this account. ECR pull-through cache rules for ECR Public (always, no credentials) and for
# Docker Hub (only with dockerHubCredentialArn: the owner stores the token, this module names only the secret's ARN),
# one repository per upstream repository of images.lock.json made here up front, and a creation template per rule for
# a repository the lock does not name. The later layers take image references and pull rights only from the outputs.
#
# Without dockerHubCredentialArn there is no Docker Hub rule, because ECR
# cannot create one without credentials: the Docker Hub images are pulled anonymously and directly from Docker Hub, by
# digest, and only the ECR Public rule, its repositories and its creation template remain. The root module warns then.
#
# No data source: every ARN and reference is built from the configuration's account and region, as the CDK stack
# builds them from names, so the plan runs offline.

locals {
  stage = var.config.stage

  # CACHE_RULES of cdk/lib/upstream-image.ts: the repository prefix in this account and the registry behind it.
  cache_rules = {
    "docker-hub" = "registry-1.docker.io"
    "ecr-public" = "public.ecr.aws"
  }
  docker_hub_credential_arn = try(var.config.dockerHubCredentialArn, "")
  rules                     = local.docker_hub_credential_arn == "" ? ["ecr-public"] : ["docker-hub", "ecr-public"]

  # parseRef() and cachedRepository(): a Docker Official Image (a Docker Hub name without a namespace, such as postgres)
  # comes from its copy on ECR Public, docker/library/<name>; every other image from Docker Hub.
  parsed = { for k, e in var.images : k => regex("^(?P<name>[a-z0-9]+(?:[._/-][a-z0-9]+)*):(?P<tag>[\\w][\\w.-]*)@(?P<digest>sha256:[0-9a-f]{64})$", e.ref) }
  sources = { for k, p in local.parsed : k => strcontains(p.name, "/") ?
    { rule = "docker-hub", repository = "docker-hub/${p.name}" } :
    { rule = "ecr-public", repository = "ecr-public/docker/library/${p.name}" }
  }
  from_cache = { for k, s in local.sources : k => contains(local.rules, s.rule) }
  # One repository per upstream repository: the four Scalelite tags share one.
  repositories = toset([for k, s in local.sources : s.repository if local.from_cache[k]])

  # The region is eu-central-1 only (config/schema.json), so the partition is aws and the URL suffix amazonaws.com.
  registry        = "${var.config.account}.dkr.ecr.${var.config.region}.amazonaws.com"
  repository_arn  = "arn:aws:ecr:${var.config.region}:${var.config.account}:repository"
  images          = { for k, p in local.parsed : k => local.from_cache[k] ? "${local.registry}/${local.sources[k].repository}@${p.digest}" : "docker.io/${var.images[k].ref}" }
  repository_arns = { for k, s in local.sources : k => local.from_cache[k] ? "${local.repository_arn}/${s.repository}" : null }

  # KEEP_IMAGES of cdk/lib/registry-stack.ts, the same rule for the repositories made here and for those a creation
  # template makes. An image index, its platform manifest and its attestation can count as three; Scalelite (four tags)
  # holds twelve per release, so 30 keep the running release and the one before it.
  # shortcut: a count, not "still referenced by a task definition"; revisit if a proof run shows an expired image in use.
  keep_images = 30
  lifecycle_policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "keep the newest ${local.keep_images} images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = local.keep_images }
      action       = { type = "expire" }
    }]
  })
}

# Encrypted with ECR's AWS managed key (aws/ecr), as in the CDK stack: the images are public upstream images, and the
# stage key of modules/data would make Registry depend on Data, which the CDK app does not have. No repository policy:
# pull rights are identity policies of the roles that pull (outputs pull and repository_arns).
resource "aws_ecr_repository" "this" {
  for_each             = local.repositories
  name                 = each.key
  image_tag_mutability = "IMMUTABLE"
  # terraform destroy removes the repository with its cached images (CDK: RemovalPolicy.DESTROY, emptyOnDelete).
  force_delete = true

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "KMS"
  }
}

resource "aws_ecr_lifecycle_policy" "this" {
  for_each   = aws_ecr_repository.this
  repository = each.value.name
  policy     = local.lifecycle_policy
}

resource "aws_ecr_pull_through_cache_rule" "this" {
  for_each              = toset(local.rules)
  ecr_repository_prefix = each.key
  upstream_registry_url = local.cache_rules[each.key]
  # Only the ARN: the owner creates the secret; its value never reaches this module, the plan or the state.
  credential_arn = each.key == "docker-hub" ? local.docker_hub_credential_arn : null
}

# The safety net for a repository the lock does not name. ECR assumes this role to create it, because the template
# sets tags and KMS. The template cannot set scan on push; that stays registry-wide, not set here.
resource "aws_iam_role" "creation_template" {
  name_prefix = "bbb-${local.stage}-ecr-create-"
  description = "${var.tags.project} ${local.stage}: ECR creates pull-through cache repositories with this role"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Action = "sts:AssumeRole", Effect = "Allow", Principal = { Service = "ecr.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy" "creation_template" {
  name = "create"
  role = aws_iam_role.creation_template.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["ecr:CreateRepository", "ecr:TagResource"]
      Resource = [for p in local.rules : "${local.repository_arn}/${p}/*"]
    }]
  })
}

resource "aws_ecr_repository_creation_template" "this" {
  for_each             = toset(local.rules)
  prefix               = each.key
  applied_for          = ["PULL_THROUGH_CACHE"]
  description          = "${var.tags.project} ${local.stage}: ${each.key} repositories that images.lock.json does not name"
  image_tag_mutability = "IMMUTABLE"
  lifecycle_policy     = local.lifecycle_policy
  resource_tags        = var.tags
  custom_role_arn      = aws_iam_role.creation_template.arn
  # The role may create repositories only once its policy is in place.
  depends_on = [aws_iam_role_policy.creation_template]

  encryption_configuration {
    encryption_type = "KMS"
  }
}
