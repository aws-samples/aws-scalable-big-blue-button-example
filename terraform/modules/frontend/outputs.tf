# What the CDK Frontend stack hands to later stacks and the module tests read: the HTTPS listeners for the slots' host
# rules, and the services.

output "listeners" {
  description = "The HTTPS listeners the BigBlueButton slots' host rules go on (BbbHostEntry): public and internal, both with the wildcard *.bbb.<domain> (SNI)."
  value       = { public = aws_lb_listener.https.arn, internal = aws_lb_listener.internal_https.arn }
}

output "services" {
  description = "The Fargate services by name (scalelite-api, scalelite-nginx, scalelite-poller, scalelite-recording-importer, greenlight)."
  value = merge(
    { for k, s in aws_ecs_service.scalelite : k => s.name },
    { "scalelite-nginx" = one(aws_ecs_service.nginx[*].name), greenlight = one(aws_ecs_service.greenlight[*].name) },
  )
}

# What the Scaler layer's alarms and dashboard name (as the CDK Scaler stack imports them).
output "load_balancers" {
  description = "The full names of both ALBs (arn_suffix, app/<name>/<id>): the dimension LoadBalancer."
  value       = { public = aws_lb.public.arn_suffix, internal = aws_lb.internal.arn_suffix }
}

output "target_groups" {
  description = "The full names of the services' target groups (arn_suffix) by name: scalelite-nginx, scalelite-nginx-internal, greenlight, greenlight-internal."
  value       = { for k, g in aws_lb_target_group.this : k => g.arn_suffix }
}

output "desired_counts" {
  description = "The desired task count of each Fargate service, by the names of output services."
  value = merge(
    { for k, s in aws_ecs_service.scalelite : k => s.desired_count },
    { "scalelite-nginx" = one(aws_ecs_service.nginx[*].desired_count), greenlight = one(aws_ecs_service.greenlight[*].desired_count) },
  )
}
