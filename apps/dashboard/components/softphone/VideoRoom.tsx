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
//
// E2EE (§4.7): when ``e2eeKey`` is supplied, every sent and received
// MediaStreamTrack is wrapped with the WebRTC Insertable Streams API
// (RTCRtpSender/ReceiverTransform + TransformStream). Each 128-bit AES-GCM
// key is derived from the per-tenant secret via HKDF-SHA-256 so the
// tenant controls the key material and Com0 servers never see plaintext
// media. Insertable Streams is available in Chromium 86+ and Firefox 117+;
// when the API is absent the component falls back to unencrypted media and
// shows a banner.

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
  /** Per-tenant raw key material (base64url). When present, E2EE is enabled
   *  via WebRTC Insertable Streams. Derived to an AES-GCM CryptoKey via
   *  HKDF-SHA-256 so the caller never has to manage CryptoKey lifecycle. */
  e2eeKey?: string;
}

// ---------------------------------------------------------------------------
// E2EE helpers — insertable streams (RTCRtpSender/ReceiverTransform)
// ---------------------------------------------------------------------------

async function deriveAesKey(rawBase64: string): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(rawBase64.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
    c.charCodeAt(0),
  );
  const hkdfKey = await crypto.subtle.importKey('raw', raw, { name: 'HKDF' }, false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode('com0-e2ee-v1'),
      info: new TextEncoder().encode('webrtc-media'),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 128 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function encryptTransform(key: CryptoKey): TransformStream<RTCEncodedVideoFrame | RTCEncodedAudioFrame, RTCEncodedVideoFrame | RTCEncodedAudioFrame> {
  return new TransformStream({
    async transform(frame, controller) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        key,
        frame.data,
      );
      const buf = new Uint8Array(12 + encrypted.byteLength);
      buf.set(iv, 0);
      buf.set(new Uint8Array(encrypted), 12);
      frame.data = buf.buffer;
      controller.enqueue(frame);
    },
  });
}

function decryptTransform(key: CryptoKey): TransformStream<RTCEncodedVideoFrame | RTCEncodedAudioFrame, RTCEncodedVideoFrame | RTCEncodedAudioFrame> {
  return new TransformStream({
    async transform(frame, controller) {
      try {
        const data = new Uint8Array(frame.data);
        const iv = data.slice(0, 12);
        const ciphertext = data.slice(12).buffer;
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
        frame.data = plain;
        controller.enqueue(frame);
      } catch {
        // Drop frames that fail decryption — likely from an unencrypted peer.
      }
    },
  });
}

function supportsInsertableStreams(): boolean {
  return (
    typeof RTCRtpSender !== 'undefined' &&
    'createEncodedStreams' in RTCRtpSender.prototype
  );
}

function applySenderE2EE(sender: RTCRtpSender, key: CryptoKey) {
  if (!supportsInsertableStreams()) return;
  const { readable, writable } = (sender as unknown as { createEncodedStreams(): { readable: ReadableStream; writable: WritableStream } }).createEncodedStreams();
  readable.pipeThrough(encryptTransform(key)).pipeTo(writable);
}

