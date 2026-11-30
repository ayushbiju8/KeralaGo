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

function normalizeObject(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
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

    socket.on('ride:join', (raw) => {
      try {
        const { rideId, role } = normalizeObject(raw);
        if (!rideId) return;
        const room = `ride:${rideId}`;
        socket.join(room);
        console.log(`[TelemetrySocket] Socket ${socket.id} (${role || 'user'}) joined ${room}`);
      } catch (err) {
        console.error('[TelemetrySocket] Error in ride:join:', err);
      }
    });

    socket.on('ride:leave', (raw) => {
      try {
        const { rideId } = normalizeObject(raw);
        if (!rideId) return;
        socket.leave(`ride:${rideId}`);
      } catch (err) {
        console.error('[TelemetrySocket] Error in ride:leave:', err);
      }
    });

    /**
     * Customer subscribes to live nearby active drivers
     */
    socket.on('customer:subscribe_nearby', (raw) => {
      try {
        const { latitude, longitude, radiusKm = 15 } = normalizeObject(raw);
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
      } catch (err) {
        console.error('[TelemetrySocket] Error in customer:subscribe_nearby:', err);
      }
    });

    socket.on('customer:unsubscribe_nearby', () => {
      try {
        socket.leave('customers:nearby');
        socket.data.nearbyFilter = null;
      } catch (err) {
        console.error('[TelemetrySocket] Error in customer:unsubscribe_nearby:', err);
      }
    });

    /**
     * Driver partner registers active duty socket
     */
    socket.on('driver:register', (raw) => {
      try {
        const { driverId, category = 'auto', isAvailable = true } = normalizeObject(raw);
        if (!driverId) return;
        if (socket.data.driverId && socket.data.driverId !== driverId) {
          socket.leave(`driver:${socket.data.driverId}`);
        }
        socket.data.driverId = driverId;
        socket.data.isOffline = false;
        socket.join(`driver:${driverId}`);
        socket.join('drivers');

        const safeCategory = category ? String(category).toLowerCase() : 'auto';
        const existing = activeDrivers.get(driverId) || {};
        activeDrivers.set(driverId, {
          ...existing,
          driverId,
          socketId: socket.id,
          category: safeCategory,
          isAvailable: Boolean(isAvailable),
          lastSeen: Date.now(),
        });
        console.log(`[TelemetrySocket] Driver ${driverId} (${safeCategory}) registered duty channel`);
      } catch (err) {
        console.error('[TelemetrySocket] Error in driver:register:', err);
      }
    });

    /**
     * Driver goes offline explicitly
     */
    socket.on('driver:offline', (raw) => {
      try {
        const { driverId } = normalizeObject(raw);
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
      } catch (err) {
        console.error('[TelemetrySocket] Error in driver:offline:', err);
      }
    });

    /**
     * Driver accepts an active ride offer via WebSocket
     */
    socket.on('driver:accept', (raw) => {
      try {
        const { rideId, driverId, driverName, driver } = normalizeObject(raw);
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
      } catch (err) {
        console.error('[TelemetrySocket] Error in driver:accept:', err);
      }
    });

    /**
     * Driver declines an active ride offer
     */
    socket.on('driver:decline', (raw) => {
      try {
        const { rideId, driverId } = normalizeObject(raw);
        console.log(`[TelemetrySocket] Driver ${driverId} declined offer ${rideId}`);
        if (rideId) {
          socket.leave(`ride:${rideId}`);
        }
      } catch (err) {
        console.error('[TelemetrySocket] Error in driver:decline:', err);
      }
    });

    /**
     * In-App Ride Chat message sent by connected client
     */
    socket.on('ride:send_chat', (raw) => {
      try {
        const { rideId, message } = normalizeObject(raw);
        if (rideId && message) {
          io.to(`ride:${rideId}`).emit('ride:chat_message', { rideId, message });
        }
      } catch (err) {
        console.error('[TelemetrySocket] Error in ride:send_chat:', err);
      }
    });

    /**
     * Driver pings live GPS coordinate (every ~3s while online or on trip)
     */
    socket.on('driver:ping', async (raw) => {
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
        } = normalizeObject(raw);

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
          const roomSockets = io.sockets.adapter.rooms.get('customers:nearby');
          if (roomSockets) {
            for (const sid of roomSockets) {
              const clientSocket = io.sockets.sockets.get(sid);
              if (!clientSocket) continue;
              const filter = clientSocket.data?.nearbyFilter;
              if (filter && Number.isFinite(filter.latitude) && Number.isFinite(filter.longitude)) {
                const dist = haversineKm(
                  filter.latitude,
                  filter.longitude,
                  snapped.latitude,
                  snapped.longitude,
                );
                if (dist > (filter.radiusKm || 15)) continue;
              }
              clientSocket.emit('drivers:nearby_update', telemetryPayload);
            }
          }
        }
      } catch (err) {
        console.error('[TelemetrySocket] Error processing driver ping:', err);
      }
    });

    /**
     * Clean up driver buffer upon ride completion
     */
    socket.on('ride:complete', (raw) => {
      try {
        const { driverId, rideId } = normalizeObject(raw);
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
      } catch (err) {
        console.error('[TelemetrySocket] Error in ride:complete:', err);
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
