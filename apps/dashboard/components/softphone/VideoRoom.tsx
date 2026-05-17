// Video room.
//
// Multi-party WebRTC video via the SFU. We compose three hooks:
//
//   • ``useTurnCredentials``  — fresh ICE servers (handle expiry)
//   • ``useSfuRoom``          — Socket.IO signaling against mediasoup
//   • mediasoup-client Device — created locally; routes producers and
//                                consumers through the Socket.IO emit
//                                interface ``useSfuRoom`` exposes.
//
// The local preview tile shows the operator's camera; remote tiles
// stream every other peer's camera + screenshare. Mute / camera / hangup
// controls live in the footer.

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Mic, MicOff, Phone, PhoneOff, Video, VideoOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useSfuRoom, useTurnCredentials } from '@/lib/hooks/use-rtc';
import { cn } from '@/lib/utils';

interface Props {
  roomId: string;
  jwt: string;
  userId: string;
  onLeave?: () => void;
  className?: string;
}

interface RemoteTile {
  peerId: string;
  stream: MediaStream;
}

/**
 * mediasoup-client's Device + Transport types are imported lazily so SSR
 * doesn't pull WebRTC globals into the server bundle. We type them
 * loosely here to keep the import surface minimal; the runtime methods
 * we call are stable across mediasoup-client major versions.
 */
type Device = {
  load: (opts: { routerRtpCapabilities: unknown }) => Promise<void>;
  rtpCapabilities: unknown;
  canProduce: (kind: 'audio' | 'video') => boolean;
  createSendTransport: (params: unknown) => SendTransport;
  createRecvTransport: (params: unknown) => RecvTransport;
};
type SendTransport = {
  id: string;
  on: (evt: string, fn: (...args: unknown[]) => void) => void;
  produce: (opts: unknown) => Promise<{ id: string }>;
  close: () => void;
};
type RecvTransport = {
  id: string;
  on: (evt: string, fn: (...args: unknown[]) => void) => void;
  consume: (opts: unknown) => Promise<{ id: string; track: MediaStreamTrack; kind: string }>;
  close: () => void;
};

