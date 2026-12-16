output "stage" {
  description = "The stage: the name of the configuration."
  value       = local.config.stage
}

output "tags" {
  description = "The tags the provider puts on every resource (project, stage, owner)."
  value       = local.tags
}
