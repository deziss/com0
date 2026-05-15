export const metadata = { title: 'Security' };

export default function SecurityPage() {
  return (
    <>
      <h1>Security</h1>
      <p>
        This page is the short version. Long version with control inventory mapped to NIST
        800-53 + ISO 27001 lives in our security whitepaper, downloadable from the in-app
        Compliance vault.
      </p>

      <h2>Encryption at rest</h2>
      <ul>
        <li>AES-256-GCM with per-tenant data encryption keys (DEKs).</li>
        <li>
          DEKs wrapped under a KMS-managed key encryption key (KEK) — AWS KMS in SaaS, HashiCorp
          Vault for self-host. Plaintext DEKs only ever live in process memory.
        </li>
        <li>
          Sensitive fields encrypted: provider credentials, TOTP secrets, DSR export bundles,
          message bodies for HIPAA tenants.
        </li>
      </ul>

      <h2>Encryption in transit</h2>
      <ul>
        <li>TLS 1.3 only, on every external surface.</li>
        <li>mTLS on internal service-to-service RPC (control plane ↔ data plane ↔ AI plane).</li>
        <li>Database connections require TLS; Postgres rejects plain connections.</li>
      </ul>

      <h2>Audit log</h2>
      <p>
        Every write through the control plane appends to <code>audit_events</code>. The chain
        is hash-chained — each row's <code>hash</code> covers the row and the previous row's
        hash. Tampering is detectable end-to-end. The chain is mirrored to S3 with Object Lock
        for the regulatory retention window.
      </p>

      <h2>Identity + access</h2>
      <ul>
        <li>SSO via SAML / OIDC / Google / Microsoft.</li>
        <li>MFA enforced for ADMIN + SUPERADMIN roles when the tenant toggle is on.</li>
        <li>Least-privilege RBAC: SUPERADMIN, ADMIN, DEVELOPER, OPERATOR, VIEWER, BILLING.</li>
        <li>API keys are project-scoped; IP allowlists CIDR-matched at the gateway.</li>
      </ul>

      <h2>Key rotation</h2>
      <ul>
        <li>API keys: dual-key rotation with a configurable overlap window.</li>
        <li>Webhook signing secrets: same dual-key pattern; verifiers accept any active secret.</li>
        <li>Tenant DEKs: rotated on tenant request; old DEK retained for read paths.</li>
        <li>KMS KEKs: rotated yearly via the KMS provider.</li>
      </ul>

      <h2>Vulnerability management</h2>
      <ul>
        <li>Trivy + Semgrep on every PR; dependency review gate.</li>
        <li>CodeQL nightly across the monorepo.</li>
        <li>SBOM (Syft) + image signing (Cosign) per build; SLSA L3.</li>
        <li>Annual third-party pentest. Public bug bounty on HackerOne.</li>
      </ul>

      <h2>Incident response</h2>
      <p>
        SEV-1 paging via PagerDuty with five-minute acknowledgement SLA. Customer notification
        within four hours of confirmed incident; post-mortem within two weeks. We publish all
        SEV-1 + SEV-2 post-mortems to the public status page.
      </p>
    </>
  );
}
