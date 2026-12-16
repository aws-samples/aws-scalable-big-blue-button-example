output "manifests" {
  description = "The TURN objects of platform eks in the order of turnManifests() in cdk/lib/turn-service.ts (the applier sorts them by phase)."
  value       = local.manifests

  precondition {
    condition     = length(local.stray) == 0
    error_message = "assets/k8s: a placeholder must be a whole JSON string \"$${name}\" (cdk/lib/k8s-manifests.ts fill()): ${jsonencode(local.stray)}"
  }
  precondition {
    condition     = length(local.unfilled) == 0
    error_message = "assets/k8s: no value for ${jsonencode(local.unfilled)}"
  }
}
