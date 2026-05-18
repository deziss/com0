# Centrifugo — high-fanout pub/sub for status + dashboard live updates

Plan §4.7 splits realtime work between three systems by role. Centrifugo
owns the **status page** + **dashboard live counters** + **internal
metrics stream** — high-fanout pub/sub where presence and history
matter but the per-connection state is small.

Not handled here:
- Per-conversation chat (realtime-hub, Socket.IO).
- Row-level sync from Postgres (Supabase Realtime).
- WebRTC signaling (realtime-hub).

## Channels

| Namespace | Direction | Auth | What flows |
|-----------|-----------|------|------------|
| `status:incident.*` | publish: server · subscribe: anyone | none | public incident updates |
| `dashboard:tenant.<id>.*` | publish: server · subscribe: JWT | tenant-scoped JWT signed by control plane | live message counters, toasts, queue depth |
| `metrics:*` | publish: services · subscribe: ops dashboard | API key | internal SLO + cost dashboards |

## Auth

The control plane mints a Centrifugo client JWT in `auth/centrifugo.ts`
with `channel` claims scoping the subscriber to their tenant's
namespace. JWTs expire every 10 minutes; the dashboard refreshes via
`useCentrifugoToken()` (TanStack mutation backed by a 15s stale time).

## Local dev

```bash
docker run --rm -p 8000:8000 \
  -v $PWD/deploy/centrifugo/config.json:/centrifugo/config.json \
  centrifugo/centrifugo:v5 centrifugo --config /centrifugo/config.json
```

The dev docker-compose wires this in by default.

## Production

- HMAC secret + API key sourced from Vault / AWS Secrets Manager.
- Redis engine pointed at the regional Redis Streams cluster.
- Allowed origins narrowed to `*.com0.dev` + tenant white-label hosts.
- Centrifugo deployed as a 3-replica StatefulSet behind a regional ALB
  with sticky cookies; horizontal scaling handled by Redis Streams.