export function VideoRoom({ roomId, jwt, userId, onLeave, className }: Props) {
  const turn = useTurnCredentials(userId);
  const sfu = useSfuRoom({ roomId, jwt });

  const [device, setDevice] = useState<Device | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remotes, setRemotes] = useState<Map<string, RemoteTile>>(new Map());
  const [audioOn, setAudioOn] = useState(true);
  const [videoOn, setVideoOn] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const sendTransportRef = useRef<SendTransport | null>(null);
  const recvTransportRef = useRef<RecvTransport | null>(null);

  // 1. Load mediasoup-client once the SFU has handed us its rtpCapabilities.
  useEffect(() => {
    let cancelled = false;
    if (!sfu.joined || !sfu.rtpCapabilities) return;
    (async () => {
      try {
        // @ts-ignore: type definitions might be missing or loosely typed for lazy load
        const ms = await import('mediasoup-client');
        if (cancelled) return;
        const d = new ms.Device() as unknown as Device;
        await d.load({ routerRtpCapabilities: sfu.rtpCapabilities });
        setDevice(d);
      } catch (e) {
        setError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sfu.joined, sfu.rtpCapabilities]);

  // 2. Once Device is ready, create send + recv transports and start
  //    producing local audio+video.
  useEffect(() => {
    if (!device) return;
    let cancelled = false;
    (async () => {
      try {
        const sendParams = await sfu.emit<{ transportParams: unknown }>('createTransport', {
          direction: 'send',
        });
        const recvParams = await sfu.emit<{ transportParams: unknown }>('createTransport', {
          direction: 'recv',
        });
        if (cancelled) return;
        const send = device.createSendTransport(sendParams.transportParams);
        const recv = device.createRecvTransport(recvParams.transportParams);
        sendTransportRef.current = send;
        recvTransportRef.current = recv;

        // mediasoup-client fires "connect" lazily on first produce/consume.
        // We forward DTLS params back via the signalling socket.
        const onConnect = (transport: { id: string }) =>
          (...args: unknown[]) => {
            const [{ dtlsParameters }, ok, fail] = args as [
              { dtlsParameters: unknown },
              () => void,
              (err: Error) => void,
            ];
            sfu
              .emit('connectTransport', { transportId: transport.id, dtlsParameters })
              .then(() => ok())
              .catch((err) => fail(err as Error));
          };
        send.on('connect', onConnect(send));
        recv.on('connect', onConnect(recv));

        // "produce" → ask the SFU to register a server-side producer and
        // hand us back the id.
        send.on('produce', (...args: unknown[]) => {
          const [{ kind, rtpParameters, appData }, ok, fail] = args as [
            { kind: string; rtpParameters: unknown; appData: unknown },
            (resp: { id: string }) => void,
            (err: Error) => void,
          ];
          sfu
            .emit<{ producerId: string }>('produce', {
              transportId: send.id,
              kind,
              rtpParameters,
              appData,
            })
            .then((r) => ok({ id: r.producerId }))
            .catch((err) => fail(err as Error));
        });

        // Local media. ``getUserMedia`` is unavailable on insecure origins
        // so the dashboard must be served over HTTPS in production.
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: { width: 1280, height: 720 },
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        setLocalStream(stream);
        for (const track of stream.getTracks()) {
          if (device.canProduce(track.kind as 'audio' | 'video')) {
            await send.produce({ track });
          }
        }
      } catch (e) {
        setError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device]);

  // 3. Subscribe to new-producer events to consume remote streams.
  useEffect(() => {
    if (!device || !sfu.subscribe) return;
    const unsub = sfu.subscribe(async (e) => {
      if (e.type === 'peer-left') {
        setRemotes((prev) => {
          const next = new Map(prev);
          next.delete(e.peerId);
          return next;
        });
        return;
      }
      if (e.type !== 'new-producer') return;
      const recv = recvTransportRef.current;
      if (!recv) return;
      try {
        const resp = await sfu.emit<{
          consumerParams: { id: string; producerId: string; kind: string; rtpParameters: unknown };
        }>('consume', {
          producerId: e.producerId,
          rtpCapabilities: device.rtpCapabilities,
          transportId: recv.id,
        });
        const consumer = await recv.consume(resp.consumerParams);
        const stream = new MediaStream([consumer.track]);
        setRemotes((prev) => {
          const next = new Map(prev);
          const existing = next.get(e.peerId);
          if (existing) {
            existing.stream.addTrack(consumer.track);
          } else {
            next.set(e.peerId, { peerId: e.peerId, stream });
          }
          return next;
        });
      } catch (err) {
        console.error('consume failed', err);
      }
    });
    return () => unsub();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device, sfu.subscribe]);

  // Teardown.
  useEffect(() => {
    return () => {
      sendTransportRef.current?.close();
      recvTransportRef.current?.close();
      localStream?.getTracks().forEach((t) => t.stop());
    };
  }, [localStream]);

  const toggleAudio = useCallback(() => {
    if (!localStream) return;
    const next = !audioOn;
    localStream.getAudioTracks().forEach((t) => (t.enabled = next));
    setAudioOn(next);
  }, [audioOn, localStream]);

  const toggleVideo = useCallback(() => {
    if (!localStream) return;
    const next = !videoOn;
    localStream.getVideoTracks().forEach((t) => (t.enabled = next));
    setVideoOn(next);
  }, [videoOn, localStream]);

  const leave = useCallback(() => {
    sfu.leave();
    localStream?.getTracks().forEach((t) => t.stop());
    onLeave?.();
  }, [sfu, localStream, onLeave]);

  return (
    <div className={cn('flex h-full flex-col gap-3 rounded-lg border border-border bg-card p-3', className)}>
      {error ? (
        <div className="rounded-md border border-destructive/30 bg-destructive/5 p-2 text-sm text-destructive">
          {error}
        </div>
      ) : null}
      {!sfu.connected || !turn.data ? (
        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
          <Loader2 className="mr-2 size-4 animate-spin" aria-hidden /> connecting…
        </div>
      ) : (
        <div className="grid flex-1 auto-rows-fr grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          <LocalTile stream={localStream} muted={!audioOn} videoOff={!videoOn} />
          {[...remotes.values()].map((r) => (
            <RemoteVideoTile key={r.peerId} tile={r} />
          ))}
        </div>
      )}
      <footer className="flex items-center justify-center gap-2">
        <Button
          size="sm"
          variant={audioOn ? 'outline' : 'destructive'}
          onClick={toggleAudio}
          aria-pressed={!audioOn}
        >
          {audioOn ? <Mic className="size-4" /> : <MicOff className="size-4" />}
        </Button>
        <Button
          size="sm"
          variant={videoOn ? 'outline' : 'destructive'}
          onClick={toggleVideo}
          aria-pressed={!videoOn}
        >
          {videoOn ? <Video className="size-4" /> : <VideoOff className="size-4" />}
        </Button>
        <Button size="sm" variant="destructive" onClick={leave}>
          <PhoneOff className="mr-1 size-4" />
          Leave
        </Button>
      </footer>
    </div>
  );
}

function LocalTile({ stream, muted, videoOff }: { stream: MediaStream | null; muted: boolean; videoOff: boolean }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    if (ref.current && stream) ref.current.srcObject = stream;
  }, [stream]);
  return (
    <div className="relative overflow-hidden rounded-md bg-black/80 text-white">
      <video
        ref={ref}
        autoPlay
        playsInline
        muted /* always mute local preview to avoid feedback */
        className={cn('h-full w-full object-cover', videoOff && 'opacity-0')}
      />
      <span className="absolute bottom-2 left-2 rounded bg-black/60 px-1.5 py-0.5 text-[10px] uppercase">
        you {muted ? '· muted' : ''}
      </span>
      {videoOff ? (
        <div className="absolute inset-0 flex items-center justify-center text-sm">
          <Phone className="size-6 opacity-50" aria-hidden />
        </div>
      ) : null}
    </div>
  );
}

function RemoteVideoTile({ tile }: { tile: RemoteTile }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = tile.stream;
  }, [tile.stream]);
  return (
    <div className="relative overflow-hidden rounded-md bg-black/80 text-white">
      <video ref={ref} autoPlay playsInline className="h-full w-full object-cover" />
      <span className="absolute bottom-2 left-2 rounded bg-black/60 px-1.5 py-0.5 font-mono text-[10px]">
        {tile.peerId.slice(0, 8)}
      </span>
    </div>
  );
}
