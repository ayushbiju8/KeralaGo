// Loaded only via --require before node:test. Real provider requests are not tests.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

if (fs.existsSync(path.resolve(__dirname, '../.env'))) {
  throw new Error('CI refuses telemetry-engine/.env; use a fresh checkout');
}
Object.assign(process.env, {
  NODE_ENV: 'test',
  TELEMETRY_INTERNAL_SECRET: 'ci-telemetry-secret-not-real-914f0a',
  DJANGO_API_URL: 'http://127.0.0.1:9/api',
  GOOGLE_MAPS_API_KEY: '',
  ALLOWED_ORIGIN: 'http://127.0.0.1:8081',
});
const allowedHosts = new Set(['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1']);
const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // Node normalizes net.connect options to an array with an options object.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === 'object' && first !== null
    ? first.host
    : typeof first === 'number' ? args[1] : undefined;
  if (host && typeof host !== 'function' && !allowedHosts.has(host)) {
    process.exitCode = 1; // An app that catches the exception must still fail CI.
    throw new Error('CI blocked non-loopback network traffic; mock the provider');
  }
  return originalConnect.apply(this, args);
};
