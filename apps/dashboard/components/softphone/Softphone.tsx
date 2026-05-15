'use client';

// Dashboard softphone — a small WebRTC widget that lets an operator
// place + answer voice calls directly from the dashboard, without
// leaving the conversation pane. The hard work (SFU mixing, recording,
// PSTN bridge) lives in the realtime-hub + dispatcher-voice services;
// this component is a thin signaling client + audio surface.
//
// Signaling protocol (over Socket.IO to realtime-hub):
//   • dial      → server-side initiates a SIP INVITE via the voice dispatcher
//   • answer    → operator accepts an inbound ringing call
//   • hangup    → tear down both sides
//   • mute/hold → local toggles, mirrored to the SFU mixer
//
// We deliberately do not use any third-party SDK (Twilio Voice JS,
// LiveKit client, etc) — the realtime-hub speaks plain WebRTC + a
// minimal control envelope that we can swap providers without touching
// this component.

import { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, Pause, PhoneIncoming, PhoneOff, Phone } from 'lucide-react';
import { cn } from '@/lib/utils';

type CallState =
  | { kind: 'idle' }
  | { kind: 'dialing'; to: string; startedAt: number }
  | { kind: 'ringing-in'; from: string; callId: string }
  | { kind: 'in-call'; peer: string; startedAt: number; callId: string };

interface SoftphoneProps {
  signalingUrl?: string;
  signalingToken: string;     // short-lived JWT from /v1/auth/realtime-token
  fromNumber?: string;
  iceServers?: RTCIceServer[];
}

export function Softphone({
  signalingUrl = '/realtime',
  signalingToken,
  fromNumber,
  iceServers = [{ urls: 'stun:stun.com0.dev:3478' }],
}: SoftphoneProps) {
  const [call, setCall] = useState<CallState>({ kind: 'idle' });
  const [muted, setMuted] = useState(false);
  const [held, setHeld] = useState(false);
  const [dialDigits, setDialDigits] = useState('');

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);

  // Connect signaling on mount.
  useEffect(() => {
    const proto = typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = signalingUrl.startsWith('ws')
      ? signalingUrl
      : `${proto}//${typeof window !== 'undefined' ? window.location.host : ''}${signalingUrl}`;
    const ws = new WebSocket(`${url}?token=${encodeURIComponent(signalingToken)}`);
    wsRef.current = ws;
    ws.onmessage = async (e) => {
      const msg = JSON.parse(e.data);
      switch (msg.type) {
        case 'call.ringing-in':
          setCall({ kind: 'ringing-in', from: msg.from, callId: msg.callId });
          break;
        case 'call.answered':
          setCall({
            kind: 'in-call',
            peer: msg.peer,
            startedAt: Date.now(),
            callId: msg.callId,
          });
          break;
        case 'call.ended':
          await teardown();
          setCall({ kind: 'idle' });
          break;
        case 'webrtc.offer':
          await handleOffer(msg.sdp, msg.callId);
          break;
        case 'webrtc.answer':
          await pcRef.current?.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
          break;
        case 'webrtc.ice':
          if (msg.candidate) {
            await pcRef.current?.addIceCandidate(msg.candidate).catch(() => {});
          }
          break;
      }
    };
    return () => {
      ws.close();
      wsRef.current = null;
      void teardown();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signalingToken]);

  async function ensurePc(): Promise<RTCPeerConnection> {
    if (pcRef.current) return pcRef.current;
    const pc = new RTCPeerConnection({ iceServers });
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        wsRef.current?.send(JSON.stringify({ type: 'webrtc.ice', candidate: e.candidate }));
      }
    };
    pc.ontrack = (e) => {
      const [stream] = e.streams;
      if (remoteAudioRef.current) {
        remoteAudioRef.current.srcObject = stream;
        void remoteAudioRef.current.play();
      }
    };
    pcRef.current = pc;
    return pc;
  }

  async function attachLocalAudio(pc: RTCPeerConnection): Promise<void> {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    localStreamRef.current = stream;
    for (const track of stream.getAudioTracks()) {
      pc.addTrack(track, stream);
    }
  }

  async function dial(): Promise<void> {
    if (!dialDigits.trim()) return;
    const pc = await ensurePc();
    await attachLocalAudio(pc);
    const offer = await pc.createOffer({ offerToReceiveAudio: true });
    await pc.setLocalDescription(offer);
    setCall({ kind: 'dialing', to: dialDigits.trim(), startedAt: Date.now() });
    wsRef.current?.send(
      JSON.stringify({
        type: 'call.dial',
        to: dialDigits.trim(),
        from: fromNumber ?? null,
        sdp: offer.sdp,
      }),
    );
  }

  async function answer(): Promise<void> {
    if (call.kind !== 'ringing-in') return;
    const pc = await ensurePc();
    await attachLocalAudio(pc);
    wsRef.current?.send(JSON.stringify({ type: 'call.answer', callId: call.callId }));
  }

  async function handleOffer(sdp: string, callId: string): Promise<void> {
    const pc = await ensurePc();
    await pc.setRemoteDescription({ type: 'offer', sdp });
    await attachLocalAudio(pc);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    wsRef.current?.send(
      JSON.stringify({ type: 'webrtc.answer', sdp: answer.sdp, callId }),
    );
  }

  function hangup(): void {
    const callId = call.kind === 'in-call' || call.kind === 'ringing-in' ? call.callId : null;
    wsRef.current?.send(JSON.stringify({ type: 'call.hangup', callId }));
    void teardown();
    setCall({ kind: 'idle' });
  }

  function toggleMute(): void {
    const next = !muted;
    setMuted(next);
    for (const track of localStreamRef.current?.getAudioTracks() ?? []) {
      track.enabled = !next;
    }
  }

  function toggleHold(): void {
    const next = !held;
    setHeld(next);
    wsRef.current?.send(JSON.stringify({ type: 'call.hold', held: next }));
  }

  async function teardown(): Promise<void> {
    pcRef.current?.close();
    pcRef.current = null;
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    localStreamRef.current = null;
  }

  return (
    <div className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-4 w-72">
      <header className="text-xs uppercase tracking-wider text-(--color-fg-muted) mb-3 flex items-center justify-between">
        <span>Softphone</span>
        <StateBadge state={call} />
      </header>

      {call.kind === 'idle' ? (
        <DialPad value={dialDigits} onChange={setDialDigits} onDial={dial} />
      ) : null}

      {call.kind === 'ringing-in' ? (
        <div className="space-y-3">
          <p className="text-sm">
            Inbound from <code className="font-mono">{call.from}</code>
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={answer}
              className="flex-1 h-10 rounded-md bg-(--color-success) text-white text-sm font-medium flex items-center justify-center gap-2"
            >
              <PhoneIncoming className="size-4" /> Answer
            </button>
            <button
              type="button"
              onClick={hangup}
              className="h-10 px-3 rounded-md bg-(--color-danger) text-white"
              aria-label="Decline"
            >
              <PhoneOff className="size-4" />
            </button>
          </div>
        </div>
      ) : null}

      {call.kind === 'dialing' || call.kind === 'in-call' ? (
        <div className="space-y-3">
          <p className="text-sm">
            {call.kind === 'in-call' ? 'In call with' : 'Dialing'}{' '}
            <code className="font-mono">{call.kind === 'in-call' ? call.peer : call.to}</code>
          </p>
          <div className="flex gap-2">
            <ToggleButton on={muted} onClick={toggleMute} icon={muted ? MicOff : Mic} label="Mute" />
            <ToggleButton on={held} onClick={toggleHold} icon={Pause} label="Hold" />
            <button
              type="button"
              onClick={hangup}
              className={cn(
                'flex-1 h-10 rounded-md bg-(--color-danger) text-white text-sm font-medium',
                'flex items-center justify-center gap-2',
              )}
            >
              <PhoneOff className="size-4" /> End
            </button>
          </div>
        </div>
      ) : null}

      <audio ref={remoteAudioRef} autoPlay playsInline />
    </div>
  );
}

