import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';

const backendDirectory = path.dirname(fileURLToPath(import.meta.url));
const serverFile = path.join(backendDirectory, '..', 'server.js');
const facilitiesFile = path.join(backendDirectory, '..', 'data', 'healthcare-facilities.json');
let temporaryDirectory;
let baseUrl;
let serverProcess;
let serverLogs = '';
let testUser;
let userToken;
let emergencyRequest;

async function findAvailablePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())));
  return port;
}

async function request(pathname, { method = 'GET', token, body, rawBody } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined || rawBody !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = text;
  }
  return { status: response.status, headers: response.headers, payload };
}

before(async () => {
  temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'medrespons-api-test-'));
  const port = await findAvailablePort();
  baseUrl = `http://127.0.0.1:${port}/api`;
  serverProcess = spawn(process.execPath, [serverFile], {
    cwd: backendDirectory,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_FILE: path.join(temporaryDirectory, 'emergency-requests.json'),
      USERS_FILE: path.join(temporaryDirectory, 'users.json'),
      FACILITIES_FILE: facilitiesFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProcess.stdout.on('data', (chunk) => { serverLogs += chunk.toString(); });
  serverProcess.stderr.on('data', (chunk) => { serverLogs += chunk.toString(); });

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (serverProcess.exitCode !== null) throw new Error(`Backend exited before startup.\n${serverLogs}`);
    try {
      const health = await request('/health');
      if (health.status === 200) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`Backend did not become ready.\n${serverLogs}`);
});

after(async () => {
  if (serverProcess && serverProcess.exitCode === null) {
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 3000);
      serverProcess.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
      serverProcess.kill();
    });
  }
  if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
});

test('health endpoint and unknown route return stable JSON responses', async () => {
  const health = await request('/health');
  assert.equal(health.status, 200);
  assert.equal(health.payload.status, 'ok');
  assert.equal(health.payload.service, 'medrespons-backend');

  const missing = await request('/does-not-exist');
  assert.equal(missing.status, 404);
  assert.equal(missing.payload.error, 'NotFound');
});

test('healthcare facilities are public and searchable', async () => {
  const all = await request('/healthcare-facilities');
  assert.equal(all.status, 200);
  assert.ok(all.payload.count > 0);
  assert.match(all.payload.notice, /demonstrasi/i);

  const searchTerm = all.payload.data[0].name.split(/\s+/)[0];
  const filtered = await request(`/healthcare-facilities?q=${encodeURIComponent(searchTerm)}`);
  assert.equal(filtered.status, 200);
  assert.ok(filtered.payload.count > 0);
  assert.ok(filtered.payload.data.every((facility) => facility.name.toLowerCase().includes(searchTerm.toLowerCase())
    || facility.address.toLowerCase().includes(searchTerm.toLowerCase())
    || (facility.emergencyServices || []).join(' ').toLowerCase().includes(searchTerm.toLowerCase())));
});

test('registration, duplicate protection, login, and profile authentication work', async () => {
  const invalid = await request('/auth/register', { method: 'POST', body: { email: 'invalid', password: 'short' } });
  assert.equal(invalid.status, 400);

  testUser = {
    fullName: 'Automated Demo Test',
    email: `test-${randomUUID()}@example.test`,
    password: 'DemoPassword123',
  };
  const registration = await request('/auth/register', { method: 'POST', body: testUser });
  assert.equal(registration.status, 201);
  assert.ok(registration.payload.data.token);
  assert.equal(registration.payload.data.user.email, testUser.email);
  assert.equal('passwordHash' in registration.payload.data.user, false);
  userToken = registration.payload.data.token;

  const duplicate = await request('/auth/register', { method: 'POST', body: testUser });
  assert.equal(duplicate.status, 409);

  const wrongPassword = await request('/auth/login', {
    method: 'POST',
    body: { email: testUser.email, password: 'WrongPassword123' },
  });
  assert.equal(wrongPassword.status, 401);

  const login = await request('/auth/login', {
    method: 'POST',
    body: { email: testUser.email.toUpperCase(), password: testUser.password },
  });
  assert.equal(login.status, 200);
  assert.ok(login.payload.data.token);

  const unauthorized = await request('/auth/me');
  assert.equal(unauthorized.status, 401);
  const profile = await request('/auth/me', { token: userToken });
  assert.equal(profile.status, 200);
  assert.equal(profile.payload.data.user.id, registration.payload.data.user.id);
});

