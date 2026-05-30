-- WebRTC signaling backend.
--
-- The realtime hub handles the actual transport (WebSocket + STUN/TURN);
-- this module owns the *control-plane* state behind in-app voice/video:
-- room registry, participant lifecycle, ICE candidate exchange records
-- (kept short for debug — replay is not the goal), call recordings
-- pointer, and DTMF/control-channel events.
--
-- Most rows are short-lived. The sweep worker drops `closed` rooms +
-- their participants after 24h; recordings live in voice-recording.

CREATE TABLE IF NOT EXISTS webrtc_rooms (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- Optional conversation correlation — drives "this call is part of
    -- conversation thread X" in the inbox.
    conversation_id UUID,
    -- 'PSTN_BRIDGE' = PSTN call legs joined into the WebRTC SFU;
    -- 'P2P'        = strict peer-to-peer (no SFU);
    -- 'SFU'        = mediasoup SFU with N participants;
    -- 'BROADCAST'  = one publisher, many viewers.
    kind            TEXT NOT NULL CHECK (kind IN ('PSTN_BRIDGE','P2P','SFU','BROADCAST')),
    -- 'LOBBY' (created, waiting for first join) | 'ACTIVE' | 'CLOSED'.
    state           TEXT NOT NULL DEFAULT 'LOBBY'
        CHECK (state IN ('LOBBY','ACTIVE','CLOSED')),
    -- Max simultaneous participants. NULL = no hard cap; the SFU still
    -- has its own quota.
    max_participants INTEGER,
    -- Optional auth: a shared room secret hash — late joiners must
    -- present it. NULL = open to invited tenants.
    join_secret_hash TEXT,
    -- Set when the call ends.
    closed_reason   TEXT,
    -- Recording id from voice-recording when active.
    recording_id    UUID,
    sfu_node        TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at      TIMESTAMPTZ,
    ended_at        TIMESTAMPTZ,
    created_by      UUID
);

CREATE INDEX IF NOT EXISTS webrtc_rooms_tenant_idx
    ON webrtc_rooms (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS webrtc_rooms_state_idx
    ON webrtc_rooms (state) WHERE state <> 'CLOSED';

CREATE TABLE IF NOT EXISTS webrtc_participants (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_id         UUID NOT NULL REFERENCES webrtc_rooms(id) ON DELETE CASCADE,
    -- 'USER' | 'CONTACT' | 'AGENT' | 'PSTN_LEG' (a phone caller).
    actor_kind      TEXT NOT NULL CHECK (actor_kind IN ('USER','CONTACT','AGENT','PSTN_LEG')),
    actor_id        UUID,
    display_name    TEXT,
    -- 'PUBLISHER','SUBSCRIBER','BOTH'.
    role            TEXT NOT NULL DEFAULT 'BOTH'
        CHECK (role IN ('PUBLISHER','SUBSCRIBER','BOTH')),
    -- 'JOINING','CONNECTED','RECONNECTING','LEFT','KICKED'.
    state           TEXT NOT NULL DEFAULT 'JOINING'
        CHECK (state IN ('JOINING','CONNECTED','RECONNECTING','LEFT','KICKED')),
    -- ICE/SDP debug; capped + short-lived (sweep drops after 30 min).
    last_ice_at     TIMESTAMPTZ,
    media_quality   JSONB,
    joined_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    left_at         TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS webrtc_participants_room_idx
    ON webrtc_participants (room_id, joined_at);
CREATE INDEX IF NOT EXISTS webrtc_participants_actor_idx
    ON webrtc_participants (actor_id, joined_at DESC) WHERE actor_id IS NOT NULL;

-- Control-channel events: chat, hand-raise, mute, screen-share toggles.
CREATE TABLE IF NOT EXISTS webrtc_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_id         UUID NOT NULL REFERENCES webrtc_rooms(id) ON DELETE CASCADE,
    participant_id  UUID REFERENCES webrtc_participants(id) ON DELETE SET NULL,
    -- 'CHAT','RAISE_HAND','LOWER_HAND','MUTE','UNMUTE','SCREEN_ON',
    -- 'SCREEN_OFF','DTMF','RECORDING_ON','RECORDING_OFF','TRANSFER'.
    kind            TEXT NOT NULL,
    payload         JSONB,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS webrtc_events_room_idx
    ON webrtc_events (room_id, occurred_at);