function DialPad({
  value,
  onChange,
  onDial,
}: {
  value: string;
  onChange: (v: string) => void;
  onDial: () => void;
}) {
  return (
    <div className="space-y-3">
      <input
        type="tel"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="+15555550123"
        className="w-full h-10 rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm font-mono"
      />
      <button
        type="button"
        onClick={onDial}
        disabled={!/^\+?\d{6,}$/.test(value.replace(/\s+/g, ''))}
        className="w-full h-10 rounded-md bg-(--color-brand-600) text-white text-sm font-medium disabled:opacity-50 flex items-center justify-center gap-2"
      >
        <Phone className="size-4" /> Call
      </button>
    </div>
  );
}

function ToggleButton({
  on,
  onClick,
  icon: Icon,
  label,
}: {
  on: boolean;
  onClick: () => void;
  icon: typeof Mic;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-pressed={on}
      className={cn(
        'h-10 px-3 rounded-md border text-xs font-medium flex items-center justify-center',
        on
          ? 'border-(--color-brand-600) bg-(--color-brand-600)/10 text-(--color-brand-600)'
          : 'border-(--color-border)',
      )}
    >
      <Icon className="size-4" />
    </button>
  );
}

function StateBadge({ state }: { state: CallState }) {
  const cls =
    state.kind === 'idle'
      ? 'bg-(--color-bg-muted)'
      : state.kind === 'dialing'
        ? 'bg-(--color-warning)/15'
        : state.kind === 'ringing-in'
          ? 'bg-(--color-warning)/30 text-(--color-warning)'
          : 'bg-(--color-success)/15 text-(--color-success)';
  return (
    <span className={cn('rounded-full px-2 py-0.5 text-[10px] font-medium', cls)}>
      {state.kind === 'idle' ? 'idle' : state.kind === 'dialing' ? 'dialing' : state.kind === 'ringing-in' ? 'ringing' : 'in call'}
    </span>
  );
}
