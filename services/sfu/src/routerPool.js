// Router pool.
//
// One mediasoup router per worker holds the RTP capabilities + codecs
// that peers can negotiate. The pool round-robins new rooms across
// workers so CPU is spread evenly; rooms stay pinned to their assigned
// router for the lifetime of the call to avoid cross-worker forwarding.

const rooms = new Map(); // roomId → { router, peers: Map<peerId, Peer> }
let cursor = 0;

export async function createRouterPool(poolWorkers, codecs) {
  const routers = [];
  for (const { worker, webRtcServer } of poolWorkers) {
    const r = await worker.createRouter({ mediaCodecs: codecs });
    r.webRtcServer = webRtcServer;
    routers.push(r);
  }
  return {
    getOrCreateRoom(roomId) {
      const existing = rooms.get(roomId);
      if (existing) return existing;
      const router = routers[cursor++ % routers.length];
      const room = { router, peers: new Map() };
      
      // Store webRtcServer on router appData
      router.appData.webRtcServer = router.worker?.appData?.webRtcServer;

      rooms.set(roomId, room);
      // Clean up when the router dies (worker crashed mid-call).
      router.observer.once('close', () => rooms.delete(roomId));
      return room;
    },
    deleteRoom(roomId) {
      const room = rooms.get(roomId);
      if (!room) return;
      for (const peer of room.peers.values()) {
        for (const t of peer.transports.values()) {
          try { t.close(); } catch { /* ignore */ }
        }
      }
      rooms.delete(roomId);
    },
    stats() {
      return { rooms: rooms.size, routers: routers.length };
    },
  };
}
