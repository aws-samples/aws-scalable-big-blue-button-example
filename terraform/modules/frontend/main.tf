# The Frontend layer, the counterpart of the CDK stack Bbb-<stage>-Frontend (cdk/lib/frontend-stack.ts):
# the public ALB (TLS 1.2+, HTTP only as a redirect) and the internal ALB with the same
# certificates, their names in the public zone and in three private zones (scalelite.<domain>, bbb.<domain>,
# conference.<domain>), the SES
# identity, optionally WAF and access logs (main.tf); the Fargate services Scalelite api, nginx, poller and recording
# importer and Greenlight with their roles (services.tf); the deploy helpers db-users, smtp-password and
# greenlight-setup (helpers.tf). Every security group rule stays in modules/network; nothing here adds one.
# No data source: every ARN is built from the configuration or comes from another layer's outputs.

locals {
  stage   = var.config.stage
  account = var.config.account
  region  = var.config.region
  ports   = var.network.ports
  project = "scalable-bigbluebutton"
  # Platform eks (landing E05): no ECS task, service or setup task; the workloads run on EKS Auto Mode (eks.tf).
  ecs       = try(var.config.platform, "ecs") != "eks"
  ecs_tasks = { for k, t in local.tasks : k => t if local.ecs }

  # HOST_NAMES and bbbHostsDomain() of frontend-stack.ts.
  greenlight_name = "conference.${var.config.domain}"
  scalelite_name  = "scalelite.${var.config.domain}"
  bbb_domain      = "bbb.${var.config.domain}"

  # TLS 1.3 and 1.2 only: elbv2.SslPolicy.RECOMMENDED_TLS.
  tls_policy = "ELBSecurityPolicy-TLS13-1-2-2021-06"

  # Scalelite paths an ALB never forwards: on the public one the management API and the dial-in endpoint
  # (BLOCKED_SCALELITE_PATHS), on the internal one only the dial-in endpoint (INTERNAL_BLOCKED_SCALELITE_PATHS): the
  # scaler's probe reaches the management API there. The leading wildcard also catches //scalelite/... and //fsapi:
  # nginx passes the URI on unchanged, and Rails squeezes repeated slashes before it routes.
  fsapi_paths = ["*/fsapi*"]
  blocked_paths = {
    public   = concat(["*/scalelite/*"], local.fsapi_paths)
    internal = local.fsapi_paths
  }

  # INTERNAL_ALB_NO_ACCESS_LOGS, the reason in the checkov skip of the internal ALB.
  # The private zones: exactly these names, never the parent domain.
  private_zones = {
    scalelite = { zone = local.scalelite_name, record = local.scalelite_name }
    bbb       = { zone = local.bbb_domain, record = "*.${local.bbb_domain}" }
    # The callbacks to Greenlight stay inside the VPC (landing RC2A, finding D2); the browsers keep the public ALB.
    greenlight = { zone = local.greenlight_name, record = local.greenlight_name }
  }
  # INTERNAL_GREENLIGHT_PATHS of frontend-stack.ts: the only Greenlight paths the internal ALB forwards, those a caller
  # inside the VPC reaches (bbb-web's meeting-end callback, the Scalelite importer's recording-ready callback, the
  # room's presentation as a signed ActiveStorage link).
  internal_greenlight_paths = ["/meeting_ended", "/recording_ready", "/rails/active_storage/*"]
}

# The certificate of the Greenlight and Scalelite names, DNS-validated in the zone of the config. CloudFormation writes
# the validation records itself (DomainValidationOptions with the zone); Terraform writes them and waits.
resource "aws_acm_certificate" "this" {
  domain_name               = local.greenlight_name
  subject_alternative_names = [local.scalelite_name]
  validation_method         = "DNS"
  # The tag CDK puts on every certificate (its construct path), so that both name it the same in the console.
  tags = { Name = "Bbb-${local.stage}-Frontend/Certificate" }

  lifecycle {
    create_before_destroy = true
  }
}

