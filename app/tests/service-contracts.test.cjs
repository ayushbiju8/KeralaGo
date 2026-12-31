const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

// Exercise the real TypeScript service implementation without booting native
// React Native or calling the backend. Dependencies are explicit synthetic stubs.
function loadService(relativePath, stubs = {}) {
  const fullPath = path.resolve(__dirname, '../src', relativePath);
  const source = fs.readFileSync(fullPath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const serviceModule = { exports: {} };
  const requireStub = (name) => {
    if (!Object.hasOwn(stubs, name)) throw new Error(`Missing test stub: ${name}`);
    return stubs[name];
  };
  const compile = new Function('module', 'exports', 'require', outputText);
  compile(serviceModule, serviceModule.exports, requireStub);
  return serviceModule.exports;
}

function syntheticApi(response) {
  const calls = [];
  const call = (method) => async (endpoint, body) => {
    calls.push({ method, endpoint, body });
    return response;
  };
  return { calls, apiGet: call('GET'), apiPost: call('POST'), apiPatch: call('PATCH'), apiDelete: call('DELETE') };
}

const paid = { data: { success: true, status: 'PAID' }, error: null, fromDb: true };
const fakeFailure = { data: null, error: 'Payment pending', fromDb: false };

test('confirmed driver cash collection is sent to the selected ride only', async () => {
  const api = syntheticApi(paid);
  const payment = loadService('services/paymentService.ts', { './apiClient': api, 'react-native': { Platform: { OS: 'android' } } });
  await payment.confirmCashCollection('synthetic-ride-a');
  assert.deepEqual(api.calls, [{ method: 'POST', endpoint: '/rides/synthetic-ride-a/confirm-cash/', body: {} }]);
});

test('frontend payment verification does not report success on failed/pending response', async () => {
  const api = syntheticApi(fakeFailure);
  const payment = loadService('services/paymentService.ts', { './apiClient': api, 'react-native': { Platform: { OS: 'android' } } });
  await assert.rejects(() => payment.verifyRazorpayPayment({
    razorpay_order_id: 'synthetic-order', razorpay_payment_id: 'synthetic-payment',
    razorpay_signature: 'synthetic-invalid-signature', purpose: 'RIDE_PAYMENT', rideId: 'synthetic-ride-a',
  }), /Payment pending/);
  assert.equal(api.calls[0].endpoint, '/payments/verify/');
});

test('a pending payment response never confirms captured funds', async () => {
  const api = syntheticApi({data: {success: true, status: 'pending', paymentStatus: 'PENDING'}, error: null});
  const payment = loadService('services/paymentService.ts', { './apiClient': api, 'react-native': { Platform: { OS: 'android' } } });
  await assert.rejects(() => payment.verifyRazorpayPayment({razorpay_order_id: 'synthetic-order', razorpay_payment_id: 'synthetic-payment', razorpay_signature: 'synthetic-signature', purpose: 'RIDE_PAYMENT'}), /not been verified/);
});

test('customer cancellation targets the ride ID selected by the caller', async () => {
  const api = syntheticApi({ data: { success: true }, error: null, fromDb: true });
  const trips = loadService('services/tripService.ts', { './apiClient': api });
  await trips.cancelRide('synthetic-ride-b', 'Changed plans');
  assert.deepEqual(api.calls, [{ method: 'POST', endpoint: '/rides/synthetic-ride-b/cancel/', body: { reason: 'Changed plans' } }]);
});

test('empty/failed trip history is not labeled as live database data', async () => {
  const api = syntheticApi({ data: [], error: 'Network unavailable', fromDb: false });
  const trips = loadService('services/tripService.ts', { './apiClient': api });
  const result = await trips.fetchCustomerTrips('completed');
  assert.equal(result.isLiveDb, false);
  assert.deepEqual(result.trips, []);
  assert.equal(api.calls[0].endpoint, '/customer/trips/?status=completed');
});

test('route polyline decoding and map interpolation preserve endpoint geometry', () => {
  const { decodePolyline } = loadService('utils/decodePolyline.ts');
  const { lerpCoordinate, computeBoundingRegion } = loadService('utils/geoMath.ts');
  const points = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  assert.deepEqual(points, [
    { latitude: 38.5, longitude: -120.2 },
    { latitude: 40.7, longitude: -120.95 },
    { latitude: 43.252, longitude: -126.453 },
  ]);
  assert.deepEqual(lerpCoordinate(points[0], points[1], 0), points[0]);
  assert.deepEqual(lerpCoordinate(points[0], points[1], 1), points[1]);
  const region = computeBoundingRegion(points);
  assert(region.latitudeDelta >= 4.752 && region.longitudeDelta >= 6.253);
});


test('web payment checkout does not create an unsupported order', async () => {
  const api = syntheticApi(paid);
  const payment = loadService('services/paymentService.ts', {
    './apiClient': api, 'react-native': { Platform: { OS: 'web' } },
  });
  await assert.rejects(() => payment.createPaymentOrder({ amount: 200, purpose: 'RIDE_PAYMENT', rideId: 'synthetic-ride-a' }), /requires the mobile app/);
  assert.deepEqual(api.calls, []);
});

test('mobile retry sends stable selected-ride payment idempotency key', async () => {
  const api = syntheticApi(paid);
  const payment = loadService('services/paymentService.ts', {
    './apiClient': api, 'react-native': { Platform: { OS: 'android' } },
  });
  const input = { amount: 200, purpose: 'RIDE_PAYMENT', rideId: 'synthetic-ride-a' };
  await payment.createPaymentOrder(input);
  await payment.createPaymentOrder(input);
  assert.equal(api.calls[0].endpoint, '/payments/create-order/');
  assert.equal(api.calls[0].body.ride_id, 'synthetic-ride-a');
  assert.equal(api.calls[0].body.idempotency_key, api.calls[1].body.idempotency_key);
  assert(api.calls[0].body.idempotency_key);
});

test('booking sends server-issued quote and customer discovery defaults to 2 km', async () => {
  const api = syntheticApi({ data: {}, error: null, fromDb: true });
  const trips = loadService('services/tripService.ts', { './apiClient': api });
  const input = { category: 'Auto', pickup: { address: 'Synthetic A', lat: 10.01, lng: 76.01 },
    destination: { address: 'Synthetic B', lat: 10.02, lng: 76.02 }, quoteId: 'synthetic-quote', paymentMethod: 'COD' };
  await trips.requestRide(input);
  assert.equal(api.calls[0].endpoint, '/rides/request/');
  assert.equal(api.calls[0].body.quoteId, 'synthetic-quote');
  assert(!Object.hasOwn(api.calls[0].body, 'fare'));
  await trips.fetchNearbyDrivers(10.01, 76.01);
  assert.match(api.calls[1].endpoint, /radius=2(?:&|$)/);
});

test('OTP verification forwards issued challenge ID and normalized email', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ success: true, token: 'synthetic-access', refresh_token: 'synthetic-refresh' }), { status: 200 });
  });
  const auth = loadService('services/authApi.ts', { './apiClient': { API_BASE_URL: 'http://127.0.0.1:9/api' } });
  const result = await auth.verifyOtpApi({ email: ' TEST@EXAMPLE.INVALID ', otp: '123456', challengeId: 'synthetic-challenge' });
  assert.equal(calls[0].url, 'http://127.0.0.1:9/api/auth/verify-otp/');
  assert.equal(calls[0].body.challenge_id, 'synthetic-challenge');
  assert.equal(calls[0].body.email, 'test@example.invalid');
  assert.equal(result.refresh_token, 'synthetic-refresh');
});

test('profile read is authenticated to current principal and has no caller identity selectors', async () => {
  const requests = [];
  const auth = loadService('services/authApi.ts', { './apiClient': {
    API_BASE_URL: 'http://127.0.0.1:9/api', getAuthToken: () => 'synthetic-token',
    authenticatedFetch: async (url, options) => {
      requests.push({ url, headers: options.headers });
      return new Response(JSON.stringify({ id: 'synthetic-user', role: 'USER' }), { status: 200 });
    },
  } });
  assert.equal((await auth.fetchUserProfileApi()).id, 'synthetic-user');
  assert.deepEqual(requests, [{ url: 'http://127.0.0.1:9/api/auth/profile/', headers: { Authorization: 'Bearer synthetic-token' } }]);
});
