/* Auth client regression tests with no native modules, credentials or network. */
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, '../src/services/apiClient.ts'), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

function mockClient(fetch, apiUrl = 'https://synthetic.invalid/api') {
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module, exports: module.exports,
    require(name) {
      if (name === 'react-native') return { Platform: { OS: 'web' } };
      if (name === 'expo-constants') return {};
      throw new Error('Unexpected import: ' + name);
    },
    process: { env: { EXPO_PUBLIC_API_URL: apiUrl } },
    fetch, Headers, Response, AbortController, setTimeout, clearTimeout, console, __DEV__: false,
  });
  return module.exports;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test('never retries old account request using new account credentials', async () => {
  const first = deferred();
  const calls = [];
  const api = mockClient((url, options) => {
    calls.push([url, options.headers.get('Authorization')]);
    return first.promise;
  });
  api.setAuthToken('alice-access');
  api.setRefreshToken('alice-refresh');
  const pending = api.authenticatedFetch('https://synthetic.invalid/api/customer/profile/', { method: 'POST', body: '{}' });
  api.setAuthToken(null);
  api.setRefreshToken(null);
  api.setAuthToken('bob-access');
  api.setRefreshToken('bob-refresh');
  first.resolve(new Response('{}', { status: 401 }));
  await assert.rejects(pending, /session changed/);
  assert.deepEqual(calls, [['https://synthetic.invalid/api/customer/profile/', 'Bearer alice-access']]);
});

test('concurrent 401 requests share one refresh and retry only within same session', async () => {
  let refreshes = 0;
  let retries = 0;
  const gate = deferred();
  const api = mockClient(async (url, options) => {
    if (url.endsWith('/auth/refresh/')) {
      refreshes++;
      await gate.promise;
      return new Response(JSON.stringify({ token: 'renewed-access', refresh_token: 'renewed-refresh', user: { id: 'synthetic' } }), { status: 200 });
    }
    if (options.headers.get('Authorization') === 'Bearer renewed-access') {
      retries++;
      return new Response('{}', { status: 200 });
    }
    return new Response('{}', { status: 401 });
  });
  api.setAuthToken('old-access');
  api.setRefreshToken('old-refresh');
  const a = api.authenticatedFetch('https://synthetic.invalid/api/a/', {});
  const b = api.authenticatedFetch('https://synthetic.invalid/api/b/', {});
  gate.resolve();
  const results = await Promise.all([a, b]);
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  assert.equal(refreshes, 1);
  assert.equal(retries, 2);
  assert.equal(api.getRefreshToken(), 'renewed-refresh');
});

test('a delayed refresh cannot restore a logged-out session', async () => {
  const gate = deferred();
  const api = mockClient(async () => {
    await gate.promise;
    return new Response(JSON.stringify({ token: 'renewed-access', refresh_token: 'renewed-refresh', user: { id: 'synthetic' } }), { status: 200 });
  });
  api.setAuthToken('old-access');
  api.setRefreshToken('old-refresh');
  const pending = api.refreshAuthSession();
  api.setAuthToken(null);
  api.setRefreshToken(null);
  gate.resolve();
  assert.equal(await pending, false);
  assert.equal(api.getAuthToken(), null);
  assert.equal(api.getRefreshToken(), null);
});


test('unconfigured release builds and non-HTTPS endpoints cannot send credentials', async () => {
  for (const configured of ['', 'http://synthetic.invalid/api']) {
    let calls = 0;
    const api = mockClient(async () => { calls++; return new Response(''); }, configured);
    api.setAuthToken('synthetic-access');
    api.setRefreshToken('synthetic-refresh');
    await assert.rejects(() => api.authenticatedFetch('https://synthetic.invalid/api/customer/profile/', {}), /not configured/);
    assert.equal(await api.refreshAuthSession(), false);
    assert.equal(calls, 0);
  }
});
