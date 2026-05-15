export const metadata = { title: 'Architecture' };

export default function ArchitecturePage() {
  return (
    <>
      <h1>Architecture</h1>
      <p>
        Com0 is a polyglot, control-plane / data-plane / AI-plane split. We picked the language
        for each plane based on what it's <em>actually</em> good at — not on monorepo
        convenience.
      </p>

      <h2>Three planes</h2>
      <ul>
        <li>
          <strong>Control plane (NestJS / TypeScript)</strong> — REST + GraphQL APIs, dashboard
          BFF, billing, audit. Tenant + project orchestration lives here. Reads + writes Postgres.
        </li>
        <li>
          <strong>Data plane (Go)</strong> — per-channel dispatchers, the inbound receiver, the
          webhook pump, the realtime hub. These services own the hot path. They're stateless,
          horizontally-scaled, and consume from RabbitMQ.
        </li>
        <li>
          <strong>AI plane (Python / FastAPI)</strong> — agent runtime (LangGraph), LLM gateway
          (provider routing + caching), RAG ingest, evaluation harness. Talks to the control
          plane via gRPC.
        </li>
      </ul>

      <h2>Messaging fabric</h2>
      <p>Three brokers, each for what it's best at:</p>
      <ul>
        <li>
          <strong>RabbitMQ</strong> — per-message work queues. Competing-consumer dispatchers,
          DLQ + manual retry UX, priority + TTL.
        </li>
        <li>
          <strong>Apache Kafka</strong> — high-throughput event log. Source for ClickHouse
          ingestion, the audit chain, and the customer-facing event stream feed.
        </li>
        <li>
          <strong>Apache Pulsar</strong> — multi-tenant geo-replicated streams; tiered storage
          to S3 for cheap long retention. Powers the <em>Streaming API</em> we expose to
          customers.
        </li>
      </ul>

      <h2>Storage</h2>
      <ul>
        <li>
          <strong>Postgres (Citus)</strong> — current state. Tenant-sharded, RLS-enforced.
          Source of truth for everything billable.
        </li>
        <li>
          <strong>ClickHouse</strong> — analytics + cost-per-message rollups. Loaded from Kafka
          via the native sink.
        </li>
        <li>
          <strong>OpenSearch</strong> — full-text log search. Two-backend pattern: OpenSearch
          primary, Postgres fallback if OS is unavailable.
        </li>
        <li>
          <strong>S3 + MinIO</strong> — media (MMS attachments, voice recordings, DSR export
          bundles). Always encrypted at rest with per-tenant DEK.
        </li>
        <li>
          <strong>Redis</strong> — rate-limit token buckets, idempotency cache, presence,
          Socket.IO adapter pub/sub.
        </li>
        <li>
          <strong>Qdrant</strong> — vector DB for RAG.
        </li>
      </ul>

      <h2>Multi-tenancy</h2>
      <p>
        Shared-DB, shared-schema, row-level isolation via <code>tenant_id</code> + Postgres
        RLS policies. Citus shards keep hot tenants on dedicated workers. HIPAA tenants get
        their own schema; FedRAMP tenants get their own deployment via Helm.
      </p>

      <h2>Encryption</h2>
      <p>
        Per-tenant data encryption keys (DEKs), each wrapped under a KMS-backed KEK
        (envelope encryption). Provider credentials, TOTP secrets, and DSR exports go through
        the same path so an exfiltrated DB row by itself is useless.
      </p>

      <h2>Failure modes</h2>
      <p>
        Outbox pattern for control → data plane handoff: the same DB transaction that creates
        a message also writes to <code>outbox_records</code>; an outbox publisher drains it to
        RabbitMQ. We never lose a message because RabbitMQ was down.
      </p>
      <p>
        Per-provider circuit breakers in every dispatcher. When Provider X starts returning
        5xx, the breaker opens, the dispatcher fails over to Provider Y in the routing list.
        Customers see unbroken delivery.
      </p>
    </>
  );
}
