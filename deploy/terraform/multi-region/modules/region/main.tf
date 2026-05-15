# =============================================================================
# Per-region stack — VPC, EKS, ElastiCache, MSK, AmazonMQ, S3.
#
# Aurora is provisioned at the global level (see modules/aurora-global)
# because Aurora Global Databases span regions; we just mount the
# regional cluster endpoint here as data.
# =============================================================================

terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}

variable "region" {
  description = "Logical region descriptor (name + cidr + az_count)."
  type = object({
    name       = string
    aws_region = string
    vpc_cidr   = string
    az_count   = number
  })
}

variable "is_primary" { type = bool, default = false }
variable "domain" { type = string }

data "aws_availability_zones" "this" { state = "available" }

# ---------- VPC ----------
resource "aws_vpc" "this" {
  cidr_block           = var.region.vpc_cidr
  enable_dns_hostnames = true
  tags = { Name = "com0-${var.region.name}", "com0:region" = var.region.name }
}

resource "aws_subnet" "private" {
  count                   = var.region.az_count
  vpc_id                  = aws_vpc.this.id
  cidr_block              = cidrsubnet(var.region.vpc_cidr, 4, count.index)
  availability_zone       = data.aws_availability_zones.this.names[count.index]
  map_public_ip_on_launch = false
  tags = { "Name" = "com0-${var.region.name}-private-${count.index}", "kubernetes.io/role/internal-elb" = "1" }
}

resource "aws_subnet" "public" {
  count                   = var.region.az_count
  vpc_id                  = aws_vpc.this.id
  cidr_block              = cidrsubnet(var.region.vpc_cidr, 4, count.index + var.region.az_count)
  availability_zone       = data.aws_availability_zones.this.names[count.index]
  map_public_ip_on_launch = true
  tags = { "Name" = "com0-${var.region.name}-public-${count.index}", "kubernetes.io/role/elb" = "1" }
}

# ---------- EKS ----------
# Real impl pulls in terraform-aws-modules/eks/aws; the skeleton stops
# at the cluster ref so the rest of the module compiles standalone.
resource "aws_eks_cluster" "this" {
  name     = "com0-${var.region.name}"
  role_arn = aws_iam_role.eks.arn
  version  = "1.30"
  vpc_config {
    subnet_ids              = concat(aws_subnet.private[*].id, aws_subnet.public[*].id)
    endpoint_private_access = true
    endpoint_public_access  = true
  }
  encryption_config {
    resources = ["secrets"]
    provider {
      key_arn = aws_kms_key.eks.arn
    }
  }
}

resource "aws_iam_role" "eks" {
  name = "com0-${var.region.name}-eks"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = { Service = "eks.amazonaws.com" }
      Action = "sts:AssumeRole"
    }]
  })
}

resource "aws_kms_key" "eks" {
  description = "Envelope-encryption KEK for EKS Secrets in ${var.region.name}"
  deletion_window_in_days = 30
  enable_key_rotation = true
}

# ---------- ElastiCache Redis ----------
resource "aws_elasticache_replication_group" "redis" {
  replication_group_id       = "com0-${var.region.name}"
  description                = "Com0 Redis (cache, rate-limit, presence)"
  engine                     = "redis"
  engine_version             = "7.1"
  node_type                  = "cache.r7g.large"
  num_cache_clusters         = 2
  parameter_group_name       = "default.redis7"
  port                       = 6379
  automatic_failover_enabled = true
  at_rest_encryption_enabled = true
  transit_encryption_enabled = true
  apply_immediately          = false
}

# ---------- Amazon MQ (RabbitMQ) ----------
resource "aws_mq_broker" "rabbit" {
  broker_name        = "com0-${var.region.name}-rabbit"
  engine_type        = "RabbitMQ"
  engine_version     = "3.13.6"
  host_instance_type = "mq.m5.large"
  deployment_mode    = "CLUSTER_MULTI_AZ"
  publicly_accessible = false
  user {
    username = "com0"
    password = random_password.rabbit.result
  }
}

resource "random_password" "rabbit" { length = 24, special = false }

# ---------- MSK Kafka ----------
resource "aws_msk_cluster" "kafka" {
  cluster_name           = "com0-${var.region.name}"
  kafka_version          = "3.7.x"
  number_of_broker_nodes = 3
  broker_node_group_info {
    instance_type   = "kafka.m7g.large"
    client_subnets  = aws_subnet.private[*].id
    storage_info {
      ebs_storage_info { volume_size = 200 }
    }
  }
  encryption_info {
    encryption_at_rest_kms_key_arn = aws_kms_key.eks.arn
    encryption_in_transit {
      client_broker = "TLS"
      in_cluster = true
    }
  }
}

# ---------- Media bucket ----------
resource "aws_s3_bucket" "media" {
  bucket = "com0-media-${var.region.name}-${data.aws_caller_identity.current.account_id}"
  force_destroy = false
}

resource "aws_s3_bucket_versioning" "media" {
  bucket = aws_s3_bucket.media.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "media" {
  bucket = aws_s3_bucket.media.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "aws:kms"
      kms_master_key_id = aws_kms_key.eks.arn
    }
  }
}

# Cross-region replication for non-primary regions → primary so a
# region failover doesn't lose recent uploads.
resource "aws_s3_bucket_replication_configuration" "media" {
  count  = var.is_primary ? 0 : 1
  bucket = aws_s3_bucket.media.id
  role   = aws_iam_role.replication[0].arn
  rule {
    status = "Enabled"
    destination {
      bucket = "arn:aws:s3:::com0-media-us-east-1-${data.aws_caller_identity.current.account_id}"
      replica_kms_key_id = aws_kms_key.eks.arn
    }
  }
}

resource "aws_iam_role" "replication" {
  count = var.is_primary ? 0 : 1
  name  = "com0-${var.region.name}-s3-replication"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = { Service = "s3.amazonaws.com" }
      Action = "sts:AssumeRole"
    }]
  })
}

data "aws_caller_identity" "current" {}

# ---------- Outputs ----------
output "api_endpoint" {
  value = "https://api-${var.region.name}.${var.domain}"
}

output "kubeconfig" {
  value = aws_eks_cluster.this.endpoint
  sensitive = true
}

output "summary" {
  value = {
    region = var.region.name
    vpc_id = aws_vpc.this.id
    eks_cluster = aws_eks_cluster.this.name
    redis_endpoint = aws_elasticache_replication_group.redis.primary_endpoint_address
    rabbit_endpoint = aws_mq_broker.rabbit.instances[0].endpoints[0]
    kafka_brokers = aws_msk_cluster.kafka.bootstrap_brokers_tls
    media_bucket = aws_s3_bucket.media.bucket
  }
}