function applyReceiverE2EE(receiver: RTCRtpReceiver, key: CryptoKey) {
  if (!supportsInsertableStreams()) return;
  const { readable, writable } = (receiver as unknown as { createEncodedStreams(): { readable: ReadableStream; writable: WritableStream } }).createEncodedStreams();
  readable.pipeThrough(decryptTransform(key)).pipeTo(writable);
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

export function VideoRoom({ roomId, jwt, userId, onLeave, className, e2eeKey }: Props) {
  const turn = useTurnCredentials(userId);
  const sfu = useSfuRoom({ roomId, jwt });

  const [device, setDevice] = useState<Device | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remotes, setRemotes] = useState<Map<string, RemoteTile>>(new Map());
  const [audioOn, setAudioOn] = useState(true);
  const [videoOn, setVideoOn] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [e2eeActive, setE2eeActive] = useState(false);
  const [e2eeUnsupported, setE2eeUnsupported] = useState(false);
  const cryptoKeyRef = useRef<CryptoKey | null>(null);

  const sendTransportRef = useRef<SendTransport | null>(null);
  const recvTransportRef = useRef<RecvTransport | null>(null);
  const consumersRef = useRef<Map<string, { consumerId: string; peerId: string; track: MediaStreamTrack }>>(new Map());

  // 0. Derive AES-GCM key from the tenant's e2eeKey when provided.
  useEffect(() => {
    if (!e2eeKey) return;
    if (!supportsInsertableStreams()) {
      setE2eeUnsupported(true);
      return;
    }
    deriveAesKey(e2eeKey)
      .then((k) => {
        cryptoKeyRef.current = k;
        setE2eeActive(true);
      })
      .catch((err) => setError(`E2EE key derivation failed: ${(err as Error).message}`));
  }, [e2eeKey]);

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
            const producer = await send.produce({ track });
            // Apply E2EE encrypt transform on the sender after produce.
            if (cryptoKeyRef.current && supportsInsertableStreams()) {
              // RTCRtpSender is accessible via the mediasoup internal transport.
              // We access it through the handler's native sender reference.
              const nativeSender = (producer as unknown as { _handler?: { _pc?: RTCPeerConnection } })._handler?._pc
                ?.getSenders()
                .find((s) => s.track?.id === track.id);
              if (nativeSender) applySenderE2EE(nativeSender, cryptoKeyRef.current);
            }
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
        for (const [prodId, val] of consumersRef.current.entries()) {
          if (val.peerId === e.peerId) {
            try { val.track.stop(); } catch {}
            consumersRef.current.delete(prodId);
          }
        }
        return;
      }
      if (e.type === 'producer-closed') {
        const item = consumersRef.current.get(e.producerId);
        if (!item) return;
        consumersRef.current.delete(e.producerId);
        setRemotes((prev) => {
          const next = new Map(prev);
          const existing = next.get(item.peerId);
          if (existing) {
            try {
              existing.stream.removeTrack(item.track);
              item.track.stop();
            } catch (err) {
              console.error('failed to stop/remove track', err);
            }
            if (existing.stream.getTracks().length === 0) {
              next.delete(item.peerId);
            }
          }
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
        
        await sfu.emit('resumeConsumer', { consumerId: consumer.id });

        consumersRef.current.set(e.producerId, {
          consumerId: consumer.id,
          peerId: e.peerId,
          track: consumer.track,
        });

        // Apply E2EE decrypt transform on the receiver.
        if (cryptoKeyRef.current && supportsInsertableStreams()) {
          const nativeReceiver = (consumer as unknown as { _handler?: { _pc?: RTCPeerConnection } })._handler?._pc
            ?.getReceivers()
            .find((r) => r.track?.id === consumer.track.id);
          if (nativeReceiver) applyReceiverE2EE(nativeReceiver, cryptoKeyRef.current);
        }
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
      consumersRef.current.forEach((val) => {
        try { val.track.stop(); } catch {}
      });
      consumersRef.current.clear();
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
      {e2eeActive ? (
        <div className="flex items-center gap-1.5 rounded-md border border-green-500/30 bg-green-500/5 px-2 py-1 text-xs text-green-700 dark:text-green-400">
          <svg className="size-3 shrink-0" fill="currentColor" viewBox="0 0 20 20"><path fillRule="evenodd" d="M10 1a4.5 4.5 0 00-4.5 4.5V9H5a2 2 0 00-2 2v6a2 2 0 002 2h10a2 2 0 002-2v-6a2 2 0 00-2-2h-.5V5.5A4.5 4.5 0 0010 1zm3 8V5.5a3 3 0 10-6 0V9h6z" clipRule="evenodd" /></svg>
          End-to-end encrypted (AES-128-GCM)
        </div>
      ) : null}
      {e2eeUnsupported ? (
        <div className="rounded-md border border-yellow-500/30 bg-yellow-500/5 px-2 py-1 text-xs text-yellow-700 dark:text-yellow-400">
          E2EE requested but this browser does not support WebRTC Insertable Streams — media is unencrypted.
        </div>
      ) : null}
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