# The validation records (these and bbb_hosts_validation) as CloudFormation leaves them: TTL 300, and kept in
# the zone when the stage goes (destroy = false: Terraform forgets them). ACM asks for the same name and value for the
# same domain name in the same account, so a record of an earlier run, of a CDK deployment or of another certificate of
# these names is the same record: allow_overwrite takes it over without a change, and a teardown never deletes one that
# another certificate still renews with. The cost: a record whose name changes (new domain) stays behind in the zone;
# it is free and points only at ACM's validation domain.
resource "aws_route53_record" "certificate_validation" {
  for_each        = toset([local.greenlight_name, local.scalelite_name])
  zone_id         = var.config.hostedZoneId
  name            = one([for o in aws_acm_certificate.this.domain_validation_options : o.resource_record_name if o.domain_name == each.key])
  type            = one([for o in aws_acm_certificate.this.domain_validation_options : o.resource_record_type if o.domain_name == each.key])
  records         = [one([for o in aws_acm_certificate.this.domain_validation_options : o.resource_record_value if o.domain_name == each.key])]
  ttl             = 300
  allow_overwrite = true

  lifecycle {
    destroy = false
  }
}

resource "aws_acm_certificate_validation" "this" {
  certificate_arn         = aws_acm_certificate.this.arn
  validation_record_fqdns = [for r in aws_route53_record.certificate_validation : r.fqdn]
}

# TLS for the BigBlueButton slot hosts: one wildcard *.bbb.<domain> as a
# second certificate of each HTTPS listener (SNI); no name or certificate per host.
resource "aws_acm_certificate" "bbb_hosts" {
  domain_name       = "*.${local.bbb_domain}"
  validation_method = "DNS"
  tags              = { Name = "Bbb-${local.stage}-Frontend/BbbHostsCertificate" }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "bbb_hosts_validation" {
  zone_id         = var.config.hostedZoneId
  name            = one(aws_acm_certificate.bbb_hosts.domain_validation_options).resource_record_name
  type            = one(aws_acm_certificate.bbb_hosts.domain_validation_options).resource_record_type
  records         = [one(aws_acm_certificate.bbb_hosts.domain_validation_options).resource_record_value]
  ttl             = 300
  allow_overwrite = true

  lifecycle {
    destroy = false
  }
}

resource "aws_acm_certificate_validation" "bbb_hosts" {
  certificate_arn         = aws_acm_certificate.bbb_hosts.arn
  validation_record_fqdns = [aws_route53_record.bbb_hosts_validation.fqdn]
}

# The mail identity of the domain (ses.Identity.publicHostedZone): Easy DKIM, its three CNAME records in the zone.
# The key length is written out (SES's default for a new identity), so that the block and its tokens exist in the plan.
resource "aws_sesv2_email_identity" "this" {
  email_identity = var.config.domain

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

resource "aws_route53_record" "dkim" {
  count   = 3
  zone_id = var.config.hostedZoneId
  name    = "${aws_sesv2_email_identity.this.dkim_signing_attributes[0].tokens[count.index]}._domainkey.${var.config.domain}"
  type    = "CNAME"
  ttl     = 1800
  records = ["${aws_sesv2_email_identity.this.dkim_signing_attributes[0].tokens[count.index]}.dkim.amazonses.com"]
}

# Both ALBs: TLS on 443, invalid header fields dropped, deletion protection when the stage keeps its data.
resource "aws_lb" "public" {
  #checkov:skip=CKV2_AWS_20:The HTTP listener only redirects to HTTPS (aws_lb_listener.http).
  #checkov:skip=CKV2_AWS_76:WAF follows the config switch waf; when on, AWSManagedRulesKnownBadInputsRuleSet covers Log4j (CVE-2021-44228).
  load_balancer_type         = "application"
  internal                   = false
  ip_address_type            = "ipv4"
  security_groups            = [var.network.security_group_ids["alb"]]
  subnets                    = var.network.public_subnet_ids
  drop_invalid_header_fields = true
  enable_http2               = true
  idle_timeout               = 60
  enable_deletion_protection = var.config.retainData

  dynamic "access_logs" {
    for_each = var.config.albAccessLogs ? [1] : []
    content {
      enabled = true
      bucket  = aws_s3_bucket.access_logs[0].id
      prefix  = "alb"
    }
  }

  # The log delivery may write before the ALB turns its logs on (CDK: DependsOn the bucket policy).
  depends_on = [aws_s3_bucket_policy.access_logs]
}

# Internal scheme in the isolated subnets: only private addresses, and only the tasks and the probe group reach it.
resource "aws_lb" "internal" {
  #checkov:skip=CKV_AWS_91:The internal ALB carries the Scalelite management API, whose POST calls sign only the call name and query, not the body: the signed URL is constant per secret, and an access log would keep it for replay. Only the public ALB logs (albAccessLogs).
  load_balancer_type         = "application"
  internal                   = true
  ip_address_type            = "ipv4"
  security_groups            = [var.network.security_group_ids["internalAlb"]]
  subnets                    = var.network.isolated_subnet_ids
  drop_invalid_header_fields = true
  enable_http2               = true
  idle_timeout               = 60
  enable_deletion_protection = var.config.retainData
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.public.arn
  port              = local.ports.https
  protocol          = "HTTPS"
  certificate_arn   = aws_acm_certificate_validation.this.certificate_arn
  ssl_policy        = local.tls_policy
  # Browsers that saw a response once never ask over plain HTTP again (also for Scalelite's recording links).
  routing_http_response_strict_transport_security_header_value = "max-age=31536000; includeSubDomains"

  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "Not found"
      status_code  = "404"
    }
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.public.arn
  port              = local.ports.http
  protocol          = "HTTP"

  default_action {
    type = "redirect"
    redirect {
      protocol    = "HTTPS"
      port        = tostring(local.ports.https)
      status_code = "HTTP_301"
    }
  }
}

# Only 443 on the internal ALB: no client of it is a browser that might start with plain HTTP.
resource "aws_lb_listener" "internal_https" {
  load_balancer_arn = aws_lb.internal.arn
  port              = local.ports.https
  protocol          = "HTTPS"
  certificate_arn   = aws_acm_certificate_validation.this.certificate_arn
  ssl_policy        = local.tls_policy

  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "Not found"
      status_code  = "404"
    }
  }
}

