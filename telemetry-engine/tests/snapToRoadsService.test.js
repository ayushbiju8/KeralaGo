const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');

const {
  snapDriverCoordinate,
  clearDriverBuffer,
  getBufferCount,
  resetRateLimitCooldown,
} = require('../src/services/snapToRoadsService');

test('snapDriverCoordinate buffers up to 5 points and clearDriverBuffer removes entry', async () => {
  const originalKey = process.env.GOOGLE_MAPS_API_KEY;
  delete process.env.GOOGLE_MAPS_API_KEY;
  clearDriverBuffer('drv-buf-1');

  for (let i = 0; i < 7; i++) {
    const res = await snapDriverCoordinate('drv-buf-1', {
      latitude: 10.05 + i * 0.001,
      longitude: 76.61 + i * 0.001,
    });
    assert.equal(res.isSnapped, false);
    assert.equal(res.latitude, 10.05 + i * 0.001);
  }

  assert.equal(getBufferCount() >= 1, true);
  clearDriverBuffer('drv-buf-1');
  assert.equal(getBufferCount(), 0);

  if (originalKey !== undefined) process.env.GOOGLE_MAPS_API_KEY = originalKey;
});

test('snapDriverCoordinate rejects invalid coords without creating buffer', async () => {
  clearDriverBuffer('drv-invalid');
  const res = await snapDriverCoordinate('drv-invalid', { latitude: NaN, longitude: 76.6 });
  assert.equal(res.isSnapped, false);
  assert.equal(getBufferCount(), 0);
});

test('snapDriverCoordinate enforces 429 rate-limit circuit breaker and falls back gracefully', async () => {
  const originalKey = process.env.GOOGLE_MAPS_API_KEY;
  const originalGet = axios.get;
  process.env.GOOGLE_MAPS_API_KEY = 'test-fake-key';
  resetRateLimitCooldown();
  clearDriverBuffer('drv-rate-1');

  let callCount = 0;
  axios.get = async () => {
    callCount += 1;
    const err = new Error('Too Many Requests');
    err.response = { status: 429 };
    throw err;
  };

  try {
    // 1st point: <2 points -> skips axios
    await snapDriverCoordinate('drv-rate-1', { latitude: 10.05, longitude: 76.61 });
    assert.equal(callCount, 0);

    // 2nd point: triggers axios -> 429 activates circuit breaker
    const res2 = await snapDriverCoordinate('drv-rate-1', { latitude: 10.051, longitude: 76.611 });
    assert.equal(res2.isSnapped, false);
    assert.equal(callCount, 1);

    // 3rd point: within 60s cooldown -> must NOT call axios.get
    const res3 = await snapDriverCoordinate('drv-rate-1', { latitude: 10.052, longitude: 76.612 });
    assert.equal(res3.isSnapped, false);
    assert.equal(callCount, 1);
  } finally {
    axios.get = originalGet;
    clearDriverBuffer('drv-rate-1');
    resetRateLimitCooldown();
    if (originalKey === undefined) delete process.env.GOOGLE_MAPS_API_KEY;
    else process.env.GOOGLE_MAPS_API_KEY = originalKey;
  }
});
