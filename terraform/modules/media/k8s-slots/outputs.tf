output "manifests" {
  description = "Every object of the generation's slots, in the order of slotManifests() in cdk/lib/k8s-slots.ts (the applier sorts them by phase)."
  value       = local.manifests

  precondition {
    condition     = length(local.unfilled) == 0
    error_message = "assets/bbb-host: a host file names a value nobody fills: ${jsonencode(local.unfilled)}"
  }
  precondition {
    condition     = !local.off_host || var.access_points.handoff != null
    error_message = "recording.offHost needs the hand-off access point (access_points.handoff)."
  }
}
