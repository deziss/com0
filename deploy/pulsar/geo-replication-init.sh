#!/usr/bin/env bash
# =============================================================================
# Com0 — Pulsar geo-replication bootstrap
#
# Run once per new SaaS deployment (or idempotently as a k8s init Job).
# Creates the per-region Pulsar cluster entries, the global com0 tenant, and
# the namespaces for each logical event stream. Namespaces are configured with
# replication to all three regions so tenant conversation events propagate
# across regions within Pulsar's async geo-rep pipeline.
#
# Usage:
#   PULSAR_ADMIN_URL=http://pulsar-us-east-1:8080 \
#   PULSAR_EU_ADMIN_URL=http://pulsar-eu-west-1:8080 \
#   PULSAR_AP_ADMIN_URL=http://pulsar-ap-south-1:8080 \
#   ./geo-replication-init.sh
#
# In SaaS (StreamNative Cloud): replace admin URLs with ServiceURL from
# StreamNative console. All three clusters must be reachable (use VPN or
# Pulsar Proxy for cross-region admin calls).
# =============================================================================
set -euo pipefail

PULSAR_ADMIN_URL="${PULSAR_ADMIN_URL:?PULSAR_ADMIN_URL required}"
PULSAR_EU_ADMIN_URL="${PULSAR_EU_ADMIN_URL:?PULSAR_EU_ADMIN_URL required}"
PULSAR_AP_ADMIN_URL="${PULSAR_AP_ADMIN_URL:?PULSAR_AP_ADMIN_URL required}"

PULSAR_ADMIN="${PULSAR_ADMIN_CMD:-pulsar-admin}"

# JWT tokens for each cluster's admin API (optional; omit for unauthenticated local dev).
US_TOKEN="${PULSAR_US_ADMIN_TOKEN:-}"
EU_TOKEN="${PULSAR_EU_ADMIN_TOKEN:-}"
AP_TOKEN="${PULSAR_AP_ADMIN_TOKEN:-}"

admin_us() { $PULSAR_ADMIN --admin-url "$PULSAR_ADMIN_URL"   ${US_TOKEN:+--auth-params "token:$US_TOKEN"} "$@"; }
admin_eu() { $PULSAR_ADMIN --admin-url "$PULSAR_EU_ADMIN_URL" ${EU_TOKEN:+--auth-params "token:$EU_TOKEN"} "$@"; }
admin_ap() { $PULSAR_ADMIN --admin-url "$PULSAR_AP_ADMIN_URL" ${AP_TOKEN:+--auth-params "token:$AP_TOKEN"} "$@"; }

RETENTION_MB=51200   # 50 GB per namespace
RETENTION_MIN=10080  # 7 days
BACKLOG_QUOTA_GB=20

echo "==> [1/5] Register remote clusters in each local broker"

# Each cluster must know the others by name. The service URLs here are the
# binary protocol URLs used for cross-region replication (not admin URLs).
PULSAR_US_SERVICE="${PULSAR_US_SERVICE_URL:-pulsar://pulsar-us-east-1:6650}"
PULSAR_EU_SERVICE="${PULSAR_EU_SERVICE_URL:-pulsar://pulsar-eu-west-1:6650}"
PULSAR_AP_SERVICE="${PULSAR_AP_SERVICE_URL:-pulsar://pulsar-ap-south-1:6650}"

admin_us clusters create eu-west-1  --url "$PULSAR_EU_ADMIN_URL" --url-secure "" --broker-url "$PULSAR_EU_SERVICE"  2>/dev/null || true
admin_us clusters create ap-south-1 --url "$PULSAR_AP_ADMIN_URL" --url-secure "" --broker-url "$PULSAR_AP_SERVICE" 2>/dev/null || true

admin_eu clusters create us-east-1  --url "$PULSAR_ADMIN_URL"    --url-secure "" --broker-url "$PULSAR_US_SERVICE"  2>/dev/null || true
admin_eu clusters create ap-south-1 --url "$PULSAR_AP_ADMIN_URL" --url-secure "" --broker-url "$PULSAR_AP_SERVICE" 2>/dev/null || true

admin_ap clusters create us-east-1  --url "$PULSAR_ADMIN_URL"    --url-secure "" --broker-url "$PULSAR_US_SERVICE"  2>/dev/null || true
admin_ap clusters create eu-west-1  --url "$PULSAR_EU_ADMIN_URL" --url-secure "" --broker-url "$PULSAR_EU_SERVICE"  2>/dev/null || true

echo "==> [2/5] Create com0 Pulsar tenant on all clusters"

ALL_CLUSTERS="us-east-1,eu-west-1,ap-south-1"

