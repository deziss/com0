// SFU configuration.
//
// Codec list is intentionally small — Opus for audio, VP8 + H.264 for
// video. We skip VP9 / AV1 because mediasoup's simulcast support for them
// is still less mature than VP8 and the encoder cost is non-trivial on
// the device side. H.264 stays in because Safari (iOS) doesn't decode
// VP8 without hardware acceleration on older devices.

export function loadConfig() {
  return {
    port: numEnv('PORT', 8088),
    maxWorkers: numEnv('SFU_MAX_WORKERS', 8),
    rtcMinPort: numEnv('SFU_RTC_MIN_PORT', 40000),
    rtcMaxPort: numEnv('SFU_RTC_MAX_PORT', 49999),
    announcedIp: env('SFU_ANNOUNCED_IP', ''),
    redisURL: env('REDIS_URL', 'redis://localhost:6379/4'),
    allowedOrigins: env('SFU_ALLOWED_ORIGINS', '*').split(',').map((s) => s.trim()),
    // coturn shared-secret auth — same value on every coturn pod.
    turnSharedSecret: env('TURN_SHARED_SECRET', 'change-me'),
    turnURIs: env('TURN_URIS', 'turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp')
      .split(',').map((s) => s.trim()),

    codecs: [
      {
        kind: 'audio',
        mimeType: 'audio/opus',
        clockRate: 48000,
        channels: 2,
      },
      {
        kind: 'video',
        mimeType: 'video/VP8',
        clockRate: 90000,
        parameters: { 'x-google-start-bitrate': 1000 },
      },
      {
        kind: 'video',
        mimeType: 'video/H264',
        clockRate: 90000,
        parameters: {
          'packetization-mode': 1,
          'profile-level-id': '42e01f',
          'level-asymmetry-allowed': 1,
          'x-google-start-bitrate': 1000,
        },
      },
    ],
  };
}

function env(key, def) {
  const v = process.env[key];
  return v && v.length > 0 ? v : def;
}
function numEnv(key, def) {
  const v = process.env[key];
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) ? n : def;
}
