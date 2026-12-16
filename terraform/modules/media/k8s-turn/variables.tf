variable "config" {
  description = "The stage's configuration (output config of modules/config) with platform eks: turn and eks are read."
  type        = any
}

variable "refs" {
  description = "The layer's own values, as TurnK8sRefs of cdk/lib/turn-service.ts: the node role's name, the public subnets, the TURN host group, the stage key, the region, the TURN secret's ARN (never its value), the coturn image by digest and both target groups."
  type = object({
    node_role         = string
    public_subnet_ids = list(string)
    host_group        = string
    stage_key_arn     = string
    region            = string
    secret_arn        = string
    image             = string
    target_groups     = object({ tcp = string, udp = string })
  })
}

variable "entry_point" {
  description = "coturn's entry point, the ECS task's (COTURN_ENTRY_POINT of turn-service.ts; turn.tf passes the list its task definition takes)."
  type        = list(string)
}

variable "arguments" {
  description = "coturn's arguments, the ECS task's (coturnArguments() of turn-service.ts; turn.tf passes local.coturn_arguments)."
  type        = list(string)
}
