# terraform test, offline (owner-order: 2026-11-12 (Terraform network and data; CDK leads,
# Terraform follows)): modules/network with the mock AWS provider, applied against the mock (no AWS call), so that
# every reference resolves to one resource. The assertions are those of cdk/test/network-data.test.ts for the Network
# stack; tools/parity-check.mjs compares the whole layer with the CDK template.

mock_provider "aws" {
  source = "./tests/mocks"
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
    source = "./modules/network"
  }

  variables {
    config             = run.example_config.config
    recording_services = run.example_config.recording_services
  }

  assert {
    condition     = aws_vpc.this.cidr_block == "10.20.0.0/16" && aws_vpc.this.enable_dns_support && aws_vpc.this.enable_dns_hostnames
    error_message = "VPC 10.20.0.0/16 with DNS support and host names (the private zones of the Frontend layer need both)."
  }

  assert {
    condition = (
      [for s in aws_subnet.public : "${s.availability_zone} ${s.cidr_block}"] == ["eu-central-1a 10.20.0.0/24", "eu-central-1b 10.20.1.0/24"] &&
      [for s in aws_subnet.isolated : "${s.availability_zone} ${s.cidr_block}"] == ["eu-central-1a 10.20.2.0/24", "eu-central-1b 10.20.3.0/24"]
    )
    error_message = "Two public and two isolated /24 subnets in eu-central-1a and eu-central-1b, laid out as the CDK Vpc does."
  }

  assert {
    condition     = alltrue([for s in concat(aws_subnet.public, aws_subnet.isolated) : s.map_public_ip_on_launch == false])
    error_message = "No subnet gives a public IPv4 by default."
  }

  assert {
    condition     = length(aws_vpc_block_public_access_exclusion.public) == 0
    error_message = "Without vpcBlockPublicAccessExclusion there is no Block Public Access exclusion."
  }

  assert {
    condition = (
      [for a in aws_route_table_association.isolated : a.route_table_id] == aws_route_table.isolated[*].id &&
      [for a in aws_route_table_association.isolated : a.subnet_id] == aws_subnet.isolated[*].id &&
      length([for r in aws_route.public_default : r if contains(aws_route_table.isolated[*].id, r.route_table_id)]) == 0
    )
    error_message = "The isolated subnets have their own route tables, and no route out of the VPC."
  }

  assert {
    condition = (
      [for a in aws_route_table_association.public : a.subnet_id] == aws_subnet.public[*].id &&
      [for r in aws_route.public_default : "${r.destination_cidr_block} ${r.gateway_id}"] == ["0.0.0.0/0 ${aws_internet_gateway.this.id}", "0.0.0.0/0 ${aws_internet_gateway.this.id}"] &&
      [for r in aws_route.public_default : r.route_table_id] == aws_route_table.public[*].id
    )
    error_message = "Each public subnet routes 0.0.0.0/0 to the internet gateway, nothing else (no NAT gateway)."
  }

  assert {
    condition = (
      aws_vpc_endpoint.s3.vpc_endpoint_type == "Gateway" && aws_vpc_endpoint.s3.service_name == "com.amazonaws.eu-central-1.s3" &&
      sort(aws_vpc_endpoint.s3.route_table_ids) == sort(concat(aws_route_table.public[*].id, aws_route_table.isolated[*].id))
    )
    error_message = "One S3 gateway endpoint in every route table."
  }

  assert {
    condition = { for k, g in aws_security_group.this : k => g.description } == {
      alb              = "Application Load Balancer"
      internalAlb      = "Internal Application Load Balancer, reachable only from tasks and the probe"
      probe            = "Scaler probe function: HTTPS to the internal ALB only"
      tasks            = "Greenlight and Scalelite tasks"
      bbbHost          = "BigBlueButton hosts"
      database         = "Aurora PostgreSQL"
      cache            = "Valkey"
      fileSystem       = "EFS mount targets"
      recordingFiles   = "Recording files function: NFS to EFS only"
      turnLoadBalancer = "TURN Network Load Balancer"
      turnHost         = "TURN hosts"
    }
    error_message = "The eleven security groups of the CDK Network stack, with its descriptions."
  }

  assert {
    condition = sort([for r in aws_vpc_security_group_ingress_rule.cidr : "${ { for k, g in aws_security_group.this : g.id => k }[r.security_group_id]} ${r.ip_protocol} ${r.from_port}-${r.to_port} ${r.cidr_ipv4}"]) == sort([
      "alb tcp 443-443 0.0.0.0/0", "alb tcp 80-80 0.0.0.0/0", "bbbHost udp 16384-32768 0.0.0.0/0",
      "turnLoadBalancer tcp 443-443 0.0.0.0/0", "turnLoadBalancer udp 3478-3478 0.0.0.0/0", "turnHost udp 49152-65535 0.0.0.0/0",
    ]) && alltrue([for r in aws_vpc_security_group_ingress_rule.cidr : r.cidr_ipv6 == null])
    error_message = "Only ALB 80 and 443, media UDP, TURN 443 and 3478 at its NLB and the relay ports are open from outside, each from allowedIngressCidrs."
  }

  assert {
    condition = sort([for r in aws_vpc_security_group_ingress_rule.link : "${ { for k, g in aws_security_group.this : g.id => k }[r.security_group_id]} ${r.ip_protocol} ${r.from_port}-${r.to_port} from ${ { for k, g in aws_security_group.this : g.id => k }[r.referenced_security_group_id]}"]) == sort([
      "tasks tcp 3000-3000 from alb", "tasks tcp 80-80 from alb", "bbbHost tcp 8443-8443 from alb",
      "internalAlb tcp 443-443 from tasks", "internalAlb tcp 443-443 from probe", "tasks tcp 80-80 from internalAlb",
      "internalAlb tcp 443-443 from bbbHost", "tasks tcp 3000-3000 from internalAlb",
      "bbbHost tcp 8443-8443 from internalAlb", "bbbHost tcp 8443-8443 from probe", "tasks tcp 3000-3000 from tasks",
      "database tcp 5432-5432 from tasks", "cache tcp 6379-6379 from tasks", "fileSystem tcp 2049-2049 from tasks",
      "fileSystem tcp 2049-2049 from bbbHost", "fileSystem tcp 2049-2049 from recordingFiles",
      "turnHost tcp 3478-3478 from turnLoadBalancer", "turnHost udp 3478-3478 from turnLoadBalancer",
    ])
    error_message = "Inside the VPC each group is reached only by the groups of the CDK stack: the hosts on 8443 from both ALBs and the probe, the data stores only from the tasks (EFS also from the hosts and the recording files function)."
  }

  assert {
    condition = sort(concat(
      [for r in aws_vpc_security_group_egress_rule.link : "${ { for k, g in aws_security_group.this : g.id => k }[r.security_group_id]} ${r.ip_protocol} ${r.from_port}-${r.to_port} to ${ { for k, g in aws_security_group.this : g.id => k }[r.referenced_security_group_id]}"],
      [for r in aws_vpc_security_group_egress_rule.world : "${ { for k, g in aws_security_group.this : g.id => k }[r.security_group_id]} ${r.ip_protocol} ${r.from_port}-${r.to_port} to ${r.cidr_ipv4}"],
      )) == sort([
      "alb tcp 3000-3000 to tasks", "alb tcp 80-80 to tasks", "alb tcp 8443-8443 to bbbHost",
      "tasks tcp 443-443 to internalAlb", "probe tcp 443-443 to internalAlb", "internalAlb tcp 80-80 to tasks",
      "bbbHost tcp 443-443 to internalAlb", "internalAlb tcp 3000-3000 to tasks",
      "internalAlb tcp 8443-8443 to bbbHost", "probe tcp 8443-8443 to bbbHost", "tasks tcp 3000-3000 to tasks",
      "tasks tcp 5432-5432 to database", "tasks tcp 6379-6379 to cache", "tasks tcp 2049-2049 to fileSystem",
      "bbbHost tcp 2049-2049 to fileSystem", "recordingFiles tcp 2049-2049 to fileSystem",
      "turnLoadBalancer tcp 3478-3478 to turnHost", "turnLoadBalancer udp 3478-3478 to turnHost",
      "tasks tcp 443-443 to 0.0.0.0/0", "tasks tcp 587-587 to 0.0.0.0/0", "bbbHost tcp 443-443 to 0.0.0.0/0", "bbbHost udp 0-65535 to 0.0.0.0/0",
      "turnHost tcp 443-443 to 0.0.0.0/0",
    ])
    error_message = "The way out of each group as in the CDK stack: tasks and hosts HTTPS (and SMTP with STARTTLS, media UDP) to the internet, the data groups (database, cache, fileSystem) none, the recording files function only NFS to EFS."
  }

  # Landing S1-05b (owner-order: 2026-11-24, S1 landing plan): the prefix list of own hosts, empty, MaxEntries from the
  # configuration; the TURN hosts' only UDP way out is relayed media to it; with 0.0.0.0/0 no inbound rule names it.
  assert {
    condition = (
      aws_ec2_managed_prefix_list.own_hosts.name == "bbb-example-own-hosts" && aws_ec2_managed_prefix_list.own_hosts.address_family == "IPv4" &&
      aws_ec2_managed_prefix_list.own_hosts.max_entries == 32 && length(aws_ec2_managed_prefix_list.own_hosts.entry) == 0 &&
      [for r in aws_vpc_security_group_egress_rule.own_hosts : "${ { for k, g in aws_security_group.this : g.id => k }[r.security_group_id]} ${r.ip_protocol} ${r.from_port}-${r.to_port} to ${r.prefix_list_id}"] == ["turnHost udp 16384-32768 to ${aws_ec2_managed_prefix_list.own_hosts.id}"] &&
      length(aws_vpc_security_group_ingress_rule.own_hosts) == 0 &&
      length([for r in aws_vpc_security_group_egress_rule.world : r if r.security_group_id == aws_security_group.this["turnHost"].id && r.ip_protocol == "udp"]) == 0 &&
      output.own_hosts_prefix_list == { id = aws_ec2_managed_prefix_list.own_hosts.id, arn = aws_ec2_managed_prefix_list.own_hosts.arn }
    )
    error_message = "Prefix list bbb-example-own-hosts (IPv4, 32, no entry); TURN host UDP only to it on 16384-32768, no UDP to 0.0.0.0/0; no inbound rule names it with 0.0.0.0/0."
  }

  assert {
    condition = length([for r in concat(values(aws_vpc_security_group_ingress_rule.cidr), values(aws_vpc_security_group_egress_rule.world)) : r if contains([
      aws_security_group.this["database"].id, aws_security_group.this["cache"].id, aws_security_group.this["fileSystem"].id, aws_security_group.this["recordingFiles"].id,
    ], r.security_group_id)]) == 0
    error_message = "No data group and not the recording files group has a rule with an address: nothing outside the VPC reaches them, and they reach nothing outside."
  }

  assert {
    condition     = output.ports == { http = 80, https = 443, scaleliteNginx = 80, app = 3000, bbbHost = 8443, mediaFrom = 16384, mediaTo = 32768, turn = 3478, postgres = 5432, valkey = 6379, nfs = 2049, smtp = 587, collabora = 9980 }
    error_message = "The ports are PORTS of cdk/lib/network-stack.ts."
  }
}

