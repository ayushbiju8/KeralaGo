/**
 * KeralaGo Live Telemetry & Routing Engine Server
 *
 * Tech Stack: Express.js + Socket.IO + Google Maps Platform APIs
 */

require('dotenv').config();
const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const { calculateRoute } = require('./controllers/routeController');
const { initTelemetrySockets, getActiveDrivers } = require('./sockets/socketHandler');

const app = express();
const server = http.createServer(app);

// Configure CORS and JSON body parser
app.use(cors({ origin: process.env.ALLOWED_ORIGIN || '*' }));
app.use(express.json());

// Initialize Socket.io with WebSocket transports
const io = new Server(server, {
  cors: {
    origin: process.env.ALLOWED_ORIGIN || '*',
    methods: ['GET', 'POST'],
  },
  transports: ['websocket', 'polling'],
});

// Setup Real-time Telemetry WebSockets
const socketControl = initTelemetrySockets(io);

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    service: 'KeralaGo Telemetry & Routing Engine',
  });
});

// Phase 2: Route Calculation Endpoint
app.post('/api/routes/calculate', calculateRoute);

// Active online drivers snapshot endpoint
app.get('/api/drivers/active', (req, res) => {
  const lat = req.query.lat ? parseFloat(req.query.lat) : null;
  const lng = req.query.lng ? parseFloat(req.query.lng) : null;
  const radiusKm = req.query.radius ? parseFloat(req.query.radius) : 15;
  res.json({
    drivers: getActiveDrivers(
      Number.isFinite(lat) ? lat : null,
      Number.isFinite(lng) ? lng : null,
      Number.isFinite(radiusKm) && radiusKm > 0 ? radiusKm : 15,
    ),
  });
});

// Internal shared secret guard for Django -> Telemetry server-to-server endpoints
const TELEMETRY_INTERNAL_SECRET = (process.env.TELEMETRY_INTERNAL_SECRET || '').trim();
function requireInternalSecret(req, res, next) {
  if (!TELEMETRY_INTERNAL_SECRET) return next();
  const provided = String(req.headers['x-internal-secret'] || '').trim();
  if (provided !== TELEMETRY_INTERNAL_SECRET) {
    return res.status(401).json({ success: false, error: 'Unauthorized internal telemetry call' });
  }
  return next();
}

// Real-Time Dispatch Endpoint (Called by Django backend upon ride request)
app.post('/api/rides/dispatch', requireInternalSecret, (req, res) => {
  const payload = req.body || {};
  const hasExplicitDriverIds = Array.isArray(payload.driverIds);
  const targetDriverIds = hasExplicitDriverIds
    ? payload.driverIds.filter(Boolean)
    : payload.driverId
      ? [payload.driverId]
      : [];

  if (hasExplicitDriverIds) {
    console.log(
      `[TelemetryServer] Dispatched ride offer ${payload.displayId || payload.rideId} to ${targetDriverIds.length} targeted driver(s)`,
    );

    if (targetDriverIds.length === 0) {
      return res.json({
        success: true,
        dispatchedTo: 0,
        message: 'No eligible nearby drivers matched',
      });
    }

    targetDriverIds.forEach((dId) => {
      io.to(`driver:${dId}`).emit('driver:ride_offer', payload);
    });

    return res.json({
      success: true,
      dispatchedTo: targetDriverIds.length,
      message: 'Ride dispatched to matched driver partners',
    });
  }

  if (payload.driverId) {
    console.log(
      `[TelemetryServer] Dispatched ride offer ${payload.displayId || payload.rideId} to driver ${payload.driverId}`,
    );
    io.to(`driver:${payload.driverId}`).emit('driver:ride_offer', payload);

    return res.json({
      success: true,
      dispatchedTo: 1,
      message: 'Ride dispatched to matched driver partners',
    });
  }

  console.log(
    `[TelemetryServer] Dispatched ride offer ${payload.displayId || payload.rideId} to all drivers`,
  );
  io.to('drivers').emit('driver:ride_offer', payload);

  res.json({
    success: true,
    dispatchedTo: 0,
    message: 'Ride dispatched to matched driver partners',
  });
});

// Real-Time Ride Status Sync Endpoint
app.post('/api/rides/status-update', requireInternalSecret, (req, res) => {
  const { rideId, status, driverId, driverName, driver } = req.body || {};
  console.log(`[TelemetryServer] Ride ${rideId} status changed to ${status}`);

  if (rideId) {
    io.to(`ride:${rideId}`).emit('ride:status_update', {
      rideId,
      status,
      driverId,
      driverName,
      driver,
      timestamp: Date.now(),
    });
  }

  if (rideId && (status === 'ACCEPTED' || status === 'CANCELLED')) {
    io.to('drivers').emit('driver:ride_taken', {
      rideId,
      status,
      driverId: driverId || null,
      timestamp: Date.now(),
    });
  }

  res.json({ success: true, message: 'Status update broadcasted' });
});

// Real-Time Ride Chat Broadcast Endpoint (Called by Django backend)
app.post('/api/rides/chat', requireInternalSecret, (req, res) => {
  const { rideId, message } = req.body || {};
  if (rideId && message) {
    io.to(`ride:${rideId}`).emit('ride:chat_message', { rideId, message });
  }
  res.json({ success: true, message: 'Chat message broadcasted' });
});

const PORT = process.env.PORT || 5001;

if (require.main === module) {
  server.listen(PORT, () => {
    console.log('========================================================');
    console.log(`🚀 KeralaGo Telemetry Engine running on port ${PORT}`);
    console.log(`📍 Route API: POST http://localhost:${PORT}/api/routes/calculate`);
    console.log(`📡 Socket.io: ws://localhost:${PORT}`);
    console.log('========================================================');
  });
}

module.exports = { app, server, io, socketControl };