resource "aws_lb_listener_certificate" "bbb_hosts" {
  for_each        = { public = aws_lb_listener.https.arn, internal = aws_lb_listener.internal_https.arn }
  listener_arn    = each.value
  certificate_arn = aws_acm_certificate_validation.bbb_hosts.certificate_arn
}

# The host rules (frontend-stack.ts): the blocked Scalelite paths first, then Scalelite, then Greenlight (public only).
# None for the slot host names: the HTML5 client reads GET /bigbluebutton/api for its GraphQL addresses, so every path
# goes to the slot rules of modules/media (landing FIX8). Greenlight is behind the internal ALB for its callbacks only.
locals {
  rules = {
    "public/scalelite-blocked"   = { listener = "public", priority = 10, host = local.scalelite_name, paths = local.blocked_paths.public, target = null }
    "public/scalelite"           = { listener = "public", priority = 20, host = local.scalelite_name, paths = [], target = "scalelite-nginx" }
    "public/greenlight"          = { listener = "public", priority = 30, host = local.greenlight_name, paths = [], target = "greenlight" }
    "internal/scalelite-blocked" = { listener = "internal", priority = 10, host = local.scalelite_name, paths = local.blocked_paths.internal, target = null }
    "internal/scalelite"         = { listener = "internal", priority = 20, host = local.scalelite_name, paths = [], target = "scalelite-nginx-internal" }
    "internal/greenlight"        = { listener = "internal", priority = 30, host = local.greenlight_name, paths = local.internal_greenlight_paths, target = "greenlight-internal" }
  }
  listener_arns = { public = aws_lb_listener.https.arn, internal = aws_lb_listener.internal_https.arn }
}