# allowedIngressCidrs narrowed to two ranges, no TURN host, a /22 VPC.
run "edges_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "edges"
    config_dir = "../config/valid"
  }
}

run "narrowed" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.edges_config.config
    recording_services = run.edges_config.recording_services
  }

  assert {
    condition = sort([for r in aws_vpc_security_group_ingress_rule.cidr : "${ { for k, g in aws_security_group.this : g.id => k }[r.security_group_id]} ${r.ip_protocol} ${r.from_port}-${r.to_port} ${r.cidr_ipv4}"]) == sort(flatten([for c in ["203.0.113.7/32", "198.51.100.0/24"] : [
      "alb tcp 443-443 ${c}", "alb tcp 80-80 ${c}", "bbbHost udp 16384-32768 ${c}",
    ]]))
    error_message = "With a narrowed allowedIngressCidrs every rule from outside names one of its entries, and none is open to the world."
  }

  assert {
    condition     = !contains(keys(aws_security_group.this), "turnLoadBalancer") && !contains(keys(aws_security_group.this), "turnHost") && length(aws_vpc_security_group_egress_rule.own_hosts) + length(aws_vpc_security_group_ingress_rule.own_hosts) == 0 && aws_ec2_managed_prefix_list.own_hosts.name == "bbb-edges-own-hosts"
    error_message = "turn.hosts 0: no TURN security group and no TURN rule; the prefix list exists (the scaler keeps it) and no rule names it."
  }

  assert {
    condition     = try(run.edges_config.config.turn.ownHostsMaxEntries, null) == null && aws_ec2_managed_prefix_list.own_hosts.max_entries == 32
    error_message = "turn.ownHostsMaxEntries absent (edges.json has no such field): the list has 32 entries, OWN_HOSTS_MAX_ENTRIES of cdk/lib/config.ts."
  }

  assert {
    condition     = concat(aws_subnet.public[*].cidr_block, aws_subnet.isolated[*].cidr_block) == ["10.8.0.0/24", "10.8.1.0/24", "10.8.2.0/24", "10.8.3.0/24"]
    error_message = "A /22 VPC holds the four /24 subnets."
  }
}

