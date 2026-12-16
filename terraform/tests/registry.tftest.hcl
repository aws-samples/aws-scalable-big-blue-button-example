# terraform test, offline (owner-order: 2026-11-12 (Terraform registry; CDK leads, Terraform
# follows)): modules/registry with the mock AWS provider, applied against the mock (no AWS call). The assertions are
# those of cdk/test/registry.test.ts for the Registry stack, with and without dockerHubCredentialArn;
# tools/parity-check.mjs compares the whole layer with the CDK template in both variants.

mock_provider "aws" {
  source = "./tests/mocks"
}

variables {
  # The keep-the-newest-30 rule of cdk/lib/registry-stack.ts (KEEP_IMAGES), written out.
  lifecycle = {
    rules = [{
      rulePriority = 1
      description  = "keep the newest 30 images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 30 }
      action       = { type = "expire" }
    }]
  }
  digest = "@sha256:[0-9a-f]{64}$"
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

run "example" {
  module {
    source = "./modules/registry"
  }

  variables {
    config = run.example_config.config
    # As the root module passes it: Collabora's image only with collabora.enabled (landing S1-04).
    images = { for k, e in run.example_config.images.by_key : k => e if k != "collabora" }
    tags   = run.example_config.tags
  }

  assert {
    condition = (
      length(aws_ecr_repository.this) == 19 &&
      contains(keys(aws_ecr_repository.this), "docker-hub/alangecker/bbb-docker-web") &&
      toset([for n in keys(aws_ecr_repository.this) : n if endswith(n, "/scalelite")]) == toset(["docker-hub/blindsidenetwks/scalelite"]) &&
      length([for n in keys(aws_ecr_repository.this) : n if startswith(n, "ecr-public/")]) == 2 &&
      contains(keys(aws_ecr_repository.this), "docker-hub/valkey/valkey") &&
      alltrue([for n in ["postgres", "alpine"] : contains(keys(aws_ecr_repository.this), "ecr-public/docker/library/${n}")])
    )
    error_message = "One repository per upstream repository of images.lock.json (the four Scalelite tags share one); Docker Official Images under ecr-public/docker/library, the rest under docker-hub."
  }

  assert {
    condition = alltrue([for k, e in var.images : contains(keys(aws_ecr_repository.this),
    strcontains(split(":", e.ref)[0], "/") ? "docker-hub/${split(":", e.ref)[0]}" : "ecr-public/docker/library/${split(":", e.ref)[0]}")])
    error_message = "Every lock entry has its repository."
  }

  assert {
    condition = alltrue([for r in aws_ecr_repository.this : (
      r.image_tag_mutability == "IMMUTABLE" && r.image_scanning_configuration[0].scan_on_push &&
      r.encryption_configuration[0].encryption_type == "KMS" && r.force_delete
    )])
    error_message = "Every repository: immutable tags, scan on push, KMS (aws/ecr), emptied and deleted with the stage."
  }

  assert {
    condition = (
      toset(keys(aws_ecr_lifecycle_policy.this)) == toset(keys(aws_ecr_repository.this)) &&
      alltrue([for k, p in aws_ecr_lifecycle_policy.this : p.repository == k && jsondecode(p.policy) == var.lifecycle])
    )
    error_message = "Every repository keeps the newest 30 images over all tags, and no more."
  }

  assert {
    condition = (
      toset(keys(aws_ecr_pull_through_cache_rule.this)) == toset(["docker-hub", "ecr-public"]) &&
      aws_ecr_pull_through_cache_rule.this["docker-hub"].upstream_registry_url == "registry-1.docker.io" &&
      aws_ecr_pull_through_cache_rule.this["docker-hub"].credential_arn == run.example_config.config.dockerHubCredentialArn &&
      aws_ecr_pull_through_cache_rule.this["ecr-public"].upstream_registry_url == "public.ecr.aws" &&
      aws_ecr_pull_through_cache_rule.this["ecr-public"].credential_arn == null &&
      alltrue([for r in aws_ecr_pull_through_cache_rule.this : r.custom_role_arn == null && r.upstream_repository_prefix == null])
    )
    error_message = "Two rules: docker-hub at registry-1.docker.io with the configured secret ARN, ecr-public at public.ecr.aws without credentials."
  }

  assert {
    condition     = can(regex("^arn:aws:secretsmanager:eu-central-1:123456789012:secret:ecr-pullthroughcache/", aws_ecr_pull_through_cache_rule.this["docker-hub"].credential_arn))
    error_message = "The Docker Hub credentials are a reference to a secret with the prefix ecr-pullthroughcache/, never a value."
  }

  assert {
    condition = (
      toset(keys(aws_ecr_repository_creation_template.this)) == toset(keys(aws_ecr_pull_through_cache_rule.this)) &&
      alltrue([for p, t in aws_ecr_repository_creation_template.this : (
        t.prefix == p && toset(t.applied_for) == toset(["PULL_THROUGH_CACHE"]) && t.image_tag_mutability == "IMMUTABLE" &&
        t.encryption_configuration[0].encryption_type == "KMS" && jsondecode(t.lifecycle_policy) == var.lifecycle &&
        t.repository_policy == null && t.custom_role_arn == aws_iam_role.creation_template.arn &&
        t.resource_tags == tomap({ project = "scalable-bigbluebutton", stage = "example", owner = "example-team" }) &&
        t.description == "scalable-bigbluebutton example: ${p} repositories that images.lock.json does not name"
      )])
    )
    error_message = "A creation template per rule prefix, with the settings of the repositories, the tags and the creation role."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role.creation_template.assume_role_policy).Statement == [{ Action = "sts:AssumeRole", Effect = "Allow", Principal = { Service = "ecr.amazonaws.com" } }] &&
      jsondecode(aws_iam_role_policy.creation_template.policy).Statement == [{
        Effect   = "Allow", Action = ["ecr:CreateRepository", "ecr:TagResource"],
        Resource = ["arn:aws:ecr:eu-central-1:123456789012:repository/docker-hub/*", "arn:aws:ecr:eu-central-1:123456789012:repository/ecr-public/*"]
      }] &&
      aws_iam_role_policy.creation_template.role == aws_iam_role.creation_template.id
    )
    error_message = "The creation role: assumed by ECR only, may create and tag repositories under the two prefixes only."
  }

  assert {
    condition = alltrue([for k, e in var.images : (
      can(regex(var.digest, output.images[k])) &&
      regex(var.digest, output.images[k]) == regex(var.digest, e.ref) &&
      output.images[k] == "123456789012.dkr.ecr.eu-central-1.amazonaws.com/${strcontains(split(":", e.ref)[0], "/") ? "docker-hub" : "ecr-public/docker/library"}/${split(":", e.ref)[0]}${regex(var.digest, e.ref)}"
    )]) && toset(keys(output.images)) == toset(keys(var.images))
    error_message = "Every lock key maps to its in-account repository by the digest of the lock, without the tag."
  }

  assert {
    condition = (
      alltrue([for k, arn in output.repository_arns : contains([for n in keys(aws_ecr_repository.this) : "arn:aws:ecr:eu-central-1:123456789012:repository/${n}"], arn)]) &&
      output.repository_arns["scalelite-api"] == output.repository_arns["scalelite-poller"] &&
      output.repository_arns["bbb-v4.0.2/redis"] == "arn:aws:ecr:eu-central-1:123456789012:repository/docker-hub/valkey/valkey" &&
      output.pull == { repository_actions = ["ecr:BatchGetImage", "ecr:BatchImportUpstreamImage", "ecr:GetDownloadUrlForLayer"], authorization_actions = ["ecr:GetAuthorizationToken"] } &&
      length(output.direct_images) == 0
    )
    error_message = "Pull rights: each key names exactly its own repository (no wildcard), the three pull actions and the token on *, nothing straight from Docker Hub."
  }
}

