const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');
const { Server } = require('socket.io');

const { server, socketControl } = require('../src/server');
const { initTelemetrySockets, getActiveDrivers, activeDrivers, STALE_DRIVER_TTL_MS } = require('../src/sockets/socketHandler');
const { snapDriverCoordinate, clearDriverBuffer, getBufferCount } = require('../src/services/snapToRoadsService');

function connectSocketIO(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    const listeners = new Map();

    const waitForEvent = (eventName, timeoutMs = 3000) =>
      new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`Timeout waiting for ${eventName}`)), timeoutMs);
        const list = listeners.get(eventName) || [];
        list.push((payload) => {
          clearTimeout(timer);
          res(payload);
        });
        listeners.set(eventName, list);
      });

    ws.on('message', (raw) => {
      const msg = raw.toString();
      if (msg === '2') {
        ws.send('3'); // Engine.IO pong
        return;
      }
      if (msg.startsWith('0')) {
        ws.send('40'); // Connect Socket.IO default namespace
        return;
      }
      if (msg.startsWith('40')) {
        resolve({
          ws,
          emit: (event, data) => ws.send(`42${JSON.stringify(data === undefined ? [event] : [event, data])}`),
          waitForEvent,
          close: () => new Promise((r) => {
            ws.once('close', r);
            ws.close();
          }),
        });
        return;
      }
      if (msg.startsWith('42')) {
        const [eventName, payload] = JSON.parse(msg.slice(2));
        const q = listeners.get(eventName);
        if (q && q.length > 0) {
          const fn = q.shift();
          fn(payload);
        }
      }
    });

    ws.on('error', reject);
  });
}

test('HTTP routes and stale driver eviction buffer cleanup', async (t) => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  t.after(async () => {
    socketControl.stop();
    await new Promise((resolve) => server.close(resolve));
  });

  // 1. Health endpoint
  const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.status, 'ok');

  // 2. Invalid NaN coordinates rejected with 400
  const badRoute = await fetch(`http://127.0.0.1:${port}/api/routes/calculate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pickup: { latitude: null, longitude: 76.6 }, dropoff: { latitude: 10.0, longitude: 76.3 } }),
  });
  assert.equal(badRoute.status, 400);

  // 3. Chat endpoint tolerates empty body
  const chatRes = await fetch(`http://127.0.0.1:${port}/api/rides/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(chatRes.status, 200);

  // 4. Stale eviction in getActiveDrivers must clear snapToRoads buffer (regression test)
  clearDriverBuffer('stale-drv-1');
  activeDrivers.clear();
  await snapDriverCoordinate('stale-drv-1', { latitude: 10.05, longitude: 76.61 });
  assert.equal(getBufferCount(), 1);
  activeDrivers.set('stale-drv-1', {
    driverId: 'stale-drv-1',
    socketId: 'sock-1',
    coordinate: { latitude: 10.05, longitude: 76.61 },
    isAvailable: true,
    lastSeen: Date.now() - (STALE_DRIVER_TTL_MS + 5000),
  });
  const list = getActiveDrivers();
  assert.equal(list.length, 0);
  assert.equal(getBufferCount(), 0);

  // 5. Socket.IO integration: driver:register, driver:ping, customer:subscribe_nearby, driver:offline
  const drvSock = await connectSocketIO(port);
  const custSock = await connectSocketIO(port);

  try {
    drvSock.emit('driver:register', { driverId: 'int-drv-1', category: 'auto', isAvailable: true });
    drvSock.emit('driver:ping', {
      driverId: 'int-drv-1',
      latitude: 10.054,
      longitude: 76.618,
      category: 'auto',
      isAvailable: true,
    });

    // Wait briefly for async ping processing then subscribe nearby
    await new Promise((r) => setTimeout(r, 50));
    const snapPromise = custSock.waitForEvent('drivers:nearby_snapshot');
    custSock.emit('customer:subscribe_nearby', { latitude: 10.054, longitude: 76.618, radiusKm: 15 });
    const snap = await snapPromise;
    assert.equal(snap.drivers.some((d) => d.driverId === 'int-drv-1'), true);

    const removedPromise = custSock.waitForEvent('driver:removed');
    drvSock.emit('driver:offline', { driverId: 'int-drv-1' });
    const removed = await removedPromise;
    assert.equal(removed.driverId, 'int-drv-1');
    assert.equal(getBufferCount(), 0);

    // 6. POST /api/rides/status-update with ACCEPTED / CANCELLED emits driver:ride_taken to drivers room
    drvSock.emit('driver:register', { driverId: 'int-drv-2', category: 'auto', isAvailable: true });
    await new Promise((r) => setTimeout(r, 40));

    const takenOnAccepted = drvSock.waitForEvent('driver:ride_taken');
    const accRes = await fetch(`http://127.0.0.1:${port}/api/rides/status-update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rideId: 'ride-taken-1',
        status: 'ACCEPTED',
        driverId: 'drv-winner-1',
        driverName: 'Winner Driver',
      }),
    });
    assert.equal(accRes.status, 200);
    const takenPayload = await takenOnAccepted;
    assert.equal(takenPayload.rideId, 'ride-taken-1');
    assert.equal(takenPayload.status, 'ACCEPTED');
    assert.equal(takenPayload.driverId, 'drv-winner-1');

    const takenOnCancelled = drvSock.waitForEvent('driver:ride_taken');
    const cancRes = await fetch(`http://127.0.0.1:${port}/api/rides/status-update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rideId: 'ride-taken-2',
        status: 'CANCELLED',
        driverId: '',
      }),
    });
    assert.equal(cancRes.status, 200);
    const cancPayload = await takenOnCancelled;
    assert.equal(cancPayload.rideId, 'ride-taken-2');
    assert.equal(cancPayload.status, 'CANCELLED');

    let emittedOnInProgress = false;
    drvSock.waitForEvent('driver:ride_taken', 150).then(() => {
      emittedOnInProgress = true;
    }).catch(() => {});
    const progRes = await fetch(`http://127.0.0.1:${port}/api/rides/status-update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rideId: 'ride-taken-1', status: 'IN_PROGRESS', driverId: 'drv-winner-1' }),
    });
    assert.equal(progRes.status, 200);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(emittedOnInProgress, false);

    // 7. POST /api/rides/dispatch with explicit empty driverIds: [] must NOT leak to online drivers
    let offerReceivedOnEmptyDispatch = false;
    drvSock.waitForEvent('driver:ride_offer', 200).then(() => {
      offerReceivedOnEmptyDispatch = true;
    }).catch(() => {});

    const emptyDispatchRes = await fetch(`http://127.0.0.1:${port}/api/rides/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rideId: 'pink-none', driverIds: [] }),
    });
    assert.equal(emptyDispatchRes.status, 200);
    const emptyDispatchJson = await emptyDispatchRes.json();
    assert.equal(emptyDispatchJson.success, true);
    assert.equal(emptyDispatchJson.dispatchedTo, 0);
    assert.equal(emptyDispatchJson.message, 'No eligible nearby drivers matched');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(offerReceivedOnEmptyDispatch, false);
  } finally {
    await drvSock.close();
    await custSock.close();
  }
});

