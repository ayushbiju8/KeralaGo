/**
 * Socket.IO Real-Time Telemetry Handler
 *
 * Manages:
 * - Active online driver registry with stale-driver TTL cleanup
 * - Real-time driver GPS pings with Google Snap-to-Roads smoothing
 * - Nearby active driver streaming to subscribed customers
 * - Dedicated ride room channels (ride:<rideId>) for live tracking, status, & chat
 */

const { snapDriverCoordinate, clearDriverBuffer } = require('../services/snapToRoadsService');

const activeDrivers = new Map();
const STALE_DRIVER_TTL_MS = 20000;

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isValidLatLng(latitude, longitude) {
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180
  );
}

function getActiveDrivers(filterLat = null, filterLng = null, radiusKm = 15) {
  const now = Date.now();
  const list = [];
  for (const [driverId, entry] of activeDrivers.entries()) {
    if (now - entry.lastSeen > STALE_DRIVER_TTL_MS) {
      activeDrivers.delete(driverId);
      clearDriverBuffer(driverId);
      continue;
    }
    if (!entry.isAvailable || !entry.coordinate) continue;
    if (Number.isFinite(filterLat) && Number.isFinite(filterLng)) {
      const dist = haversineKm(filterLat, filterLng, entry.coordinate.latitude, entry.coordinate.longitude);
      if (dist > radiusKm) continue;
    }
    list.push({
      driverId: entry.driverId,
      coordinate: entry.coordinate,
      bearing: entry.bearing || 0,
      speed: entry.speed || 0,
      category: entry.category || 'auto',
      timestamp: entry.lastSeen,
    });
  }
  return list;
}

/**
 * Initializes telemetry socket listeners and rooms.
 *
 * @param {import('socket.io').Server} io
 */
