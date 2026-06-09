// Signaling protocol (Socket.IO over /rtc).
//
// Events (peer → server):
//   join             { roomId, jwt }                            → { rtpCapabilities, peerId }
//   createTransport  { direction: 'send' | 'recv' }              → { transportParams }
//   connectTransport { transportId, dtlsParameters }            → { ok: true }
//   produce          { transportId, kind, rtpParameters, appData } → { producerId }
//   consume          { producerId, rtpCapabilities }             → { consumerParams }
//   leave            {}                                          → { ok: true }
//
// Events (server → peer):
//   peer-joined      { peerId }
//   peer-left        { peerId }
//   new-producer     { peerId, producerId, kind }                 — fans out to all room peers
//
// JWT verification is delegated to the realtime-hub: tokens are issued
// there and carry `{ tenantId, projectId, userId, roomId, exp }`. We
// reject anything that doesn't validate against the shared HMAC secret.

import jwt from 'jsonwebtoken';

const JWT_SECRET = process.env.SFU_JWT_SECRET ?? 'dev-sfu-secret';

export function attachSignaling(io, pool, cfg, log) {
  io.on('connection', (socket) => {
    let peerCtx = null; // { roomId, peerId, room }

    socket.on('join', async ({ roomId, jwt: token }, cb) => {
      try {
        const claims = jwt.verify(token, JWT_SECRET);
        if (claims.roomId !== roomId) throw new Error('roomId mismatch');
        const room = pool.getOrCreateRoom(roomId);
        const peerId = claims.userId || socket.id;
        const peer = { id: peerId, transports: new Map(), producers: new Map(), consumers: new Map() };
        room.peers.set(peerId, peer);
        peerCtx = { roomId, peerId, room };
        socket.join(roomId);
        socket.to(roomId).emit('peer-joined', { peerId });
        cb({ ok: true, peerId, rtpCapabilities: room.router.rtpCapabilities });
      } catch (err) {
        log.warn('join failed', { err: err.message });
        cb({ ok: false, error: err.message });
      }
    });

    socket.on('createTransport', async ({ direction }, cb) => {
      if (!peerCtx) return cb({ ok: false, error: 'not joined' });
      try {
        const transport = await peerCtx.room.router.createWebRtcTransport({
          webRtcServer: peerCtx.room.router.webRtcServer,
          enableUdp: true,
          enableTcp: true,
          preferUdp: true,
          initialAvailableOutgoingBitrate: 1_000_000,
        });

        transport.on('dtlsstatechange', (dtlsState) => {
          if (dtlsState === 'failed' || dtlsState === 'closed') {
            log.info('transport DTLS state changed to failed/closed, closing transport', { transportId: transport.id, dtlsState });
            try { transport.close(); } catch {}
          }
        });

        transport.on('icestatechange', (iceState) => {
          if (iceState === 'disconnected' || iceState === 'failed') {
            log.info('transport ICE state changed to disconnected/failed, closing transport', { transportId: transport.id, iceState });
            try { transport.close(); } catch {}
          }
        });

        transport.observer.once('close', () => {
          const peer = peerCtx?.room?.peers?.get(peerCtx?.peerId);
          if (peer) {
            peer.transports.delete(transport.id);
          }
        });

        peerCtx.room.peers.get(peerCtx.peerId).transports.set(transport.id, transport);
        cb({
          ok: true,
          transportParams: {
            id: transport.id,
            iceParameters: transport.iceParameters,
            iceCandidates: transport.iceCandidates,
            dtlsParameters: transport.dtlsParameters,
            sctpParameters: transport.sctpParameters,
            direction,
          },
        });
      } catch (err) {
        cb({ ok: false, error: err.message });
      }
    });

    socket.on('connectTransport', async ({ transportId, dtlsParameters }, cb) => {
      try {
        const t = peerCtx?.room.peers.get(peerCtx.peerId).transports.get(transportId);
        if (!t) throw new Error('transport not found');
        await t.connect({ dtlsParameters });
        cb({ ok: true });
      } catch (err) {
        cb({ ok: false, error: err.message });
      }
    });

    socket.on('produce', async ({ transportId, kind, rtpParameters, appData }, cb) => {
      try {
        const peer = peerCtx.room.peers.get(peerCtx.peerId);
        const t = peer.transports.get(transportId);
        const producer = await t.produce({ kind, rtpParameters, appData });
        peer.producers.set(producer.id, producer);

        producer.on('transportclose', () => {
          log.info('producer transport closed', { producerId: producer.id });
          peer.producers.delete(producer.id);
        });

        producer.observer.once('close', () => {
          peer.producers.delete(producer.id);
        });

        // Fan-out so every other peer can pull this producer.
        socket.to(peerCtx.roomId).emit('new-producer', {
          peerId: peerCtx.peerId,
          producerId: producer.id,
          kind,
        });
        cb({ ok: true, producerId: producer.id });
      } catch (err) {
        cb({ ok: false, error: err.message });
      }
    });

    socket.on('consume', async ({ producerId, rtpCapabilities, transportId }, cb) => {
      try {
        const router = peerCtx.room.router;
        if (!router.canConsume({ producerId, rtpCapabilities })) {
          throw new Error('peer cannot consume this producer');
        }
        const peer = peerCtx.room.peers.get(peerCtx.peerId);
        const t = peer.transports.get(transportId);
        const consumer = await t.consume({ producerId, rtpCapabilities, paused: true });
        peer.consumers.set(consumer.id, consumer);

        consumer.on('transportclose', () => {
          log.info('consumer transport closed', { consumerId: consumer.id });
          peer.consumers.delete(consumer.id);
        });

        consumer.on('producerclose', () => {
          log.info('consumer producer closed', { consumerId: consumer.id, producerId });
          peer.consumers.delete(consumer.id);
          socket.emit('producer-closed', { producerId });
        });

        consumer.observer.once('close', () => {
          peer.consumers.delete(consumer.id);
        });

        cb({
          ok: true,
          consumerParams: {
            id: consumer.id,
            producerId,
            kind: consumer.kind,
            rtpParameters: consumer.rtpParameters,
          },
        });
      } catch (err) {
        cb({ ok: false, error: err.message });
      }
    });

    socket.on('resumeConsumer', async ({ consumerId }, cb) => {
      try {
        if (!peerCtx) throw new Error('not joined');
        const peer = peerCtx.room.peers.get(peerCtx.peerId);
        const consumer = peer.consumers.get(consumerId);
        if (!consumer) throw new Error('consumer not found');
        await consumer.resume();
        log.info('consumer resumed', { consumerId });
        cb({ ok: true });
      } catch (err) {
        log.warn('resumeConsumer failed', { err: err.message });
        cb({ ok: false, error: err.message });
      }
    });

    socket.on('resumeConsumer', async ({ consumerId }, cb) => {
      try {
        const peer = peerCtx.room.peers.get(peerCtx.peerId);
        const consumer = peer.consumers.get(consumerId);
        if (consumer) {
          await consumer.resume();
          cb({ ok: true });
        } else {
          cb({ ok: false, error: 'Consumer not found' });
        }
      } catch (err) {
        cb({ ok: false, error: err.message });
      }
    });

    socket.on('leave', (_payload, cb) => {
      teardown();
      cb?.({ ok: true });
    });
    socket.on('disconnect', teardown);

    function teardown() {
      if (!peerCtx) return;
      const peer = peerCtx.room.peers.get(peerCtx.peerId);
      if (peer) {
        for (const t of peer.transports.values()) {
          try { t.close(); } catch { /* ignore */ }
        }
        peerCtx.room.peers.delete(peerCtx.peerId);
      }
      socket.to(peerCtx.roomId).emit('peer-left', { peerId: peerCtx.peerId });
      // Last peer out collapses the room.
      if (peerCtx.room.peers.size === 0) {
        pool.deleteRoom(peerCtx.roomId);
      }
      peerCtx = null;
    }
  });
}
