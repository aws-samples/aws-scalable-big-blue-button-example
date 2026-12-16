# What the CDK Registry stack hands to later stacks (RegistryStack.image(), .grantPull(), .repositories, .rules).

output "images" {
  description = "The reference of every image of images.lock.json by key, by digest: <account>.dkr.ecr.<region>.amazonaws.com/<repository>@sha256:<digest> through the cache, or docker.io/<name>:<tag>@sha256:<digest> for a Docker Hub image without dockerHubCredentialArn (RegistryStack.image())."
  value       = local.images
}

output "repository_arns" {
  description = "The repository each image key is pulled from, null for an image straight from Docker Hub (RegistryStack.grantPull()): a role that pulls the images of some keys gets pull.repository_actions on the distinct non-null ARNs of those keys and pull.authorization_actions on *, and no ECR right at all when all of its keys are null."
  value       = local.repository_arns
}

output "pull" {
  description = "The actions of a pull grant. On the repositories: BatchImportUpstreamImage imports a digest's first pull from upstream into the existing repository. On *: GetAuthorizationToken has no resource-level permission."
  value = {
    repository_actions    = ["ecr:BatchGetImage", "ecr:BatchImportUpstreamImage", "ecr:GetDownloadUrlForLayer"]
    authorization_actions = ["ecr:GetAuthorizationToken"]
  }
}

output "repositories" {
  description = "The repositories this layer makes, name to ARN, such as docker-hub/alangecker/bbb-docker-web."
  value       = { for name, r in aws_ecr_repository.this : name => r.arn }
}

output "rules" {
  description = "The cache rules this layer makes: ecr-public always, docker-hub only with dockerHubCredentialArn."
  value       = local.rules
}

output "direct_images" {
  description = "The keys whose image comes straight from Docker Hub (no dockerHubCredentialArn), empty otherwise."
  value       = sort([for k, cached in local.from_cache : k if !cached])
}