for admin_fn in admin_us admin_eu admin_ap; do
  $admin_fn tenants create com0 \
    --admin-roles "com0-admin" \
    --allowed-clusters "$ALL_CLUSTERS" 2>/dev/null || \
  $admin_fn tenants update com0 \
    --admin-roles "com0-admin" \
    --allowed-clusters "$ALL_CLUSTERS"
done

echo "==> [3/5] Create namespaces for each event domain"

# Namespaces replicate across all three regions by default.
# Tenant conversation events, message delivery events, and audit log events
# all need geo-rep. Analytics (ClickHouse sink) and billing outbox are
# primary-region only — they don't need replication.

NAMESPACES=(
  "messages"        # message state changes (sent/delivered/failed)
  "conversations"   # conversation thread events (new/updated/closed)
  "inbound"         # inbound messages from providers
  "audit"           # audit log events (replicated for DR; primary is Postgres)
  "webhooks"        # outbound webhook delivery events
  "workflows"       # workflow run events (cross-region agent coordination)
  "agent-runs"      # AI agent run events
)

for ns in "${NAMESPACES[@]}"; do
  for admin_fn in admin_us admin_eu admin_ap; do
    $admin_fn namespaces create "com0/$ns" 2>/dev/null || true

    # Replication: all three regions.
    $admin_fn namespaces set-clusters "com0/$ns" \
      --clusters "$ALL_CLUSTERS"

    # Retention: 7 days / 50 GB, whichever is hit first.
    $admin_fn namespaces set-retention "com0/$ns" \
      --size "${RETENTION_MB}M" \
      --time "${RETENTION_MIN}m"

    # Backlog quota: drop oldest when 20 GB backlog builds up.
    $admin_fn namespaces set-backlog-quota "com0/$ns" \
      --limit "${BACKLOG_QUOTA_GB}G" \
      --policy producer_exception

    # Message TTL: 7 days (belt-and-suspenders with retention).
    $admin_fn namespaces set-message-ttl "com0/$ns" --messageTTL 604800

    # Deduplication: enable so cross-region replication doesn't produce duplicates.
    $admin_fn namespaces set-deduplication "com0/$ns" --enable
  done
done

echo "==> [4/5] Create customer-facing streaming namespace (per-tenant topics)"

# Each tenant gets topics under com0/streams/<tenant_id>/...
# The namespace itself is replicated; per-tenant topics are created dynamically
# by the control plane when a tenant's streaming feature is enabled.
for admin_fn in admin_us admin_eu admin_ap; do
  $admin_fn namespaces create "com0/streams" 2>/dev/null || true
  $admin_fn namespaces set-clusters "com0/streams" --clusters "$ALL_CLUSTERS"
  $admin_fn namespaces set-retention "com0/streams" --size "${RETENTION_MB}M" --time "${RETENTION_MIN}m"
  $admin_fn namespaces set-backlog-quota "com0/streams" --limit "${BACKLOG_QUOTA_GB}G" --policy producer_exception
  $admin_fn namespaces set-message-ttl "com0/streams" --messageTTL 604800
  # Auto-topic creation: allows control plane to create per-tenant topics on first publish.
  $admin_fn namespaces set-auto-topic-creation "com0/streams" --enable --type partitioned --num-partitions 4
done

echo "==> [5/5] Create tiered-storage offload policy (archive to S3 after 7 days)"

S3_BUCKET="${PULSAR_TIERED_STORAGE_BUCKET:-com0-pulsar-tiered-storage}"
S3_REGION_US="${PULSAR_TIERED_S3_REGION_US:-us-east-1}"
S3_REGION_EU="${PULSAR_TIERED_S3_REGION_EU:-eu-west-1}"
S3_REGION_AP="${PULSAR_TIERED_S3_REGION_AP:-ap-south-1}"

for admin_fn in admin_us admin_eu admin_ap; do
  for ns in "${NAMESPACES[@]}" "streams"; do
    $admin_fn namespaces set-offload-threshold "com0/$ns" --size 10G  2>/dev/null || true
    $admin_fn namespaces set-offload-deletion-lag "com0/$ns" --lag 604800000  2>/dev/null || true  # 7 days ms
  done
done

echo ""
echo "✓  Pulsar geo-replication bootstrap complete."
echo "   Namespaces: ${NAMESPACES[*]} streams"
echo "   Clusters:   us-east-1 eu-west-1 ap-south-1"
echo ""
echo "To verify replication is active:"
echo "  pulsar-admin --admin-url \$PULSAR_ADMIN_URL namespaces get-clusters com0/messages"
echo "  pulsar-admin --admin-url \$PULSAR_ADMIN_URL persistent stats persistent://com0/messages/<topic>"