resource "aws_lb_listener_rule" "this" {
  for_each     = local.rules
  listener_arn = local.listener_arns[each.value.listener]
  priority     = each.value.priority

  condition {
    host_header {
      values = [each.value.host]
    }
  }

  dynamic "condition" {
    for_each = length(each.value.paths) > 0 ? [each.value.paths] : []
    content {
      path_pattern {
        values = condition.value
      }
    }
  }

  dynamic "action" {
    for_each = each.value.target == null ? [1] : []
    content {
      type = "fixed-response"
      fixed_response {
        content_type = "text/plain"
        message_body = "Not found"
        status_code  = "404"
      }
    }
  }

  dynamic "action" {
    for_each = each.value.target == null ? [] : [each.value.target]
    content {
      type             = "forward"
      target_group_arn = aws_lb_target_group.this[action.value].arn
    }
  }
}

# The public names: Greenlight, Scalelite and the slot hosts' wildcard, each an alias to the public ALB.
resource "aws_route53_record" "public" {
  for_each = { greenlight = local.greenlight_name, scalelite = local.scalelite_name, bbb = "*.${local.bbb_domain}" }
  zone_id  = var.config.hostedZoneId
  name     = each.value
  type     = "A"

  alias {
    name                   = "dualstack.${aws_lb.public.dns_name}"
    zone_id                = aws_lb.public.zone_id
    evaluate_target_health = false
  }
}

# Split horizon: inside the VPC these zones answer for their name and below, with the internal ALB.
resource "aws_route53_zone" "private" {
  for_each = local.private_zones
  name     = each.value.zone
  comment  = "${local.project}: ${each.value.zone} inside the VPC, to the internal ALB"

  vpc {
    vpc_id     = var.network.vpc_id
    vpc_region = local.region
  }
}