# Landing S1-05b: allowedIngressCidrs narrowed to 30 networks with 8 TURN hosts: the relay passes through the prefix list
# of own hosts in both directions, one rule per group, and every other rule from outside names one of the networks.
run "bounds_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "bounds"
    config_dir = "../config/valid"
  }
}

run "narrowed_turn" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.bounds_config.config
    recording_services = run.bounds_config.recording_services
  }

  assert {
    condition = (
      sort([for r in aws_vpc_security_group_ingress_rule.own_hosts : "${ { for k, g in aws_security_group.this : g.id => k }[r.security_group_id]} ${r.ip_protocol} ${r.from_port}-${r.to_port} from ${r.prefix_list_id}"]) == sort([
        "bbbHost udp 16384-32768 from ${aws_ec2_managed_prefix_list.own_hosts.id}", "turnHost udp ${run.bounds_config.config.turn.relayPorts.from}-${run.bounds_config.config.turn.relayPorts.to} from ${aws_ec2_managed_prefix_list.own_hosts.id}",
      ]) &&
      length(aws_vpc_security_group_egress_rule.own_hosts) == 1 &&
      length(aws_vpc_security_group_ingress_rule.cidr) == 30 * 6 && alltrue([for r in aws_vpc_security_group_ingress_rule.cidr : contains(run.bounds_config.config.allowedIngressCidrs, r.cidr_ipv4)]) &&
      aws_ec2_managed_prefix_list.own_hosts.max_entries == try(run.bounds_config.config.turn.ownHostsMaxEntries, 32)
    )
    error_message = "Narrowed with TURN: relay from the prefix list to the hosts' media ports and to the TURN relay ports, one rule each; six rules per network, no wider rule."
  }
}

