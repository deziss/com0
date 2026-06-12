// SFU entry point.
//
// Architecture:
//   • mediasoup workers run as separate Node processes (one per CPU core).
//   • The signaling layer is Socket.IO with the Redis adapter, so a pod
//     can land any peer on any worker and route via the Redis pub/sub bus.
//   • coturn (separate StatefulSet) handles STUN+TURN — credentials are
//     short-lived HMACs minted on demand via /v1/turn/credentials.
//
// Two surfaces:
//   HTTP  GET /healthz                  — k8s liveness
//   HTTP  POST /v1/turn/credentials     — issues coturn shared-secret tokens
//   WS    Socket.IO `/rtc`              — signaling (transport / produce / consume)
//
// Signaling is plan §4.7 — clients (browser/RN/Flutter) speak Socket.IO,
// the realtime-hub forwards to us when a chat thread requests a call.

import http from 'node:http';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import winston from 'winston';
import { Server as IOServer } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import mediasoup from 'mediasoup';

import { loadConfig } from './config.js';
import { createRouterPool } from './routerPool.js';
import { mintTurnCredential } from './turn.js';
import { attachSignaling } from './signaling.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
void __dirname; // placeholder for future asset loading
void resolve;

const log = winston.createLogger({
  level: process.env.LOG_LEVEL ?? 'info',
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Console()],
});

async function main() {
  const cfg = loadConfig();

  // Spawn one mediasoup worker per logical core, capped at 8 — we get
  // diminishing returns past that on most cloud instances and the Redis
  // adapter handles cross-pod routing anyway.
  const workerCount = Math.min(os.cpus().length, cfg.maxWorkers);
  const workers = [];
  const poolWorkers = [];
  for (let i = 0; i < workerCount; i++) {
    const w = await mediasoup.createWorker({
      logLevel: 'warn',
      rtcMinPort: cfg.rtcMinPort,
      rtcMaxPort: cfg.rtcMaxPort,
    });
    w.on('died', () => {
      log.error('mediasoup worker died; exiting process to allow orchestrator restart', { pid: w.pid });
      process.exit(1);
    });

    const webRtcServer = await w.createWebRtcServer({
      listenInfos: [
        {
          protocol: 'udp',
          ip: '0.0.0.0',
          announcedIp: cfg.announcedIp || undefined,
          port: cfg.rtcMinPort + i,
        },
        {
          protocol: 'tcp',
          ip: '0.0.0.0',
          announcedIp: cfg.announcedIp || undefined,
          port: cfg.rtcMinPort + i,
        }
      ]
    });

    workers.push(w);
    poolWorkers.push({ worker: w, webRtcServer });
  }
  log.info('mediasoup workers up', { workers: workers.length });

  const routers = await createRouterPool(poolWorkers, cfg.codecs);

  // HTTP server (health + TURN credentials).
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, workers: workers.length }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/turn/credentials') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          const { userId, ttlSeconds } = body ? JSON.parse(body) : {};
          if (!userId) {
            res.writeHead(400).end('{"error":"userId required"}');
            return;
          }
          const cred = mintTurnCredential(userId, cfg.turnSharedSecret, ttlSeconds ?? 3600, cfg.turnURIs);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(cred));
        } catch (err) {
          res.writeHead(400).end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
    res.writeHead(404).end();
  });

  // Socket.IO signaling on /rtc, fanning out via Redis so peers on
  // different SFU pods can find each other.
  const pubClient = new Redis(cfg.redisURL, { maxRetriesPerRequest: null });
  pubClient.on('error', (err) => log.warn('Redis pubClient error', { err: err.message }));
  const subClient = pubClient.duplicate();
  subClient.on('error', (err) => log.warn('Redis subClient error', { err: err.message }));
  const io = new IOServer(httpServer, {
    path: '/rtc',
    cors: { origin: cfg.allowedOrigins, credentials: true },
    transports: ['websocket'],
  });
  io.adapter(createAdapter(pubClient, subClient));

  attachSignaling(io, routers, cfg, log);

  httpServer.listen(cfg.port, () => {
    log.info('SFU listening', { port: cfg.port, path: '/rtc' });
  });

  const shutdown = async (sig) => {
    log.info('shutdown', { sig });
    io.close();
    for (const w of workers) {
      try { w.close(); } catch { /* ignore */ }
    }
    await pubClient.quit();
    await subClient.quit();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  log.error('fatal', { err: err.message, stack: err.stack });
  process.exit(1);
});
