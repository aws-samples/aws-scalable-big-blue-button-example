# What the module tests read of the Media layer: the TURN name and the slots.

output "turn_name" {
  description = "The TURN name browsers use, <turn.label>.<domain> (TurnService.name), or empty without TURN hosts."
  value       = local.turn == 1 ? local.turn_name : ""
}

output "slots" {
  description = "Every slot gN-k of every generation, in the order of the generation numbers (the guard's list)."
  value       = local.slot_names
}

output "turn" {
  description = "Landing OBS1: the TURN NLB's full name and its target groups' (arn_suffix; tcp, udp) for the Scaler layer's alarms and dashboard, and (RC2B) the TURN Auto Scaling group's name for the CPU alarm, or null without TURN hosts."
  value       = local.turn == 1 ? { load_balancer = aws_lb.turn[0].arn_suffix, target_groups = { for k, g in aws_lb_target_group.turn : k => g.arn_suffix }, group = one(aws_autoscaling_group.turn[*].name) } : null
}
