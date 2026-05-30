// WebRTC signaling backend (control-plane side).
//
// The realtime hub owns transport (WebSocket fanout, STUN/TURN, the
// mediasoup SFU). This service owns the *durable* control-plane state:
// room registry, participant lifecycle, control-channel events, and
// the recording cross-link.
//
// What we store and what we don't:
//   • Stored: room + participant rows, control events (chat / hand-raise
//     / mute / DTMF), media-quality snapshots.
//   • NOT stored: actual SDP, ICE candidates, RTP. Those flow through
//     the realtime hub directly — persisting them per-call would balloon
//     the audit log.
//
// Room kinds map directly to SFU routing:
//   PSTN_BRIDGE — voice-sessions bridges PSTN legs into the SFU
//   P2P         — no SFU; for two-party calls where peer-to-peer fits
//   SFU         — multi-party room via mediasoup
//   BROADCAST   — one publisher, fanout to N subscribers
//
// Sweep: closed rooms older than 24h are dropped along with their
// participant + event rows. Recordings stay (voice-recording owns them).

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type RoomKind = 'PSTN_BRIDGE' | 'P2P' | 'SFU' | 'BROADCAST';
export type RoomState = 'LOBBY' | 'ACTIVE' | 'CLOSED';
export type ParticipantKind = 'USER' | 'CONTACT' | 'AGENT' | 'PSTN_LEG';
export type ParticipantRole = 'PUBLISHER' | 'SUBSCRIBER' | 'BOTH';
export type ParticipantState = 'JOINING' | 'CONNECTED' | 'RECONNECTING' | 'LEFT' | 'KICKED';
export type EventKind =
  | 'CHAT'
  | 'RAISE_HAND'
  | 'LOWER_HAND'
  | 'MUTE'
  | 'UNMUTE'
  | 'SCREEN_ON'
  | 'SCREEN_OFF'
  | 'DTMF'
  | 'RECORDING_ON'
  | 'RECORDING_OFF'
  | 'TRANSFER';

export interface Room {
  id: string;
  tenantId: string;
  projectId: string;
  conversationId: string | null;
  kind: RoomKind;
  state: RoomState;
  maxParticipants: number | null;
  closedReason: string | null;
  recordingId: string | null;
  sfuNode: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  createdBy: string | null;
}

export interface Participant {
  id: string;
  roomId: string;
  actorKind: ParticipantKind;
  actorId: string | null;
  displayName: string | null;
  role: ParticipantRole;
  state: ParticipantState;
  lastIceAt: string | null;
  mediaQuality: Record<string, unknown> | null;
  joinedAt: string;
  leftAt: string | null;
}

export interface RoomEvent {
  id: string;
  roomId: string;
  participantId: string | null;
  kind: string;
  payload: Record<string, unknown> | null;
  occurredAt: string;
}