run "direct_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "no-docker-arn"
    config_dir = "../config/valid"
  }
}

run "direct" {
  module {
    source = "./modules/registry"
  }

  variables {
    config = run.direct_config.config
    images = { for k, e in run.direct_config.images.by_key : k => e if k != "collabora" }
    tags   = run.direct_config.tags
  }

  assert {
    condition = (
      toset(keys(aws_ecr_pull_through_cache_rule.this)) == toset(["ecr-public"]) &&
      aws_ecr_pull_through_cache_rule.this["ecr-public"].credential_arn == null &&
      toset(keys(aws_ecr_repository_creation_template.this)) == toset(["ecr-public"]) &&
      toset(keys(aws_ecr_repository.this)) == toset(["ecr-public/docker/library/alpine", "ecr-public/docker/library/postgres"]) &&
      output.rules == tolist(["ecr-public"])
    )
    error_message = "Without dockerHubCredentialArn: only the ecr-public rule, its creation template and its two repositories; nothing for Docker Hub."
  }

  assert {
    condition = jsondecode(aws_iam_role_policy.creation_template.policy).Statement == [{
      Effect   = "Allow", Action = ["ecr:CreateRepository", "ecr:TagResource"],
      Resource = ["arn:aws:ecr:eu-central-1:123456789012:repository/ecr-public/*"]
    }]
    error_message = "The creation role may create repositories under ecr-public only."
  }

  assert {
    condition = alltrue([for k, e in var.images : strcontains(split(":", e.ref)[0], "/") ? (
      output.images[k] == "docker.io/${e.ref}" && output.repository_arns[k] == null) : (
      output.images[k] == "123456789012.dkr.ecr.eu-central-1.amazonaws.com/ecr-public/docker/library/${split(":", e.ref)[0]}${regex(var.digest, e.ref)}" &&
      output.repository_arns[k] == "arn:aws:ecr:eu-central-1:123456789012:repository/ecr-public/docker/library/${split(":", e.ref)[0]}"
    )])
    error_message = "docker.io/<name>:<tag>@<digest> of the lock for Docker Hub, without an ECR right; in-account for ECR Public."
  }

  assert {
    condition     = length(output.direct_images) == 20 && contains(output.direct_images, "bbb-v4.0.2/redis") && !contains(output.direct_images, "bbb-v4.0.2/postgres") && contains(output.direct_images, "greenlight")
    error_message = "20 of 22 images come straight from Docker Hub, Valkey (key redis) among them; postgres and alpine through the ECR Public cache."
  }
}
