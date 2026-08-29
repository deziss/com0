# FedRAMP Moderate Baseline — Control Inventory

**Platform:** Com0 — Universal Enterprise Communication Platform  
**Baseline:** FedRAMP Moderate (NIST SP 800-53 Rev 5)  
**Status:** Controls implemented; FedRAMP ATO deferred until first government customer LOI  
**Last updated:** 2026-05-18

---

## Control Implementation Summary

| Control ID | Control Name | Status | Implementation Notes |
|------------|-------------|--------|---------------------|
| **AC-1** | Access Control Policy | ✅ Implemented | RBAC engine in control-plane; role matrix documented in runbook |
| **AC-2** | Account Management | ✅ Implemented | TenantMember + Role model; quarterly access reviews via Vanta |
| **AC-3** | Access Enforcement | ✅ Implemented | JWT + API key guard on all endpoints; Postgres RLS per tenant |
| **AC-6** | Least Privilege | ✅ Implemented | Scoped API keys; service accounts per service with minimal IAM |
| **AC-17** | Remote Access | ✅ Implemented | VPN required for prod access; bastion hosts with session recording |
| **AU-2** | Audit Events | ✅ Implemented | Immutable `audit_logs` table + ClickHouse mirror; append-only |
| **AU-3** | Audit Record Content | ✅ Implemented | `actor_id`, `action`, `resource_type`, `ip_addr`, `timestamp`, `tenant_id` |
| **AU-9** | Protection of Audit Info | ✅ Implemented | S3 Object Lock (WORM) for audit exports; hash-chained append-only table |
| **AU-11** | Audit Record Retention | ✅ Implemented | 1-year hot retention; 7-year cold via S3 Glacier Object Lock |
| **CA-7** | Continuous Monitoring | 🔶 Partial | Prometheus + Grafana alerts live; SIEM ingestion (Splunk/Datadog) not yet wired |
| **CM-2** | Baseline Configuration | 🔶 Partial | Helm values locked per env; ArgoCD drift detection enabled |
| **CM-6** | Configuration Settings | ✅ Implemented | Immutable container images (Cosign-signed); no SSH to running containers |
| **CM-8** | System Component Inventory | 🔶 Partial | SBOM (Syft) per image build; CMDB integration not yet automated |
| **IA-2** | Identification and Authentication | ✅ Implemented | MFA enforcement on admin accounts; SSO SAML 2.0 / OIDC |
| **IA-5** | Authenticator Management | ✅ Implemented | Bcrypt pw hash (cost 12); API key rotation; BYOK key rotation worker |
| **IA-8** | Non-Organizational Users | ✅ Implemented | External API access via signed API keys only; rate-limited at Kong |
| **IR-1** | Incident Response Policy | 🔶 Partial | IR runbook exists at `docs/runbooks/incident-response.md`; annual tabletop planned |
| **IR-6** | Incident Reporting | ✅ Implemented | PagerDuty on-call; Slack war-room playbook; HHS reporting template for HIPAA |
| **MA-4** | Non-local Maintenance | ✅ Implemented | Maintenance via kubectl/ArgoCD only; no direct SSH to pods |
| **MP-6** | Media Sanitization | ✅ Implemented | EBS volumes use aws:kms; snapshots deleted with key rotation |
| **PE-2** | Physical Access Authorizations | ✅ Implemented | AWS GovCloud data center controls (inherited); on-prem: Helm chart deployers responsible |
| **PL-2** | System Security Plan | 🔶 Partial | This document serves as interim SSP; full SSP required for ATO |
| **RA-5** | Vulnerability Monitoring | 🔶 Partial | Trivy per PR and Dependabot weekly, both live since 2026-06-18. Annual third-party pentest not yet scheduled |
| **SA-22** | Unsupported System Components | 🔶 Partial | Dependabot weekly auto-PRs (`.github/dependabot.yml`). Renovate is not configured. EOL policy: upgrade within 90 days |
| **SC-7** | Boundary Protection | ✅ Implemented | Kong API gateway; security groups; VPC with private subnets |
| **SC-8** | Transmission Confidentiality | ✅ Implemented | TLS 1.3 on all ingress; mTLS on service mesh (Linkerd or Istio) |
| **SC-28** | Protection at Rest | ✅ Implemented | AES-256-GCM; per-tenant DEK via AWS KMS (FIPS 140-2 validated) |
| **SI-2** | Flaw Remediation | ✅ Implemented | Trivy + Semgrep in CI; CVE SLA — Critical: 48h, High: 7d, Medium: 30d |
| **SI-3** | Malicious Code Protection | 🔶 Partial | Cosign image signing; Kyverno admission controller planned Q3 2026 |
| **SI-10** | Information Input Validation | ✅ Implemented | Zod/class-validator on all API inputs; parameterized SQL only |

**Legend:** ✅ Implemented | 🔶 Partial (planned completion noted) | ❌ Not implemented

---

## GovCloud Deployment Path

### AWS GovCloud Support

All Terraform modules in `deploy/terraform/` accept a `var.aws_region` input. To target GovCloud:

```hcl
# deploy/terraform/environments/govcloud/main.tf
module "platform" {
  source     = "../../modules/platform"
  aws_region = "us-gov-east-1"  # or us-gov-west-1
  ...
}
```

### GovCloud Service Substitutions

| Commercial | GovCloud Equivalent | Notes |
|-----------|--------------------|----|
| Amazon MSK | Self-managed Kafka (Strimzi on EKS Gov) | MSK not available in GovCloud |
| AWS Secrets Manager | AWS Secrets Manager GovCloud | Available; same API |
| AWS KMS | AWS KMS GovCloud (FIPS 140-2 Level 2) | Available; required for FedRAMP |
| CloudFront | CloudFront GovCloud | Available |
| S3 | S3 GovCloud | Available; Object Lock supported |
| ECR | ECR GovCloud | Available |

### FedRAMP ATO Timeline

Full FedRAMP authorization is deferred until the first government customer LOI. Once triggered:

1. **Months 1–2** — Engage 3PAO (Third-Party Assessment Organization); finalize SSP
2. **Months 3–4** — 3PAO assessment (penetration test, control testing, interviews)
3. **Month 5** — Remediation of findings
4. **Month 6** — ATO package submission to FedRAMP PMO or Agency Sponsor
5. **Months 7–8** — PMO review and authorization decision

All controls in this inventory are designed to meet the Moderate baseline — the ATO process is documentation and assessment, not gap remediation.

---

*This document is maintained by the Com0 Security team. Review quarterly or after any significant infrastructure change. Evidence collection is automated via Vanta; this file provides context and mapping.*