@Injectable()
export class WebRtcSignalingService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Room lifecycle ---------------------------------------------

  async createRoom(input: {
    tenantId: string;
    projectId: string;
    kind: RoomKind;
    conversationId?: string;
    maxParticipants?: number;
    joinSecret?: string;
    createdBy: string;
  }): Promise<{ room: Room; joinSecret: string | null }> {
    if (input.maxParticipants !== undefined && input.maxParticipants < 2) {
      throw new BadRequestException('maxParticipants must be ≥ 2');
    }
    const id = crypto.randomUUID();
    let secretCleartext: string | null = null;
    let secretHash: string | null = null;
    if (input.joinSecret) {
      secretCleartext = null;             // caller supplied
      secretHash = crypto.createHash('sha256').update(input.joinSecret).digest('hex');
    } else if (input.kind !== 'P2P') {
      // Generate a one-time secret for non-P2P rooms.
      secretCleartext = crypto.randomBytes(16).toString('base64url');
      secretHash = crypto.createHash('sha256').update(secretCleartext).digest('hex');
    }
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO webrtc_rooms
         (id, tenant_id, project_id, conversation_id, kind, max_participants,
          join_secret_hash, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8::uuid)`,
      id,
      input.tenantId,
      input.projectId,
      input.conversationId ?? null,
      input.kind,
      input.maxParticipants ?? null,
      secretHash,
      input.createdBy,
    );
    const room = (await this.getRoom(id))!;
    return { room, joinSecret: secretCleartext };
  }

  async assignSfuNode(input: { roomId: string; sfuNode: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE webrtc_rooms SET sfu_node = $2 WHERE id = $1::uuid`,
      input.roomId,
      input.sfuNode,
    );
  }

  async closeRoom(input: { roomId: string; reason: string }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE webrtc_rooms
       SET state = 'CLOSED', ended_at = now(), closed_reason = $2
       WHERE id = $1::uuid AND state <> 'CLOSED'`,
      input.roomId,
      input.reason.slice(0, 500),
    );
    if (result === 0) throw new NotFoundException('room not found or already closed');
    // Mark all still-present participants as LEFT.
    await this.prisma.$executeRawUnsafe(
      `UPDATE webrtc_participants
       SET state = 'LEFT', left_at = COALESCE(left_at, now())
       WHERE room_id = $1::uuid AND state IN ('JOINING','CONNECTED','RECONNECTING')`,
      input.roomId,
    );
  }

  // ---------- Participants ------------------------------------------------

  async join(input: {
    roomId: string;
    actorKind: ParticipantKind;
    actorId?: string;
    displayName?: string;
    role?: ParticipantRole;
    joinSecret?: string;
  }): Promise<Participant> {
    const [room] = await this.prisma.$queryRawUnsafe<{
      state: RoomState;
      max_participants: number | null;
      join_secret_hash: string | null;
    }[]>(
      `SELECT state, max_participants, join_secret_hash
       FROM webrtc_rooms WHERE id = $1::uuid`,
      input.roomId,
    );
    if (!room) throw new NotFoundException('room not found');
    if (room.state === 'CLOSED') throw new ConflictException('room is closed');
    if (room.join_secret_hash) {
      if (!input.joinSecret) throw new BadRequestException('joinSecret required');
      const presented = crypto.createHash('sha256').update(input.joinSecret).digest('hex');
      if (presented !== room.join_secret_hash) {
        throw new BadRequestException('joinSecret mismatch');
      }
    }
    if (room.max_participants !== null) {
      const [count] = await this.prisma.$queryRawUnsafe<{ c: bigint }[]>(
        `SELECT COUNT(*)::bigint AS c FROM webrtc_participants
         WHERE room_id = $1::uuid AND state IN ('JOINING','CONNECTED','RECONNECTING')`,
        input.roomId,
      );
      if (Number(count.c) >= room.max_participants) {
        throw new ConflictException('room is full');
      }
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO webrtc_participants
         (id, room_id, actor_kind, actor_id, display_name, role)
       VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5, COALESCE($6, 'BOTH'))`,
      id,
      input.roomId,
      input.actorKind,
      input.actorId ?? null,
      input.displayName ?? null,
      input.role,
    );
    // Flip LOBBY → ACTIVE on first JOINING participant.
    await this.prisma.$executeRawUnsafe(
      `UPDATE webrtc_rooms
       SET state = 'ACTIVE', started_at = COALESCE(started_at, now())
       WHERE id = $1::uuid AND state = 'LOBBY'`,
      input.roomId,
    );
    return (await this.getParticipant(id))!;
  }

  async setParticipantState(input: {
    participantId: string;
    state: ParticipantState;
    mediaQuality?: Record<string, unknown>;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE webrtc_participants
       SET state = $2,
           last_ice_at = CASE WHEN $2 IN ('CONNECTED','RECONNECTING') THEN now() ELSE last_ice_at END,
           media_quality = COALESCE($3::jsonb, media_quality),
           left_at = CASE WHEN $2 IN ('LEFT','KICKED') THEN now() ELSE left_at END
       WHERE id = $1::uuid`,
      input.participantId,
      input.state,
      input.mediaQuality ? JSON.stringify(input.mediaQuality) : null,
    );
  }

  // ---------- Events ------------------------------------------------------

  async recordEvent(input: {
    roomId: string;
    participantId?: string;
    kind: EventKind;
    payload?: Record<string, unknown>;
  }): Promise<RoomEvent> {
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO webrtc_events (id, room_id, participant_id, kind, payload)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb)`,
      id,
      input.roomId,
      input.participantId ?? null,
      input.kind,
      input.payload ? JSON.stringify(input.payload) : null,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawEvent[]>(
      `SELECT * FROM webrtc_events WHERE id = $1::uuid`,
      id,
    );
    return toEvent(row);
  }

  async attachRecording(input: { roomId: string; recordingId: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE webrtc_rooms SET recording_id = $2::uuid WHERE id = $1::uuid`,
      input.roomId,
      input.recordingId,
    );
  }

  // ---------- Read --------------------------------------------------------

  async getRoom(id: string): Promise<Room | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawRoom[]>(
      `SELECT * FROM webrtc_rooms WHERE id = $1::uuid`,
      id,
    );
    return row ? toRoom(row) : null;
  }

  async getParticipant(id: string): Promise<Participant | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawParticipant[]>(
      `SELECT * FROM webrtc_participants WHERE id = $1::uuid`,
      id,
    );
    return row ? toParticipant(row) : null;
  }

  async listParticipants(roomId: string): Promise<Participant[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawParticipant[]>(
      `SELECT * FROM webrtc_participants
       WHERE room_id = $1::uuid
       ORDER BY joined_at ASC`,
      roomId,
    );
    return rows.map(toParticipant);
  }

  async listEvents(input: {
    roomId: string;
    limit?: number;
  }): Promise<RoomEvent[]> {
    const limit = Math.min(input.limit ?? 200, 1000);
    const rows = await this.prisma.$queryRawUnsafe<RawEvent[]>(
      `SELECT * FROM webrtc_events
       WHERE room_id = $1::uuid
       ORDER BY occurred_at DESC
       LIMIT $2`,
      input.roomId,
      limit,
    );
    return rows.map(toEvent);
  }

  async listRoomsForTenant(input: {
    tenantId: string;
    activeOnly?: boolean;
    limit?: number;
  }): Promise<Room[]> {
    const limit = Math.min(input.limit ?? 100, 500);
    const activeFilter = input.activeOnly ? `AND state <> 'CLOSED'` : '';
    const rows = await this.prisma.$queryRawUnsafe<RawRoom[]>(
      `SELECT * FROM webrtc_rooms
       WHERE tenant_id = $1::uuid
         ${activeFilter}
       ORDER BY created_at DESC
       LIMIT $2`,
      input.tenantId,
      limit,
    );
    return rows.map(toRoom);
  }

  // ---------- Sweep -------------------------------------------------------

  async sweepClosed(): Promise<{ rooms: number }> {
    const dropped = await this.prisma.$executeRawUnsafe(
      `DELETE FROM webrtc_rooms
       WHERE state = 'CLOSED' AND ended_at < now() - INTERVAL '24 hours'`,
    );
    return { rooms: dropped };
  }
}

interface RawRoom {
  id: string;
  tenant_id: string;
  project_id: string;
  conversation_id: string | null;
  kind: RoomKind;
  state: RoomState;
  max_participants: number | null;
  join_secret_hash: string | null;
  closed_reason: string | null;
  recording_id: string | null;
  sfu_node: string | null;
  created_at: Date;
  started_at: Date | null;
  ended_at: Date | null;
  created_by: string | null;
}

interface RawParticipant {
  id: string;
  room_id: string;
  actor_kind: ParticipantKind;
  actor_id: string | null;
  display_name: string | null;
  role: ParticipantRole;
  state: ParticipantState;
  last_ice_at: Date | null;
  media_quality: Record<string, unknown> | null;
  joined_at: Date;
  left_at: Date | null;
}

interface RawEvent {
  id: string;
  room_id: string;
  participant_id: string | null;
  kind: string;
  payload: Record<string, unknown> | null;
  occurred_at: Date;
}

function toRoom(r: RawRoom): Room {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    conversationId: r.conversation_id,
    kind: r.kind,
    state: r.state,
    maxParticipants: r.max_participants,
    closedReason: r.closed_reason,
    recordingId: r.recording_id,
    sfuNode: r.sfu_node,
    createdAt: r.created_at.toISOString(),
    startedAt: r.started_at?.toISOString() ?? null,
    endedAt: r.ended_at?.toISOString() ?? null,
    createdBy: r.created_by,
  };
}

function toParticipant(r: RawParticipant): Participant {
  return {
    id: r.id,
    roomId: r.room_id,
    actorKind: r.actor_kind,
    actorId: r.actor_id,
    displayName: r.display_name,
    role: r.role,
    state: r.state,
    lastIceAt: r.last_ice_at?.toISOString() ?? null,
    mediaQuality: r.media_quality,
    joinedAt: r.joined_at.toISOString(),
    leftAt: r.left_at?.toISOString() ?? null,
  };
}

function toEvent(r: RawEvent): RoomEvent {
  return {
    id: r.id,
    roomId: r.room_id,
    participantId: r.participant_id,
    kind: r.kind,
    payload: r.payload,
    occurredAt: r.occurred_at.toISOString(),
  };
}
