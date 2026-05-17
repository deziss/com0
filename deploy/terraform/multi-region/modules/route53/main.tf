# Route53 global DNS — latency-based + health-checked records that send
# each tenant to their home region's regional ALB, with automatic
# failover when a region's health-check goes red.
#
# The control-plane CNAMEs (api.com0.dev, app.com0.dev) live here. Each
# region creates an ALB locally; this module ties them all together
# with a single global hostname per service.
#
# Two record types per service:
#
#   1. Latency-based — Route53 picks the lowest-latency healthy region
#      for the caller. Default for tenants without a residency pin.
#
#   2. Geolocation override — for tenants with dataResidency = "eu" or
#      "in", we use a tenant-scoped subdomain (eu.api.com0.dev,
#      in.api.com0.dev) routed to the relevant region only.

terraform {
  required_version = ">= 1.6"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
  }
}

variable "zone_name" {
  description = "Public hosted zone (e.g. com0.dev)"
  type        = string
}

variable "service_subdomains" {
  description = "Service → list of (region, ALB DNS, ALB zone, HTTPS health port) tuples"
  type = map(list(object({
    region    = string
    alb_dns   = string
    alb_zone  = string
    health_port = number
  })))
}

variable "residency_overrides" {
  description = <<EOT
Map of residency tag → region for the geo-pinned subdomains.
e.g. { eu = "eu-west-1", in = "ap-south-1", us = "us-east-1" }
EOT
  type    = map(string)
  default = { us = "us-east-1", eu = "eu-west-1", in = "ap-south-1" }
}

data "aws_route53_zone" "z" {
  name = var.zone_name
}

# -----------------------------------------------------------------------------
# Per-(service, region) health check + latency-based record.
# -----------------------------------------------------------------------------

locals {
  # Flatten (service → regions) into a list keyed by "service|region".
  service_region_pairs = flatten([
    for service, regions in var.service_subdomains : [
      for r in regions : {
        key         = "${service}|${r.region}"
        service     = service
        region      = r.region
        alb_dns     = r.alb_dns
        alb_zone    = r.alb_zone
        health_port = r.health_port
      }
    ]
  ])
}

resource "aws_route53_health_check" "regional" {
  for_each = { for p in local.service_region_pairs : p.key => p }

  fqdn              = each.value.alb_dns
  port              = each.value.health_port
  type              = "HTTPS"
  resource_path     = "/healthz"
  failure_threshold = 3
  request_interval  = 30
  measure_latency   = true

  tags = {
    com0_service = each.value.service
    com0_region  = each.value.region
  }
}

resource "aws_route53_record" "latency_alias" {
  for_each = { for p in local.service_region_pairs : p.key => p }

  zone_id        = data.aws_route53_zone.z.zone_id
  name           = "${each.value.service}.${var.zone_name}"
  type           = "A"
  set_identifier = each.value.region

  # Latency routing within each (service) record set — Route53 picks the
  # lowest-latency healthy region per caller.
  latency_routing_policy {
    region = each.value.region
  }

  health_check_id = aws_route53_health_check.regional[each.key].id

  alias {
    name                   = each.value.alb_dns
    zone_id                = each.value.alb_zone
    evaluate_target_health = true
  }
}

# -----------------------------------------------------------------------------
# Residency overrides — eu.api.com0.dev → eu-west-1 only, etc.
# These let HIPAA / GDPR-strict tenants pin to a single region.
# -----------------------------------------------------------------------------

locals {
  residency_records = {
    for pair in flatten([
      for service, regions in var.service_subdomains : [
        for residency, region in var.residency_overrides : {
          key      = "${service}|${residency}"
          fqdn     = "${residency}.${service}.${var.zone_name}"
          alb_dns  = try(one([for r in regions : r.alb_dns if r.region == region]), null)
          alb_zone = try(one([for r in regions : r.alb_zone if r.region == region]), null)
        }
      ]
    ]) : pair.key => pair if pair.alb_dns != null
  }
}

# Flatten (service × residency) → one A-alias record per pinned subdomain.
# Tenants with dataResidency = "eu" point clients at eu.api.com0.dev and
# never reach a non-EU region.
resource "aws_route53_record" "residency_alias" {
  for_each = local.residency_records

  zone_id = data.aws_route53_zone.z.zone_id
  name    = each.value.fqdn
  type    = "A"

  alias {
    name                   = each.value.alb_dns
    zone_id                = each.value.alb_zone
    evaluate_target_health = true
  }
}

output "service_endpoints" {
  description = "Map of service → global FQDN"
  value = {
    for service, _ in var.service_subdomains :
    service => "${service}.${var.zone_name}"
  }
}
