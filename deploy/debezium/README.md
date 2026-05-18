# Debezium CDC — com0

Captures row-level changes from the com0 Postgres database and streams them to
Kafka topics under the `com0.cdc.*` prefix via the Debezium PostgreSQL connector.

---

## Prerequisites

### 1. PostgreSQL WAL configuration

The Postgres instance must use logical replication. Confirm or apply:

```sql
-- Check current setting (must be 'logical')
SHOW wal_level;

-- If not logical, set in postgresql.conf and restart:
-- wal_level = logical

-- Enough replication slots (one per connector + headroom)
SHOW max_replication_slots;   -- must be >= 2
SHOW max_wal_senders;         -- must be >= 2
```

### 2. Create the publication

Run once as a superuser or a user with `REPLICATION` privilege:

```sql
CREATE PUBLICATION com0_pub FOR TABLE
  public.messages,
  public.conversations,
  public.contacts,
  public.invoices,
  public.usage_records,
  public.audit_logs,
  public.subscriptions,
  public.webhooks;
```

To verify:
```sql
SELECT * FROM pg_publication;
SELECT * FROM pg_publication_tables WHERE pubname = 'com0_pub';
```

### 3. Kafka topics

The connector auto-creates the internal topics listed below if
`auto.create.topics.enable=true` on the broker (default). If not, create them
manually before starting:

```
__debezium.configs.com0        (compact, RF=1)
__debezium.offsets.com0        (compact, RF=1)
__debezium.status.com0         (compact, RF=1)
__debezium.schema_history.com0 (compact, RF=1)
```

### 4. Kafka network

The Docker Compose uses an **external** Docker network named `com0_kafka`.
Create it if it does not already exist:

```bash
docker network create com0_kafka
```

---

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `KAFKA_BROKERS` | `kafka:9092` | Bootstrap servers for Kafka Connect and the connector |
| `KAFKA_NETWORK` | `com0_kafka` | External Docker network to join |
| `POSTGRES_HOST` | `postgres` | Postgres hostname |
| `POSTGRES_USER` | `com0` | Replication-capable database user |
| `POSTGRES_PASSWORD` | `com0` | Password for the above user |
| `POSTGRES_DB` | `com0` | Target database name |

---

## Starting Debezium

```bash
# First time
docker compose up -d

# The register-connector service runs once, POSTs the JSON config, and exits.
# Check that the connector was accepted:
curl -s http://localhost:8083/connectors | jq .
# Expected: ["com0-postgres-cdc"]
```

---

## Monitoring consumer lag

### Via Kafka Connect REST API

```bash
# Connector status
curl -s http://localhost:8083/connectors/com0-postgres-cdc/status | jq .

# Task details (shows worker, state, trace on failure)
curl -s http://localhost:8083/connectors/com0-postgres-cdc/status \
  | jq '.tasks[] | {id: .id, state: .state, trace: .trace}'
```

### Via kafka-consumer-groups

```bash
# Consumer group used by Kafka Connect for offsets
kafka-consumer-groups.sh \
  --bootstrap-server kafka:9092 \
  --group com0-debezium-group \
  --describe
```

Look for `LAG` > 0 on the internal `__debezium.offsets.com0` partition — that
indicates the connector is behind. For data lag on individual table topics:

```bash
kafka-consumer-groups.sh \
  --bootstrap-server kafka:9092 \
  --group <your-downstream-consumer-group> \
  --describe
```

### Replication slot lag (Postgres side)

```sql
SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)) AS lag
FROM pg_replication_slots
WHERE slot_name = 'debezium_com0';
```

Large `lag` here means Debezium has not flushed its offset to Postgres yet —
WAL files accumulate and can fill the disk. Alert if this exceeds a few GiB.

---

## Stopping & cleanup

```bash
# Stop without removing the connector registration
docker compose stop debezium

# Full teardown (connector registration is lost; re-run register-connector on next up)
docker compose down

# Drop the replication slot from Postgres if you no longer need CDC
SELECT pg_drop_replication_slot('debezium_com0');
```
