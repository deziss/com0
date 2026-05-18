#!/usr/bin/env bash
set -euo pipefail

REGISTRY_URL="${REGISTRY_URL:-http://localhost:8081}"
DIR="$(cd "$(dirname "$0")" && pwd)"

register() {
  local subject="$1"
  local file="$2"
  local schema
  schema=$(jq -Rs '.' "$file")
  echo "Registering $subject from $file..."
  response=$(curl -sf -X POST \
    -H "Content-Type: application/vnd.schemaregistry.v1+json" \
    --data "{\"schema\": $schema}" \
    "${REGISTRY_URL}/subjects/${subject}/versions")
  echo "  → schema id: $(echo "$response" | jq '.id')"
}

register "com0.events.message.v1-value" "$DIR/message-event.avsc"

echo "Schema registration complete."