resource "aws_route53_record" "private_scalelite" {
  zone_id = aws_route53_zone.private["scalelite"].zone_id
  name    = local.private_zones.scalelite.record
  type    = "A"

  alias {
    name                   = "dualstack.${aws_lb.internal.dns_name}"
    zone_id                = aws_lb.internal.zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "private_greenlight" {
  zone_id = aws_route53_zone.private["greenlight"].zone_id
  name    = local.private_zones.greenlight.record
  type    = "A"

  alias {
    name                   = "dualstack.${aws_lb.internal.dns_name}"
    zone_id                = aws_lb.internal.zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "private_bbb" {
  zone_id = aws_route53_zone.private["bbb"].zone_id
  name    = local.private_zones.bbb.record
  type    = "A"

  alias {
    name                   = "dualstack.${aws_lb.internal.dns_name}"
    zone_id                = aws_lb.internal.zone_id
    evaluate_target_health = false
  }
}

# AWS WAF in front of the public ALB (config waf): a rate rule per client IP and two AWS managed rule groups, no
# sampled requests kept.
locals {
  waf_rate_limit = 2000
  waf_managed    = ["AWSManagedRulesKnownBadInputsRuleSet", "AWSManagedRulesAmazonIpReputationList"]
}

resource "aws_wafv2_web_acl" "this" {
  #checkov:skip=CKV2_AWS_31:WAF logging would keep the IP address and request of every participant; the deployment keeps no unnecessary personal data. The metrics stay on.
  count       = var.config.waf ? 1 : 0
  name        = "bbb-${local.stage}"
  scope       = "REGIONAL"
  description = "${local.project} ${local.stage}: rate limit and AWS managed rules in front of the ALB"

  default_action {
    allow {}
  }

  rule {
    name     = "rate-per-ip"
    priority = 0
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit                 = local.waf_rate_limit
        aggregate_key_type    = "IP"
        evaluation_window_sec = 300
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "rate-per-ip"
      sampled_requests_enabled   = false
    }
  }

  dynamic "rule" {
    for_each = local.waf_managed
    content {
      name     = rule.value
      priority = rule.key + 1
      override_action {
        none {}
      }
      statement {
        managed_rule_group_statement {
          vendor_name = "AWS"
          name        = rule.value
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = rule.value
        sampled_requests_enabled   = false
      }
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "bbb-${local.stage}"
    sampled_requests_enabled   = false
  }
}

resource "aws_wafv2_web_acl_association" "this" {
  count        = var.config.waf ? 1 : 0
  resource_arn = aws_lb.public.arn
  web_acl_arn  = aws_wafv2_web_acl.this[0].arn
}

# ALB access logs (config albAccessLogs) accept only SSE-S3; the bucket is private, TLS-only, keeps logRetentionDays
# days. Only the public ALB writes them; the internal one never does.
resource "aws_s3_bucket" "access_logs" {
  #checkov:skip=CKV_AWS_18:This bucket holds the ALB access logs itself; logging its own access would only log the log delivery.
  #checkov:skip=CKV_AWS_21:Logs are written once and expire after logRetentionDays days; versions would keep them longer.
  #checkov:skip=CKV_AWS_145:ALB access logs accept only SSE-S3 (AES256), not SSE-KMS.
  #checkov:skip=CKV_AWS_144:Access logs of one region, expired after logRetentionDays days; a replica would keep personal data longer.
  #checkov:skip=CKV2_AWS_62:Nothing reads new log objects automatically; no event notification is needed.
  count         = var.config.albAccessLogs ? 1 : 0
  bucket_prefix = "bbb-${local.stage}-alb-logs-"
  force_destroy = !var.config.retainData
}

resource "aws_s3_bucket_public_access_block" "access_logs" {
  count                   = var.config.albAccessLogs ? 1 : 0
  bucket                  = aws_s3_bucket.access_logs[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "access_logs" {
  count  = var.config.albAccessLogs ? 1 : 0
  bucket = aws_s3_bucket.access_logs[0].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "access_logs" {
  count  = var.config.albAccessLogs ? 1 : 0
  bucket = aws_s3_bucket.access_logs[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "access_logs" {
  count  = var.config.albAccessLogs ? 1 : 0
  bucket = aws_s3_bucket.access_logs[0].id
  rule {
    id     = "expire"
    status = "Enabled"
    filter {}
    expiration {
      days = var.config.logRetentionDays
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

# The account ELB writes access logs from in this region (eu-central-1 dates from before August 2022, so ELB writes
# as its regional account, not as a service principal). The provider answers from its own table, without an AWS call;
# the one data source of the layer, and only with albAccessLogs.
data "aws_elb_service_account" "this" {
  count  = var.config.albAccessLogs ? 1 : 0
  region = local.region
}

# TLS only; ELB's regional account and the log delivery service write below alb/AWSLogs/<account>/, as
# alb.logAccessLogs() grants. No grant to any principal "*".
resource "aws_s3_bucket_policy" "access_logs" {
  count  = var.config.albAccessLogs ? 1 : 0
  bucket = aws_s3_bucket.access_logs[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Deny"
        Principal = { AWS = "*" }
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.access_logs[0].arn, "${aws_s3_bucket.access_logs[0].arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      { Effect = "Allow", Principal = { AWS = data.aws_elb_service_account.this[0].arn }, Action = "s3:PutObject", Resource = "${aws_s3_bucket.access_logs[0].arn}/alb/AWSLogs/${local.account}/*" },
      {
        Effect    = "Allow"
        Principal = { Service = "delivery.logs.amazonaws.com" }
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.access_logs[0].arn}/alb/AWSLogs/${local.account}/*"
        Condition = { StringEquals = { "s3:x-amz-acl" = "bucket-owner-full-control" } }
      },
      { Effect = "Allow", Principal = { Service = "delivery.logs.amazonaws.com" }, Action = "s3:GetBucketAcl", Resource = aws_s3_bucket.access_logs[0].arn },
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.access_logs]
}
