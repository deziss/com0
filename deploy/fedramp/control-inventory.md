# Com0 FedRAMP Moderate Baseline — Control Inventory

**Target:** FedRAMP Moderate (800-53 Rev 5)
**Status:** Pre-authorization (design-phase inventory)
**Last updated:** 2026-06-18

---

## AC — Access Control

| Control | Title | Implementation | Status |
|---------|-------|----------------|--------|
| AC-1 | Policy and Procedures | RBAC policy documented in `docs/security/rbac-policy.md` | Planned |
| AC-2 | Account Management | Tenant member CRUD in `auth` module; JIT provisioning; auto-disable on SSO revoke | Implemented |
| AC-3 | Access Enforcement | JWT guard + RBAC permission check on every route; RLS on all DB tables | Implemented |
| AC-4 | Information Flow Enforcement | RegionRoutingMiddleware enforces data residency; tenant schema isolation for HIPAA | Implemented |
| AC-6 | Least Privilege | Role hierarchy: VIEWER < OPERATOR < DEVELOPER < ADMIN < SUPERADMIN; API keys scoped to project | Implemented |
| AC-17 | Remote Access | TLS 1.3 only; mTLS on internal RPC | Implemented |
| AC-18 | Wireless Access | Not applicable (cloud-hosted, no on-prem wireless) | N/A |

---

## AU — Audit and Accountability

| Control | Title | Implementation | Status |
|---------|-------|----------------|--------|
| AU-2 | Event Logging | AuditInterceptor on all state-mutating routes; ClickHouse + Postgres dual-write | Implemented |
| AU-3 | Content of Audit Records | `audit_events` table: tenant_id, actor_id, kind, resource_type, resource_id, metadata_json, occurred_at | Implemented |
| AU-9 | Protection of Audit Information | Audit rows append-only (no UPDATE/DELETE); S3 Glacier Object Lock for long-term archive | Planned |
| AU-11 | Audit Record Retention | Default 7-year retention; configurable per tenant; Glacier tiering after 90 days | Planned |

---

## CM — Configuration Management

| Control | Title | Implementation | Status |
|---------|-------|----------------|--------|
| CM-2 | Baseline Configuration | Helm chart values per environment; GitOps via ArgoCD | Implemented |
| CM-3 | Configuration Change Control | PR-based changes with required review; ArgoCD sync approval for prod | Implemented |
| CM-6 | Configuration Settings | `config/env.ts` validated at startup (zod schema); fail-fast on invalid config | Implemented |
| CM-8 | System Component Inventory | SBOM generated per build (Syft + Cosign); stored in OCI registry | Planned |

---

## IA — Identification and Authentication

| Control | Title | Implementation | Status |
|---------|-------|----------------|--------|
| IA-2 | Identification and Authentication (Org Users) | Password + MFA (TOTP); SSO/SAML/OIDC for enterprise | Implemented |
| IA-3 | Device Identification and Authentication | mTLS client certificates for internal service-to-service | Planned |
| IA-5 | Authenticator Management | JWT access (15 min TTL) + refresh (30 day); API keys hashed at rest; rotation enforced | Implemented |
| IA-8 | Identification and Authentication (Non-Org Users) | API key + HMAC webhook signatures for external callers | Implemented |

---

## SC — System and Communications Protection

| Control | Title | Implementation | Status |
|---------|-------|----------------|--------|
| SC-8 | Transmission Confidentiality and Integrity | TLS 1.3 everywhere; HSTS; no HTTP redirect | Implemented |
| SC-12 | Cryptographic Key Establishment and Management | Per-tenant DEK via SecretsService; KEK in Vault/KMS; key rotation supported | Implemented |
| SC-13 | Cryptographic Protection | AES-256-GCM for data at rest; TLS 1.3 for data in transit | Implemented |
| SC-28 | Protection of Information at Rest | All PII columns encrypted with per-tenant DEK; disk encryption on EBS/GCE disks | Implemented |

---

## SI — System and Information Integrity

| Control | Title | Implementation | Status |
|---------|-------|----------------|--------|
| SI-2 | Flaw Remediation | Dependabot weekly (`.github/dependabot.yml`); Trivy + Semgrep + dependency-review per PR and CodeQL nightly (`.github/workflows/security.yml`); critical CVEs remediated within 72h SLA | Implemented |
| SI-3 | Malicious Code Protection | Container image scanning (Trivy); no shell in prod containers | Implemented |
| SI-4 | System Monitoring | OpenTelemetry traces + Loki logs + Prometheus metrics; Grafana dashboards; Alertmanager → PagerDuty | Implemented |
| SI-10 | Information Input Validation | class-validator DTOs on all NestJS endpoints; Zod env schema at startup | Implemented |

---

## MP — Media Protection

| Control | Title | Implementation | Status |
|---------|-------|----------------|--------|
| MP-6 | Media Sanitization | DSR DELETE purges Postgres + ClickHouse + OpenSearch; S3 objects lifecycle-expired | Implemented |

---

## PS — Personnel Security

| Control | Title | Implementation | Status |
|---------|-------|----------------|--------|
| PS-3 | Personnel Screening | Background check policy (HR); documented in `docs/security/personnel-security.md` | Planned |

---

## SA — System and Services Acquisition

| Control | Title | Implementation | Status |
|---------|-------|----------------|--------|
| SA-11 | Developer Testing and Evaluation | SAST (Semgrep, CodeQL) and build/vet/race gates run per PR across Go, TS and Python. Unit coverage is thin — 5 Go test files across 166 sources, none for control-plane — and DAST (ZAP) is not wired. | Partially implemented |

---

## IR — Incident Response

| Control | Title | Implementation | Status |
|---------|-------|----------------|--------|
| IR-4 | Incident Handling | Runbook at `docs/runbooks/incident-response.md`; PagerDuty escalation policy | Planned |
| IR-6 | Incident Reporting | 72-hour GDPR breach notification; FedRAMP reporting to US-CERT within 1 hour of detection | Planned |

---

## Open Items (blocker for ATO submission)

1. Formal SSP (System Security Plan) document — needs 3PAO engagement
2. POA&M (Plan of Action & Milestones) for all "Planned" rows above
3. Annual penetration test by FedRAMP-approved 3PAO
4. GovCloud deployment validation (AWS GovCloud or Azure Government)
5. Boundary protection diagram (network topology + data flow)
6. Sub-processor list for FedRAMP Marketplace listing

**First government LOI required before beginning full ATO process.**
