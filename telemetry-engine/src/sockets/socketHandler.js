/** Django is authoritative: only verified socket sessions and current members receive relay events. */
const crypto = require('node:crypto');

function constantTimeSecret(value, secret) {
  if (typeof value !== 'string' || !secret) return false;
  const a = Buffer.from(value), b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createIntrospector({ baseUrl = process.env.DJANGO_API_URL,
  secret = process.env.TELEMETRY_INTERNAL_SECRET, allowHttp = process.env.NODE_ENV !== 'production' } = {}) {
  return async (ticket, rideId) => {
    if (!secret || !baseUrl || typeof ticket !== 'string' || ticket.length > 4096 || !ticket ||
        (!allowHttp && !baseUrl.startsWith('https://'))) return null;
    const response = await fetch(baseUrl.replace(/\/$/,'') + '/telemetry/introspect/', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Telemetry-Secret': secret },
      body: JSON.stringify({ ticket, rideId }), signal: AbortSignal.timeout(2500), redirect: 'error',
    });
    if ([401,403,404].includes(response.status)) return null;
    if (!response.ok) throw new Error('Identity service unavailable');
    const principal = await response.json();
    if (!principal.userId || !['USER','DRIVER'].includes(principal.role)) throw new Error('Invalid identity response');
    return principal;
  };
}

function initTelemetrySockets(io, { introspect = createIntrospector() } = {}) {
  async function verify(socket, rideId) {
    const principal = await introspect(socket.data.ticket, rideId);
    if (!principal || (!rideId && principal.userId !== socket.data.userId)) {
      if (!rideId && socket.connected) socket.disconnect(true);
      return null;
    }
    if (principal.userId !== socket.data.userId) return null;
    return principal;
  }

  io.use(async (socket, next) => {
    const ticket = socket.handshake.auth?.ticket;
    try {
      const principal = await introspect(ticket);
      if (!principal) return next(new Error('Unauthorized'));
      socket.data.ticket = ticket;
      socket.data.userId = principal.userId;
      socket.data.role = principal.role;
      return next();
    } catch { return next(new Error('Identity unavailable')); }
  });

  io.on('connection', (socket) => {
    // User room is bound to verified identity, never client data.
    socket.join('user:' + socket.data.userId);
    let recent = 0, windowStart = Date.now();
    socket.use((packet, next) => {
      if (Date.now() - windowStart >= 1000) { windowStart = Date.now(); recent = 0; }
      if (++recent > 8) return next(new Error('Rate limited'));
      next();
    });
    socket.on('error', () => {});
    let joinGeneration=0;
    socket.on('ride:join', async (raw) => {
      const rideId = raw?.rideId;
      if (typeof rideId !== 'string' || rideId.length > 40) return;
      const generation=++joinGeneration;
      try {
        const principal = await verify(socket, rideId);
        if (!principal?.member || !socket.connected || generation!==joinGeneration) return;
        for (const room of socket.rooms) if (room.startsWith('ride:')) socket.leave(room);
        socket.join('ride:' + rideId);
        socket.emit('ride:status_update', { rideId, status: principal.status,
          driverId: principal.driverId, version: principal.version });
      } catch { /* identity service unavailable: fail closed */ }
    });
    socket.on('ride:leave', (raw) => {
      joinGeneration++;
      if (typeof raw?.rideId === 'string') socket.leave('ride:' + raw.rideId);
    });
    // Legacy client mutation events are intentionally ignored. REST handles all state.
    // No unrestricted nearby or driver registry: customer maps use the authenticated coarse Django snapshot.
  });

  let reaping = false;
  const reaper = setInterval(async () => {
    if (reaping) return;
    reaping = true;
    try {
      await Promise.all([...io.sockets.sockets.values()].map(async (socket) => {
        const principal = await verify(socket);
        if (!principal) return;
        for (const room of socket.rooms) {
          if (!room.startsWith('ride:')) continue;
          const membership = await verify(socket,room.slice(5));
          if (!membership?.member) socket.leave(room);
        }
      }));
    } catch { /* no authorization on unavailable identity service; sensitive relay separately rechecks */ } finally { reaping = false; }
  }, 10000);
  reaper.unref?.();
  io.httpServer?.on('close', () => clearInterval(reaper));

  async function targets(room, rideId, test, event, payload) {
    const ids = io.sockets.adapter.rooms.get(room);
    if (!ids) return 0;
    const choices = [...ids].map(id => io.sockets.sockets.get(id)).filter(Boolean);
    const results = await Promise.all(choices.map(async socket => {
      const principal = await verify(socket, rideId);
      if (!socket.connected || !socket.rooms.has(room) || !test(principal)) {
        if (room.startsWith('ride:') && !principal?.member) socket.leave(room);
        return 0;
      }
      socket.emit(event, payload);
      return 1;
    }));
    return results.reduce((sum,n)=>sum+n,0);
  }

  return {
    stop: () => clearInterval(reaper),
    async dispatch(payload) {
      const ids = Array.isArray(payload.driverIds) ? [...new Set(payload.driverIds)].filter(id => typeof id === 'string').slice(0,30) : [];
      if (typeof payload.rideId !== 'string' || !ids.length) return 0;
      if (!Number.isFinite(Date.parse(payload.expiresAt)) || Date.parse(payload.expiresAt) <= Date.now()) return 0;
      const { driverIds, ...offer } = payload;
      const counts = await Promise.all(ids.map(id => targets('user:'+id,payload.rideId,
        p => p?.online && p.offer && p.offerAttempt===payload.attempt && p.userId === id,'driver:ride_offer',offer)));
      return counts.reduce((sum,n)=>sum+n,0);
    },
    async closeOffers(payload) {
      const ids = Array.isArray(payload.driverIds) ? [...new Set(payload.driverIds)].filter(id => typeof id === 'string').slice(0,100) : [];
      const counts = await Promise.all(ids.map(id => targets('user:'+id,payload.rideId,
        p=>p?.knownOffer && p.userId===id && (!p.offer || p.offerAttempt===payload.attempt),'driver:ride_taken',{rideId:payload.rideId,status:payload.status,eventId:payload.eventId})));
      return counts.reduce((sum,n)=>sum+n,0);
    },
    async status(payload) {
      return targets('ride:'+payload.rideId,payload.rideId,
        p=>p?.member && p.status===payload.status && (!payload.version || p.version===payload.version),
        'ride:status_update',{rideId:payload.rideId,status:payload.status,driverId:payload.driverId,
          version:payload.version,reason:payload.reason,eventId:payload.eventId});
    },
    async chat(payload) {
      // A delayed outbox event after reassignment must not deliver a prior driver's chat to new driver.
      return targets('ride:'+payload.rideId,payload.rideId,
        p=>p?.member && p.active && p.driverId===payload.assignmentDriverId,
        'ride:chat_message',{rideId:payload.rideId,message:payload.message,eventId:payload.eventId});
    },
    async location(payload) {
      const loc=payload.coordinate; const timestamp=Number(payload.timestamp);
      if (!loc || !Number.isFinite(loc.latitude) || !Number.isFinite(loc.longitude) ||
          Math.abs(loc.latitude)>90 || Math.abs(loc.longitude)>180 || !Number.isFinite(timestamp) ||
          timestamp<Date.now()-15000 || timestamp>Date.now()+2000) return 0;
      return targets('ride:'+payload.rideId,payload.rideId,
        p=>p?.member && p.active && p.driverId===payload.driverId,
        'driver:location_update',payload);
    },
  };
}
module.exports = { initTelemetrySockets, createIntrospector, constantTimeSecret };
