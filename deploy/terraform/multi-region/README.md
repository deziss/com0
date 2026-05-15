# Com0 multi-region Terraform

Three-region (us-east-1, eu-west-1, ap-south-1) SaaS reference stack. The
module is a skeleton: provider wiring + resource shapes are real, the
EKS node groups + Helm release glue are intentionally elided so each
ops team can wire their own observability + CI flow.

## Layout

```
multi-region/
├── main.tf                  # composes 3 regional modules + dns + aurora-global
├── modules/
│   ├── region/              # VPC, EKS, ElastiCache, MSK, AmazonMQ, S3
│   ├── aurora-global/       # Aurora Postgres global database
│   └── dns/                 # Route53 latency-based + health-checked records
```

## Failover playbook

1. **Detect.** CloudWatch alarm on the primary region's EKS health or Aurora reader-lag.
2. **Promote.** `aws rds failover-global-cluster --target-db-cluster-identifier <secondary>` — Aurora flips writer to the chosen region in ~30s.
3. **Re-route.** Route53 health checks already steer traffic away from the unhealthy region. Pin tenants in `tenant_residency_overrides` get geo-DNS overrides.
4. **Drain queues.** Kafka MirrorMaker 2 (managed by MSK Replicator) keeps consumer offsets in sync — the secondary region resumes consumption from the failed primary's offsets.
5. **Notify.** Status page incident auto-opens via the `route53-health-failed` alarm webhook.

## What this module does NOT do

- Manage Helm releases (use Argo CD or `helm install` post-`terraform apply`).
- Set up Kubernetes RBAC (managed by your platform team).
- Issue ACM certificates (CloudFront + ALB use ACM; create those with `aws_acm_certificate` outside this module).
- Provision a Temporal cluster (use Temporal Cloud or a separate module).