# bbb.recording false, bbb.recordingsDeleted absent: the recording files group stays until the operator
# confirms that nothing is stored.
run "retained_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "retained"
    config_dir = "../config/valid"
  }
}

run "recording_off_not_deleted" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.retained_config.config
    recording_services = run.retained_config.recording_services
  }

  assert {
    condition     = contains(keys(aws_security_group.this), "recordingFiles") && length([for r in aws_vpc_security_group_ingress_rule.link : r if strcontains(r.description, "Recording files")]) == 1
    error_message = "bbb.recording false without bbb.recordingsDeleted keeps the recording files group and its one rule (landing B11e)."
  }
}

# owner-order: 2026-11-15: bbb.recording false and bbb.recordingsDeleted true: no recording files group
# and no rule of it.
run "recordings_deleted_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "recordings-deleted"
    config_dir = "../config/valid"
  }
}

run "no_recording" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.recordings_deleted_config.config
    recording_services = run.recordings_deleted_config.recording_services
  }

  assert {
    condition     = !contains(keys(aws_security_group.this), "recordingFiles") && length([for r in aws_vpc_security_group_ingress_rule.link : r if strcontains(r.description, "Recording files")]) == 0
    error_message = "With bbb.recording false and bbb.recordingsDeleted true there is no recording files group and no rule of it."
  }
}

# vpcBlockPublicAccessExclusion true: one exclusion in mode allow-bidirectional per public subnet, none for the isolated
# subnets or the VPC, as cdk/test/network-data.test.ts asserts for the Network stack.
run "bpa_exclusion_config" {
  command = plan

  module {
    source = "./modules/config"
  }

  variables {
    name       = "bpa-exclusion"
    config_dir = "../config/valid"
  }
}

run "bpa_exclusion" {
  module {
    source = "./modules/network"
  }

  variables {
    config             = run.bpa_exclusion_config.config
    recording_services = run.bpa_exclusion_config.recording_services
  }

  assert {
    condition = (
      length(aws_vpc_block_public_access_exclusion.public) == 2 &&
      [for e in aws_vpc_block_public_access_exclusion.public : e.subnet_id] == aws_subnet.public[*].id &&
      alltrue([for e in aws_vpc_block_public_access_exclusion.public : e.internet_gateway_exclusion_mode == "allow-bidirectional" && e.vpc_id == null])
    )
    error_message = "With vpcBlockPublicAccessExclusion: one allow-bidirectional exclusion for each public subnet, none for the isolated subnets or the VPC."
  }
}