function initTelemetrySockets(io) {
  // Periodic reaper for stale drivers
  const reaperInterval = setInterval(() => {
    const now = Date.now();
    for (const [driverId, entry] of activeDrivers.entries()) {
      if (now - entry.lastSeen > STALE_DRIVER_TTL_MS) {
        activeDrivers.delete(driverId);
        clearDriverBuffer(driverId);
        io.to('customers:nearby').emit('driver:removed', { driverId });
      }
    }
  }, 5000);
  if (typeof reaperInterval.unref === 'function') {
    reaperInterval.unref();
  }
  io.httpServer?.on('close', () => clearInterval(reaperInterval));

  io.on('connection', (socket) => {
    console.log(`[TelemetrySocket] Client connected: ${socket.id}`);

    socket.on('ride:join', ({ rideId, role } = {}) => {
      if (!rideId) return;
      const room = `ride:${rideId}`;
      socket.join(room);
      console.log(`[TelemetrySocket] Socket ${socket.id} (${role || 'user'}) joined ${room}`);
    });

    socket.on('ride:leave', ({ rideId } = {}) => {
      if (!rideId) return;
      socket.leave(`ride:${rideId}`);
    });

    /**
     * Customer subscribes to live nearby active drivers
     */
    socket.on('customer:subscribe_nearby', ({ latitude, longitude, radiusKm = 15 } = {}) => {
      const effectiveRadius = Number.isFinite(radiusKm) && radiusKm > 0 ? radiusKm : 15;
      socket.join('customers:nearby');
      socket.data.nearbyFilter = isValidLatLng(latitude, longitude)
        ? { latitude, longitude, radiusKm: effectiveRadius }
        : null;
      const snapshot = getActiveDrivers(
        socket.data.nearbyFilter?.latitude ?? null,
        socket.data.nearbyFilter?.longitude ?? null,
        effectiveRadius,
      );
      socket.emit('drivers:nearby_snapshot', { drivers: snapshot });
    });

    socket.on('customer:unsubscribe_nearby', () => {
      socket.leave('customers:nearby');
      socket.data.nearbyFilter = null;
    });

    /**
     * Driver partner registers active duty socket
     */
    socket.on('driver:register', ({ driverId, category = 'auto', isAvailable = true } = {}) => {
      if (!driverId) return;
      if (socket.data.driverId && socket.data.driverId !== driverId) {
        socket.leave(`driver:${socket.data.driverId}`);
      }
      socket.data.driverId = driverId;
      socket.data.isOffline = false;
      socket.join(`driver:${driverId}`);
      socket.join('drivers');

      const existing = activeDrivers.get(driverId) || {};
      activeDrivers.set(driverId, {
        ...existing,
        driverId,
        socketId: socket.id,
        category: String(category).toLowerCase(),
        isAvailable: Boolean(isAvailable),
        lastSeen: Date.now(),
      });
      console.log(`[TelemetrySocket] Driver ${driverId} (${category}) registered duty channel`);
    });

    /**
     * Driver goes offline explicitly
     */
    socket.on('driver:offline', ({ driverId } = {}) => {
      const id = driverId || socket.data.driverId;
      socket.data.isOffline = true;
      socket.data.driverId = null;
      if (!id) return;
      activeDrivers.delete(id);
      clearDriverBuffer(id);
      socket.leave(`driver:${id}`);
      socket.leave('drivers');
      io.to('customers:nearby').emit('driver:removed', { driverId: id });
      console.log(`[TelemetrySocket] Driver ${id} went offline`);
    });

    /**
     * Driver accepts an active ride offer via WebSocket
     */
    socket.on('driver:accept', ({ rideId, driverId, driverName, driver } = {}) => {
      if (!rideId) return;
      if (driverId && activeDrivers.has(driverId)) {
        const entry = activeDrivers.get(driverId);
        entry.isAvailable = false;
        entry.rideId = rideId;
        activeDrivers.set(driverId, entry);
        io.to('customers:nearby').emit('driver:removed', { driverId });
      }
      console.log(`[TelemetrySocket] Driver ${driverId} accepted ride ${rideId}`);
      io.to(`ride:${rideId}`).emit('ride:status_update', {
        rideId,
        status: 'ACCEPTED',
        driverId,
        driverName,
        driver,
        timestamp: Date.now(),
      });
    });

    /**
     * Driver declines an active ride offer
     */
    socket.on('driver:decline', ({ rideId, driverId } = {}) => {
      console.log(`[TelemetrySocket] Driver ${driverId} declined offer ${rideId}`);
      if (rideId) {
        socket.leave(`ride:${rideId}`);
      }
    });

    /**
     * In-App Ride Chat message sent by connected client
     */
    socket.on('ride:send_chat', ({ rideId, message } = {}) => {
      if (rideId && message) {
        io.to(`ride:${rideId}`).emit('ride:chat_message', { rideId, message });
      }
    });

    /**
     * Driver pings live GPS coordinate (every ~3s while online or on trip)
     */
    socket.on('driver:ping', async (data) => {
      try {
        const {
          driverId,
          rideId,
          latitude,
          longitude,
          bearing = 0,
          speed = 0,
          category,
          isAvailable,
        } = data || {};

        if (!driverId || !isValidLatLng(latitude, longitude)) {
          return socket.emit('error', { message: 'Invalid GPS ping payload' });
        }

        if (socket.data.driverId && socket.data.driverId !== driverId) {
          socket.leave(`driver:${socket.data.driverId}`);
        }
        socket.data.driverId = driverId;
        socket.data.isOffline = false;
        const now = Date.now();

        const snapped = await snapDriverCoordinate(driverId, {
          latitude,
          longitude,
          timestamp: now,
        });

        if (!socket.connected || socket.data.isOffline || socket.data.driverId !== driverId) {
          clearDriverBuffer(driverId);
          return;
        }

        const existing = activeDrivers.get(driverId) || {};
        const resolvedCategory = category
          ? String(category).toLowerCase()
          : existing.category || 'auto';
        const resolvedAvailable =
          typeof isAvailable === 'boolean' ? isAvailable : !rideId;

        activeDrivers.set(driverId, {
          ...existing,
          driverId,
          socketId: socket.id,
          coordinate: { latitude: snapped.latitude, longitude: snapped.longitude },
          rawCoordinate: { latitude, longitude },
          bearing,
          speed,
          category: resolvedCategory,
          isAvailable: resolvedAvailable,
          rideId: rideId || null,
          lastSeen: now,
        });

        const telemetryPayload = {
          driverId,
          rideId: rideId || undefined,
          coordinate: {
            latitude: snapped.latitude,
            longitude: snapped.longitude,
          },
          rawCoordinate: {
            latitude,
            longitude,
          },
          bearing,
          speed,
          category: resolvedCategory,
          isSnapped: snapped.isSnapped,
          timestamp: now,
          interpolationDurationMs: 3000,
        };

        if (rideId) {
          io.to(`ride:${rideId}`).emit('driver:location_update', telemetryPayload);
        }

        if (resolvedAvailable && !rideId) {
          io.to('customers:nearby').emit('drivers:nearby_update', telemetryPayload);
        }
      } catch (err) {
        console.error('[TelemetrySocket] Error processing driver ping:', err);
      }
    });

    /**
     * Clean up driver buffer upon ride completion
     */
    socket.on('ride:complete', ({ driverId, rideId } = {}) => {
      if (driverId) {
        clearDriverBuffer(driverId);
        if (activeDrivers.has(driverId)) {
          const entry = activeDrivers.get(driverId);
          entry.isAvailable = true;
          entry.rideId = null;
          activeDrivers.set(driverId, entry);
        }
      }
      if (rideId) {
        io.to(`ride:${rideId}`).emit('ride:completed', { rideId });
      }
    });

    socket.on('disconnect', () => {
      const driverId = socket.data?.driverId;
      if (driverId && activeDrivers.get(driverId)?.socketId === socket.id) {
        activeDrivers.delete(driverId);
        clearDriverBuffer(driverId);
        io.to('customers:nearby').emit('driver:removed', { driverId });
      }
      console.log(`[TelemetrySocket] Client disconnected: ${socket.id}`);
    });
  });

  return {
    stop: () => clearInterval(reaperInterval),
  };
}

module.exports = {
  initTelemetrySockets,
  getActiveDrivers,
  activeDrivers,
  STALE_DRIVER_TTL_MS,
};
