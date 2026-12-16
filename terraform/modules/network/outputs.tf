# What the CDK Network stack hands to later stacks (NetworkStack.vpc and .securityGroups, PORTS).

output "vpc_id" {
  description = "The VPC."
  value       = aws_vpc.this.id
}

output "availability_zones" {
  description = "The two zones of the VPC, in subnet order."
  value       = local.availability_zones
}

output "public_subnet_ids" {
  description = "The public subnets, one per zone in zone order."
  value       = aws_subnet.public[*].id
  # What runs in the public subnets waits for their Block Public Access exclusions (vpcBlockPublicAccessExclusion), as
  # the CDK stacks wait for the Network stack.
  depends_on = [aws_vpc_block_public_access_exclusion.public]
}

output "isolated_subnet_ids" {
  description = "The isolated subnets (no route out of the VPC), one per zone in zone order: Aurora, Valkey, EFS."
  value       = aws_subnet.isolated[*].id
}

output "security_group_ids" {
  description = "The security groups by their CDK names (alb, internalAlb, probe, tasks, bbbHost, database, cache, fileSystem; recordingFiles while recording_services; recordingWorker and handoffFiles with recording.offHost; collaboraLoadBalancer and collabora with collabora.enabled; turnLoadBalancer and turnHost with turn.hosts above 0; eksControlPlane and eksApplier with platform eks; secretsManagerEndpoint with platform eks and turn.hosts above 0)."
  value       = { for name, group in aws_security_group.this : name => group.id }
}

output "ports" {
  description = "The ports the security groups open (PORTS of cdk/lib/network-stack.ts)."
  value       = local.ports
}

output "own_hosts_prefix_list" {
  description = "The prefix list bbb-<stage>-own-hosts (landing S1-05b): id and ARN, for the scaler, which alone writes its entries."
  value       = { id = aws_ec2_managed_prefix_list.own_hosts.id, arn = aws_ec2_managed_prefix_list.own_hosts.arn }
}