test('Socket.IO handlers tolerate null/undefined payloads without crashing and filter nearby updates', async (t) => {
  const testServer = http.createServer();
  const testIo = new Server(testServer, { transports: ['websocket', 'polling'] });
  const control = initTelemetrySockets(testIo);

  await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
  const port = testServer.address().port;

  t.after(async () => {
    control.stop();
    await new Promise((resolve) => testIo.close(resolve));
  });

  const sock = await connectSocketIO(port);
  const nearCust = await connectSocketIO(port);
  const farCust = await connectSocketIO(port);

  try {
    const events = [
      'ride:join',
      'ride:leave',
      'customer:subscribe_nearby',
      'driver:register',
      'driver:offline',
      'driver:accept',
      'driver:decline',
      'ride:send_chat',
      'ride:complete',
      'driver:ping',
    ];

    for (const ev of events) {
      sock.emit(ev, null);
      sock.emit(ev, undefined);
      sock.emit(ev, 'invalid-primitive');
    }

    await new Promise((r) => setTimeout(r, 80));

    // Verify normal event handling and per-subscriber nearbyFilter after malformed payloads
    const nearSnap = nearCust.waitForEvent('drivers:nearby_snapshot');
    nearCust.emit('customer:subscribe_nearby', { latitude: 10.054, longitude: 76.618, radiusKm: 5 });
    await nearSnap;

    const farSnap = farCust.waitForEvent('drivers:nearby_snapshot');
    farCust.emit('customer:subscribe_nearby', { latitude: 9.931, longitude: 76.267, radiusKm: 5 });
    await farSnap;

    let farReceived = false;
    farCust.waitForEvent('drivers:nearby_update', 200).then(() => {
      farReceived = true;
    }).catch(() => {});

    const nearUpdatePromise = nearCust.waitForEvent('drivers:nearby_update');
    sock.emit('driver:register', { driverId: 'safe-drv-1', category: 'auto', isAvailable: true });
    sock.emit('driver:ping', {
      driverId: 'safe-drv-1',
      latitude: 10.054,
      longitude: 76.618,
      category: 'auto',
      isAvailable: true,
    });

    const nearUpdate = await nearUpdatePromise;
    assert.equal(nearUpdate.driverId, 'safe-drv-1');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(farReceived, false);
  } finally {
    await sock.close();
    await nearCust.close();
    await farCust.close();
    activeDrivers.delete('safe-drv-1');
    clearDriverBuffer('safe-drv-1');
  }
});
