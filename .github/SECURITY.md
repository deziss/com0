# Security Policy

## Supported Versions

| Version | Supported |
|---------|-----------|
| `main` branch (pre-release) | ✅ Active development |
| Any tagged release | ✅ Security patches backported within 30 days |

## Reporting a Vulnerability

**Please do not open public GitHub issues for security vulnerabilities.**

### Option 1 — GitHub Private Reporting (preferred)

Use [GitHub's private vulnerability reporting](https://github.com/com0/com0/security/advisories/new) to submit a report directly to the maintainers. You will receive an acknowledgement within **2 business days**.

### Option 2 — HackerOne Bug Bounty Program

For qualifying vulnerabilities, submit via our HackerOne program:

> **Program URL:** https://hackerone.com/com0  
> **Bounty range:** $150 – $10,000 depending on severity and impact  
> **Response SLA:** Triage within 3 business days

### Option 3 — Email

security@com0.dev — PGP key available at https://com0.dev/.well-known/security.txt

---

## Scope

**In scope:**

- `api.com0.dev` — control plane REST/GraphQL/gRPC API
- `app.com0.dev` — Next.js dashboard
- `realtime.com0.dev` — Socket.IO / WebSocket hub
- `ai.com0.dev` — AI agent plane
- All SDKs in `sdks/` (Node, Python, Go, etc.)
- Self-hosted Helm chart (`deploy/helm/`)

**Out of scope:**

- Third-party provider infrastructure (Twilio, SendGrid, Meta, AWS, etc.)
- Vulnerabilities requiring physical access to infrastructure
- Rate limiting / brute-force that requires > 10,000 requests/minute
- Social engineering attacks
- Denial-of-service attacks

---

## Severity Classification and Response SLAs

| CVSS Score | Severity | Patch SLA |
|-----------|---------|-----------|
| 9.0 – 10.0 | Critical | 48 hours |
| 7.0 – 8.9 | High | 7 calendar days |
| 4.0 – 6.9 | Medium | 30 calendar days |
| 0.1 – 3.9 | Low | Next scheduled release |

---

## Disclosure Policy

We follow **coordinated disclosure**:

1. You report the vulnerability privately.
2. We acknowledge within 2 business days and assess severity.
3. We develop and test a fix (within the SLA above).
4. We notify you when the patch is ready and agree on a disclosure date.
5. We publish a security advisory and you may publish your writeup simultaneously.

We will **not** take legal action against researchers who act in good faith, avoid user data access, and follow this policy.

---

## Hall of Fame

Researchers who have responsibly disclosed vulnerabilities are listed at [https://com0.dev/security/acknowledgments](https://com0.dev/security/acknowledgments).

---

## PGP Key

```
-----BEGIN PGP PUBLIC KEY BLOCK-----
[Key published at https://com0.dev/.well-known/pgp-key.asc]
-----END PGP PUBLIC KEY BLOCK-----
```
