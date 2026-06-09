// WebRTC hooks — TURN credentials + Socket.IO signaling against the SFU.
//
// Two surfaces:
//
//   • ``useTurnCredentials()`` — fetches a fresh time-limited TURN
//     credential pair from the SFU. Returns ``iceServers`` ready to drop
//     into ``new RTCPeerConnection({ iceServers })``. Refreshes 30s
//     before expiry.
//
//   • ``useSfuRoom({ roomId, jwt })`` — opens the Socket.IO connection
//     to ``/rtc`` and exposes ``join``, ``produce``, ``consume``, ``leave``
//     plus an ``onEvent`` subscription for peer-joined / peer-left /
//     new-producer. The mediasoup-client wiring is intentionally
//     external (each call surface — softphone, group video, screenshare
//     — instantiates its own Device).

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

// ---------- TURN credentials ----------------------------------------------

export interface IceServer {
  urls: string;
  username: string;
  credential: string;
}

export interface TurnCredential {
  username: string;
  password: string;
  ttlSeconds: number;
  iceServers: IceServer[];
}

export function useTurnCredentials(userId: string | undefined, ttlSeconds = 3600) {
  return useQuery<TurnCredential>({
    queryKey: ['turn-credentials', userId, ttlSeconds],
    enabled: Boolean(userId),
    // Refetch 30s before expiry so we never hand a peer-connection a
    // stale credential mid-call.
    staleTime: (ttlSeconds - 30) * 1000,
    refetchInterval: (ttlSeconds - 30) * 1000,
    queryFn: () =>
      api<TurnCredential>({
        method: 'POST',
        path: '/rtc/v1/turn/credentials',
        body: { userId, ttlSeconds },
      }),
  });
}

// ---------- Socket.IO signaling -------------------------------------------

export type SignalEvent =
  | { type: 'peer-joined'; peerId: string }
  | { type: 'peer-left'; peerId: string }
  | { type: 'producer-closed'; producerId: string }
  | { type: 'new-producer'; peerId: string; producerId: string; kind: 'audio' | 'video' };

interface UseSfuRoomOpts {
  roomId: string | undefined;
  jwt: string | undefined;
  // Path to the SFU's Socket.IO endpoint — defaults to the public proxy
  // at /rtc on the same host as the dashboard.
  sfuOrigin?: string;
}

interface SfuRoomHandle {
  connected: boolean;
  joined: boolean;
  peerId: string | null;
  rtpCapabilities: unknown | null;
  emit: <T = unknown>(event: string, payload: unknown) => Promise<T>;
  subscribe: (cb: (e: SignalEvent) => void) => () => void;
  leave: () => void;
}

export function useSfuRoom(opts: UseSfuRoomOpts): SfuRoomHandle {
  const { roomId, jwt, sfuOrigin } = opts;
  const [connected, setConnected] = useState(false);
  const [joined, setJoined] = useState(false);
  const [peerId, setPeerId] = useState<string | null>(null);
  const [rtpCapabilities, setRtpCapabilities] = useState<unknown | null>(null);

  // ``socket`` is intentionally a ref — re-renders shouldn't tear it down.
  type SocketLike = {
    on: (evt: string, fn: (...args: unknown[]) => void) => void;
    off: (evt: string, fn?: (...args: unknown[]) => void) => void;
    emit: (evt: string, payload: unknown, cb: (resp: unknown) => void) => void;
    disconnect: () => void;
    connected: boolean;
  };
  const socketRef = useRef<SocketLike | null>(null);
  const listenersRef = useRef<Set<(e: SignalEvent) => void>>(new Set());

  // Dynamically import socket.io-client so server-side rendering doesn't
  // pull in a WebSocket polyfill it can't use.
  useEffect(() => {
    if (!roomId || !jwt) return;
    let disposed = false;
    let s: SocketLike | null = null;
    const origin = sfuOrigin ?? '';

    (async () => {
      const { io } = await import('socket.io-client');
      if (disposed) return;
      s = io(`${origin}/rtc`, {
        transports: ['websocket'],
        path: '/rtc',
      }) as unknown as SocketLike;
      socketRef.current = s;
      s.on('connect', () => {
        setConnected(true);
        // Auto-join on connect.
        s!.emit('join', { roomId, jwt }, (resp: unknown) => {
          const r = resp as { ok: boolean; peerId?: string; rtpCapabilities?: unknown; error?: string };
          if (r.ok) {
            setJoined(true);
            setPeerId(r.peerId ?? null);
            setRtpCapabilities(r.rtpCapabilities ?? null);
          } else {
            // Surface as an event so caller hooks can show a toast.
            console.error('SFU join failed', r.error);
          }
        });
      });
      s.on('disconnect', () => {
        setConnected(false);
        setJoined(false);
      });
      const fanout = (e: SignalEvent) => {
        listenersRef.current.forEach((cb) => cb(e));
      };
      s.on('peer-joined', (payload: unknown) =>
        fanout({ type: 'peer-joined', peerId: (payload as { peerId: string }).peerId }),
      );
      s.on('peer-left', (payload: unknown) =>
        fanout({ type: 'peer-left', peerId: (payload as { peerId: string }).peerId }),
      );
      s.on('new-producer', (payload: unknown) => {
        const p = payload as { peerId: string; producerId: string; kind: 'audio' | 'video' };
        fanout({ type: 'new-producer', peerId: p.peerId, producerId: p.producerId, kind: p.kind });
      });
      s.on('producer-closed', (payload: unknown) => {
        const p = payload as { producerId: string };
        fanout({ type: 'producer-closed', producerId: p.producerId });
      });
    })();

    return () => {
      disposed = true;
      if (s) {
        try {
          s.disconnect();
        } catch {
          /* ignore */
        }
      }
      socketRef.current = null;
      setConnected(false);
      setJoined(false);
      setPeerId(null);
    };
  }, [roomId, jwt, sfuOrigin]);

  const emit = useCallback(
    <T,>(event: string, payload: unknown) =>
      new Promise<T>((resolve, reject) => {
        const s = socketRef.current;
        if (!s) return reject(new Error('socket not connected'));
        s.emit(event, payload, (resp: unknown) => {
          const r = resp as { ok: boolean; error?: string } & Record<string, unknown>;
          if (r.ok) resolve(r as unknown as T);
          else reject(new Error(r.error ?? 'sfu error'));
        });
      }),
    [],
  );

  const subscribe = useCallback((cb: (e: SignalEvent) => void) => {
    listenersRef.current.add(cb);
    return () => {
      listenersRef.current.delete(cb);
    };
  }, []);

  const leave = useCallback(() => {
    const s = socketRef.current;
    if (!s) return;
    s.emit('leave', {}, () => {
      try {
        s.disconnect();
      } catch {
        /* ignore */
      }
    });
  }, []);

  return useMemo<SfuRoomHandle>(
    () => ({ connected, joined, peerId, rtpCapabilities, emit, subscribe, leave }),
    [connected, joined, peerId, rtpCapabilities, emit, subscribe, leave],
  );
}
