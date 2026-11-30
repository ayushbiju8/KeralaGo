const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');

const { computeDrivingRoute } = require('../src/services/googleRoutesService');

test('computeDrivingRoute passes explicit 5000ms timeout and maps response', async () => {
  const originalKey = process.env.GOOGLE_MAPS_API_KEY;
  const originalPost = axios.post;
  process.env.GOOGLE_MAPS_API_KEY = 'test-fake-key';

  let capturedConfig = null;
  axios.post = async (_url, _body, config) => {
    capturedConfig = config;
    return {
      data: {
        routes: [
          {
            duration: '725s',
            distanceMeters: 6420,
            polyline: { encodedPolyline: 'abc_encoded_polyline' },
          },
        ],
      },
    };
  };

  try {
    const result = await computeDrivingRoute(
      { latitude: 10.054, longitude: 76.618 },
      { latitude: 10.027, longitude: 76.308 },
    );
    assert.equal(capturedConfig.timeout, 5000);
    assert.equal(result.durationSeconds, 725);
    assert.equal(result.distanceKm, 6.42);
    assert.equal(result.etaMinutes, 13);
    assert.equal(result.encodedPolyline, 'abc_encoded_polyline');
  } finally {
    axios.post = originalPost;
    if (originalKey === undefined) delete process.env.GOOGLE_MAPS_API_KEY;
    else process.env.GOOGLE_MAPS_API_KEY = originalKey;
  }
});

test('computeDrivingRoute rejects cleanly on timeout or empty routes', async () => {
  const originalKey = process.env.GOOGLE_MAPS_API_KEY;
  const originalPost = axios.post;
  process.env.GOOGLE_MAPS_API_KEY = 'test-fake-key';

  axios.post = async () => {
    const err = new Error('timeout of 5000ms exceeded');
    err.code = 'ECONNABORTED';
    throw err;
  };

  try {
    await assert.rejects(
      () => computeDrivingRoute({ latitude: 10.05, longitude: 76.61 }, { latitude: 10.02, longitude: 76.30 }),
      /timeout/i,
    );

    axios.post = async () => ({ data: { routes: [] } });
    await assert.rejects(
      () => computeDrivingRoute({ latitude: 10.05, longitude: 76.61 }, { latitude: 10.02, longitude: 76.30 }),
      /No route found/,
    );
  } finally {
    axios.post = originalPost;
    if (originalKey === undefined) delete process.env.GOOGLE_MAPS_API_KEY;
    else process.env.GOOGLE_MAPS_API_KEY = originalKey;
  }
});
