# =============================================================================
# Com0 — Multi-region SaaS Terraform module
#
# Three regions: us-east-1 (primary), eu-west-1, ap-south-1. Each region
# stands up:
#   • VPC + 3 AZs of private subnets
#   • EKS cluster (one per region) hosting the Helm release
#   • Aurora Postgres global database (writer in primary, readers in
#     each secondary; Citus extension for tenant sharding)
#   • ElastiCache Redis cluster
#   • Amazon MQ for RabbitMQ (managed)
#   • MSK for Kafka
#   • Per-region S3 bucket for media; cross-region replication to primary
#
# Cross-region routing:
#   • Route53 latency-based + health-checked records send each tenant
#     to their home region; Geo-DNS overrides for tenants with
#     dataResidency pinned (HIPAA, GDPR strict).
#   • CloudFront in front of dashboard + status with per-region origins.
#
# Failover:
#   • Aurora promotes a secondary writer (manual or via CloudWatch alarm).
#   • Route53 health checks flip traffic within ~60s.
#   • ElastiCache + MSK + AmazonMQ are region-local; promoting a region
#     doesn't migrate them — they're hot in every region anyway.
#
# This module is a skeleton. Each `module "region"` invocation is a
# self-contained mini-stack; root composition wires them together.
# =============================================================================

terraform {
  required_version = ">= 1.6"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 5.60" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
}

variable "regions" {
  description = "Regions to deploy. The first entry is treated as primary (Aurora writer)."
  type = list(object({
    name         = string
    aws_region   = string
    vpc_cidr     = string
    az_count     = number
  }))
  default = [
    { name = "us-east-1", aws_region = "us-east-1", vpc_cidr = "10.10.0.0/16", az_count = 3 },
    { name = "eu-west-1", aws_region = "eu-west-1", vpc_cidr = "10.20.0.0/16", az_count = 3 },
    { name = "ap-south-1", aws_region = "ap-south-1", vpc_cidr = "10.30.0.0/16", az_count = 3 },
  ]
}

variable "domain" {
  description = "Public apex used for Route53 records."
  type        = string
  default     = "com0.dev"
}

variable "tenant_residency_overrides" {
  description = "Per-tenant data residency pins (subdomain → region)."
  type        = map(string)
  default     = {}
}

# Provider aliases — one per region. Module instances point at the
# matching alias so resources land in the right region.
provider "aws" { region = var.regions[0].aws_region }
provider "aws" { region = var.regions[1].aws_region, alias = "eu" }
provider "aws" { region = var.regions[2].aws_region, alias = "ap" }

module "region_primary" {
  source = "./modules/region"
  region = var.regions[0]
  is_primary = true
  domain = var.domain
}

module "region_eu" {
  source = "./modules/region"
  providers = { aws = aws.eu }
  region = var.regions[1]
  is_primary = false
  domain = var.domain
}

module "region_ap" {
  source = "./modules/region"
  providers = { aws = aws.ap }
  region = var.regions[2]
  is_primary = false
  domain = var.domain
}

# Aurora Global Database — writer in primary, readers everywhere.
module "aurora_global" {
  source = "./modules/aurora-global"
  primary_region = var.regions[0].aws_region
  secondary_regions = [for r in slice(var.regions, 1, length(var.regions)) : r.aws_region]
  database_name = "com0"
  master_username = "com0"
}

# Route53 — latency-based with per-tenant geo overrides + health checks.
module "dns" {
  source = "./modules/dns"
  domain = var.domain
  regions = var.regions
  region_endpoints = {
    "us-east-1" = module.region_primary.api_endpoint
    "eu-west-1" = module.region_eu.api_endpoint
    "ap-south-1" = module.region_ap.api_endpoint
  }
  tenant_residency_overrides = var.tenant_residency_overrides
}

output "primary_kubeconfig" {
  value = module.region_primary.kubeconfig
  sensitive = true
}

output "regions" {
  value = {
    primary = module.region_primary.summary
    eu = module.region_eu.summary
    ap = module.region_ap.summary
  }
}
