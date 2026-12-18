import assert from 'node:assert/strict';
import test from 'node:test';

const previousApiUrl = process.env.EXPO_PUBLIC_API_URL;
process.env.EXPO_PUBLIC_API_URL = 'http://127.0.0.1:3000/api';
const api = await import('../api.js?api-tests');
if (previousApiUrl === undefined) delete process.env.EXPO_PUBLIC_API_URL;
else process.env.EXPO_PUBLIC_API_URL = previousApiUrl;

function mockFetch(t, handler) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('authentication methods unwrap valid sessions and attach bearer tokens', async (t) => {
  const calls = [];
  mockFetch(t, async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith('/auth/register')) {
      return jsonResponse({ data: { token: 'session-token', user: { id: 'user-1' } } }, 201);
    }
    if (String(url).endsWith('/auth/login')) {
      return jsonResponse({ token: 'login-token', user: { id: 'user-1' } });
    }
    return jsonResponse({ data: { user: { id: 'user-1' } } });
  });

  const session = await api.registerAccount({ fullName: 'Demo User', email: 'demo@example.test', password: 'password123' });
  assert.equal(session.token, 'session-token');
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    fullName: 'Demo User',
    email: 'demo@example.test',
    password: 'password123',
  });

  api.setAuthToken('session-token');
  const user = await api.getCurrentUser();
  assert.equal(user.id, 'user-1');
  assert.equal(calls[1].options.headers.Authorization, 'Bearer session-token');

  const loggedIn = await api.loginAccount({ email: 'demo@example.test', password: 'password123' });
  assert.equal(loggedIn.token, 'login-token');
  assert.equal(calls[2].options.method, 'POST');
  await api.logoutAccount();
  assert.equal(calls[3].url, 'http://127.0.0.1:3000/api/auth/logout');
  assert.equal(calls[3].options.headers.Authorization, 'Bearer session-token');
  api.setAuthToken('');
});

test('authentication errors preserve useful server messages', async (t) => {
  mockFetch(t, async () => jsonResponse({ message: 'Akun tidak valid.' }, 401));
  await assert.rejects(api.loginAccount({ email: 'bad@example.test', password: 'bad-password' }), /Akun tidak valid/);
});

test('emergency request responses are normalized for the UI', async (t) => {
  mockFetch(t, async () => jsonResponse({ data: [
    { id: 'MR-1', status: 'submitted', createdAt: 'invalid-date', pickup: { address: 'Jalan Demo' } },
    { id: 'MR-2', status: 'completed', location: 'Lokasi lama' },
  ] }));

  const requests = await api.getEmergencyRequests();
  assert.deepEqual(requests, [
    { id: 'MR-1', date: 'invalid-date', status: 'Terkirim', place: 'Jalan Demo', tone: 'red' },
    { id: 'MR-2', date: 'Waktu tidak tersedia', status: 'Selesai', place: 'Lokasi lama', tone: 'green' },
  ]);
});

test('emergency request creation sends the backend contract', async (t) => {
  let captured;
  mockFetch(t, async (url, options) => {
    captured = { url: String(url), options };
    return jsonResponse({ data: { id: 'MR-3', status: 'submitted', pickup: { address: 'Alamat uji' } } }, 201);
  });

  const result = await api.createEmergencyRequest({ patient: 'Demo', condition: 'Uji', location: 'Alamat uji', notes: '' });
  assert.equal(captured.url, 'http://127.0.0.1:3000/api/emergency-requests');
  assert.equal(captured.options.method, 'POST');
  assert.deepEqual(JSON.parse(captured.options.body), {
    patient: { name: 'Demo', condition: 'Uji' },
    pickup: { address: 'Alamat uji' },
    notes: '',
    status: 'submitted',
  });
  assert.equal(result.place, 'Alamat uji');
});

test('healthcare facility search encodes terms and normalizes optional fields', async (t) => {
  let requestedUrl = '';
  mockFetch(t, async (url) => {
    requestedUrl = String(url);
    return jsonResponse({ data: [{ id: 7, name: 'Klinik Demo', emergencyServices: ['IGD', 24] }] });
  });

  const facilities = await api.getHealthcareFacilities('klinik & igd');
  assert.equal(requestedUrl, 'http://127.0.0.1:3000/api/healthcare-facilities?q=klinik%20%26%20igd');
  assert.deepEqual(facilities, [{
    id: '7',
    name: 'Klinik Demo',
    address: 'Alamat belum tersedia',
    phone: '',
    services: ['IGD', '24'],
    isSample: false,
  }]);
});

test('Todo List methods use JSONPlaceholder and expected HTTP methods', async (t) => {
  const calls = [];
  mockFetch(t, async (url, options) => {
    calls.push({ url: String(url), options });
    const method = options.method || 'GET';
    return jsonResponse(method === 'GET' ? [{ id: 1, title: 'Demo' }] : { id: 2, ...JSON.parse(options.body) });
  });

  assert.equal((await api.getTodos()).length, 1);
  assert.equal((await api.createTodo('Uji')).title, 'Uji');
  assert.equal((await api.updateTodoStatus(2, true)).completed, true);
  assert.equal(calls[0].url, 'https://jsonplaceholder.typicode.com/todos?_limit=10');
  assert.equal(calls[1].options.method, 'POST');
  assert.equal(calls[2].options.method, 'PATCH');
});

test('misconfigured API URL fails before making a network request', async () => {
  const previous = process.env.EXPO_PUBLIC_API_URL;
  delete process.env.EXPO_PUBLIC_API_URL;
  try {
    const unconfiguredApi = await import('../api.js?api-unconfigured-test');
    await assert.rejects(unconfiguredApi.getEmergencyRequests(), /EXPO_PUBLIC_API_URL/);
  } finally {
    if (previous === undefined) delete process.env.EXPO_PUBLIC_API_URL;
    else process.env.EXPO_PUBLIC_API_URL = previous;
  }
});

test('push API methods send authenticated platform and notification payloads', async (t) => {
  const calls = [];
  mockFetch(t, async (url, options) => {
    calls.push({ url: String(url), options });
    return jsonResponse({ data: { registered: true } });
  });

  api.setAuthToken('push-session');
  await api.registerPushToken('ExpoPushToken[unit_test]', 'android');
  await api.sendTestPushNotification('Judul demo', 'Isi notifikasi', { screen: 'history' });
  api.setAuthToken('');

  assert.equal(calls[0].url, 'http://127.0.0.1:3000/api/push-tokens');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer push-session');
  assert.deepEqual(JSON.parse(calls[0].options.body), { token: 'ExpoPushToken[unit_test]', platform: 'android' });
  assert.equal(calls[1].url, 'http://127.0.0.1:3000/api/push-notifications/test');
  assert.deepEqual(JSON.parse(calls[1].options.body), { title: 'Judul demo', body: 'Isi notifikasi', data: { screen: 'history' } });
});

test('malformed API response payloads are rejected with clear errors', async (t) => {
  mockFetch(t, async () => jsonResponse({ data: { unexpected: true } }));
  await assert.rejects(api.getEmergencyRequests(), /daftar permintaan harus berupa array/i);
});