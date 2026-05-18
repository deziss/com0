# =============================================================================
# Aurora Postgres Global Database — primary cluster + per-region readers.
#
# Plan §10 calls for Aurora Global so the dashboard + control plane can
# read locally in every region but write to a single primary. On
# regional outage we promote a secondary cluster to writer; Route53
# health checks flip API traffic to the new primary within ~60s.
#
# The Citus extension is layered on top of Aurora Postgres for tenant
# sharding once a single shard is no longer enough; it's enabled at the
# parameter-group level so all regions pick it up identically.
# =============================================================================

terraform {
  required_providers {
    aws = { source = "hashicorp/aws", configuration_aliases = [aws.primary, aws.secondary] }
  }
}

variable "primary_region"   { type = string }
variable "secondary_regions" { type = list(string), default = [] }

variable "database_name"    { type = string, default = "com0" }
variable "master_username"  { type = string, default = "com0_root" }

# Master password is generated and stashed in Secrets Manager per region so
# every API pod can fetch it without round-tripping to the primary.
resource "random_password" "master" {
  length  = 32
  special = false
}

# ---------------- Parameter groups ----------------------------------------

resource "aws_rds_cluster_parameter_group" "this" {
  family      = "aurora-postgresql16"
  name_prefix = "com0-aurora-"
  description = "Com0 Aurora Postgres parameter group — Citus + pgaudit + RLS-friendly settings."

  parameter {
    name         = "shared_preload_libraries"
    value        = "citus,pgaudit,pg_stat_statements"
    apply_method = "pending-reboot"
  }
  parameter { name = "log_statement"           value = "ddl" }
  parameter { name = "log_min_duration_statement" value = "1000" }    # ms
  parameter { name = "pgaudit.log"             value = "WRITE,DDL,ROLE" }
  parameter {
    name         = "rds.force_ssl"
    value        = "1"
    apply_method = "pending-reboot"
  }
}

# ---------------- Global cluster ------------------------------------------

resource "aws_rds_global_cluster" "this" {
  global_cluster_identifier = "com0-global"
  engine                    = "aurora-postgresql"
  engine_version            = "16.4"
  database_name             = var.database_name
  storage_encrypted         = true
  deletion_protection       = true
}

# Primary regional cluster — the only writer.
resource "aws_rds_cluster" "primary" {
  provider                   = aws.primary
  cluster_identifier         = "com0-primary"
  engine                     = "aurora-postgresql"
  engine_version             = "16.4"
  global_cluster_identifier  = aws_rds_global_cluster.this.id
  database_name              = var.database_name
  master_username            = var.master_username
  master_password            = random_password.master.result
  db_cluster_parameter_group_name = aws_rds_cluster_parameter_group.this.name
  backup_retention_period    = 30
  preferred_backup_window    = "03:00-04:00"
  storage_encrypted          = true
  deletion_protection        = true
  enabled_cloudwatch_logs_exports = ["postgresql"]
  iam_database_authentication_enabled = true
}

resource "aws_rds_cluster_instance" "primary_writers" {
  provider                = aws.primary
  count                   = 2
  cluster_identifier      = aws_rds_cluster.primary.id
  engine                  = aws_rds_cluster.primary.engine
  engine_version          = aws_rds_cluster.primary.engine_version
  instance_class          = "db.r7g.xlarge"
  publicly_accessible     = false
  performance_insights_enabled = true
  monitoring_interval     = 30
}

# Secondary clusters — reader-only until a failover promotes one.
resource "aws_rds_cluster" "secondary" {
  provider                  = aws.secondary
  for_each                  = toset(var.secondary_regions)
  cluster_identifier        = "com0-${each.key}"
  engine                    = "aurora-postgresql"
  engine_version            = "16.4"
  global_cluster_identifier = aws_rds_global_cluster.this.id
  db_cluster_parameter_group_name = aws_rds_cluster_parameter_group.this.name
  storage_encrypted         = true
  deletion_protection       = true
  skip_final_snapshot       = false
  # No master credentials — secondaries inherit them from the global cluster.

  depends_on = [aws_rds_cluster_instance.primary_writers]
}

resource "aws_rds_cluster_instance" "secondary_readers" {
  provider              = aws.secondary
  for_each              = aws_rds_cluster.secondary
  cluster_identifier    = each.value.id
  engine                = each.value.engine
  engine_version        = each.value.engine_version
  instance_class        = "db.r7g.xlarge"
  publicly_accessible   = false
  performance_insights_enabled = true
}

# ---------------- Secrets Manager ----------------------------------------

resource "aws_secretsmanager_secret" "master" {
  provider    = aws.primary
  name_prefix = "com0/aurora/master-"
  description = "Aurora master credentials — fetched by API pods at startup."
}

resource "aws_secretsmanager_secret_version" "master" {
  provider      = aws.primary
  secret_id     = aws_secretsmanager_secret.master.id
  secret_string = jsonencode({
    username = var.master_username
    password = random_password.master.result
    host     = aws_rds_cluster.primary.endpoint
    port     = 5432
    database = var.database_name
  })
}

# ---------------- Outputs -------------------------------------------------

output "primary_endpoint"   { value = aws_rds_cluster.primary.endpoint }
output "primary_reader_endpoint" { value = aws_rds_cluster.primary.reader_endpoint }
output "secondary_endpoints" {
  value = { for k, c in aws_rds_cluster.secondary : k => c.endpoint }
}
output "secret_arn"         { value = aws_secretsmanager_secret.master.arn }