test('emergency requests validate input, persist, filter, and remain owner-scoped', async () => {
  const unauthorized = await request('/emergency-requests');
  assert.equal(unauthorized.status, 401);

  const invalid = await request('/emergency-requests', {
    method: 'POST',
    token: userToken,
    body: { patient: { name: '', condition: 'Uji' }, pickup: { address: 'Alamat uji' } },
  });
  assert.equal(invalid.status, 400);

  const created = await request('/emergency-requests', {
    method: 'POST',
    token: userToken,
    body: {
      patient: { name: 'Demo User', condition: 'Automated test only' },
      pickup: { address: 'Alamat pengujian' },
      notes: 'Data sementara untuk testing',
    },
  });
  assert.equal(created.status, 201);
  assert.match(created.headers.get('location'), /\/api\/emergency-requests\//);
  emergencyRequest = created.payload.data;

  const detail = await request(`/emergency-requests/${encodeURIComponent(emergencyRequest.id)}`, { token: userToken });
  assert.equal(detail.status, 200);
  assert.equal(detail.payload.data.pickup.address, 'Alamat pengujian');

  const list = await request('/emergency-requests', { token: userToken });
  assert.equal(list.status, 200);
  assert.equal(list.payload.count, 1);
  assert.equal(list.payload.data[0].id, emergencyRequest.id);

  const statusFiltered = await request('/emergency-requests?status=completed', { token: userToken });
  assert.equal(statusFiltered.status, 200);
  assert.equal(statusFiltered.payload.count, 0);

  const secondRegistration = await request('/auth/register', {
    method: 'POST',
    body: { fullName: 'Other User', email: `other-${randomUUID()}@example.test`, password: 'OtherPassword123' },
  });
  assert.equal(secondRegistration.status, 201);
  const otherToken = secondRegistration.payload.data.token;
  assert.equal((await request('/emergency-requests', { token: otherToken })).payload.count, 0);
  assert.equal((await request(`/emergency-requests/${emergencyRequest.id}`, { token: otherToken })).status, 404);

  const savedRequests = JSON.parse(await readFile(path.join(temporaryDirectory, 'emergency-requests.json'), 'utf8'));
  assert.equal(savedRequests.length, 1);
  assert.equal(savedRequests[0].id, emergencyRequest.id);
  const savedUsers = JSON.parse(await readFile(path.join(temporaryDirectory, 'users.json'), 'utf8'));
  assert.ok(savedUsers[0].passwordHash);
  assert.notEqual(savedUsers[0].passwordHash, testUser.password);
});

test('push endpoints require authentication and validate tokens without sending external pushes', async () => {
  const unauthorized = await request('/push-tokens', {
    method: 'POST',
    body: { token: 'ExpoPushToken[test-token]', platform: 'android' },
  });
  assert.equal(unauthorized.status, 401);

  const noRegisteredDevice = await request('/push-notifications/test', {
    method: 'POST',
    token: userToken,
    body: { title: 'Test', body: 'Test message' },
  });
  assert.equal(noRegisteredDevice.status, 409);

  const invalidToken = await request('/push-tokens', {
    method: 'POST',
    token: userToken,
    body: { token: 'not-an-expo-token', platform: 'android' },
  });
  assert.equal(invalidToken.status, 400);

  const invalidPlatform = await request('/push-tokens', {
    method: 'POST',
    token: userToken,
    body: { token: 'ExpoPushToken[test_token]', platform: 'web' },
  });
  assert.equal(invalidPlatform.status, 400);

  const invalidMessage = await request('/push-notifications/test', {
    method: 'POST',
    token: userToken,
    body: { title: '', body: 'Test message' },
  });
  assert.equal(invalidMessage.status, 400);

  const registered = await request('/push-tokens', {
    method: 'POST',
    token: userToken,
    body: { token: 'ExpoPushToken[test_token]', platform: 'android' },
  });
  assert.equal(registered.status, 200);
  assert.equal(registered.payload.data.registered, true);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const invalidMessage = await request('/push-notifications/test', {
      method: 'POST',
      token: userToken,
      body: { title: '', body: 'Test message' },
    });
    assert.equal(invalidMessage.status, 400);
  }
  const rateLimited = await request('/push-notifications/test', {
    method: 'POST',
    token: userToken,
    body: { title: '', body: 'Test message' },
  });
  assert.equal(rateLimited.status, 429);
});

test('malformed and oversized JSON receive client errors', async () => {
  const malformed = await request('/auth/login', { method: 'POST', rawBody: '{invalid-json' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.payload.error, 'BadRequest');

  const oversized = await request('/auth/login', { method: 'POST', rawBody: JSON.stringify({ value: 'x'.repeat(33 * 1024) }) });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.payload.error, 'PayloadTooLarge');
});

test('logout revokes the active session', async () => {
  const logout = await request('/auth/logout', { method: 'POST', token: userToken });
  assert.equal(logout.status, 200);
  assert.equal((await request('/auth/me', { token: userToken })).status, 401);
});

test('authentication endpoints apply the configured rate limit', async () => {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const invalidLogin = await request('/auth/login', {
      method: 'POST',
      body: { email: 'missing@example.test', password: 'InvalidPassword123' },
    });
    assert.equal(invalidLogin.status, 401);
  }
  const rateLimited = await request('/auth/login', {
    method: 'POST',
    body: { email: 'missing@example.test', password: 'InvalidPassword123' },
  });
  assert.equal(rateLimited.status, 429);
});