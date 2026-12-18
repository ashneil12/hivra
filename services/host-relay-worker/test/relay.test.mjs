// SEC-09: the client-ticket jti check-and-set used to be two separate storage
// awaits, so two concurrent WebSocket upgrades presenting the same ticket
// could both pass `storage.get(replayKey)` before either `put` landed. The
// consumption now runs inside blockConcurrencyWhile; this test fires both
// upgrades at once and requires exactly one 101 and one 401.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from 'miniflare';

const SECRET = 'test-relay-secret-with-at-least-32-characters';
const HOST_A = '11111111-1111-4111-8111-111111111111';
const BASE = 'https://relay.example.test';

// The formulas are restated with node:crypto on purpose: Hivra's control plane
// and the Python connector derive the same values independently.
const hmacHex = (key, message) => createHmac('sha256', key).update(message).digest('hex');
const b64url = (buffer) => Buffer.from(buffer).toString('base64url');
const connectorSecret = (id, generation) => hmacHex(SECRET, `connector|${id}|${generation}`);
const now = () => Math.floor(Date.now() / 1000);

function ticket(aud, { master = SECRET, exp = now() + 60, jti = b64url(randomBytes(18)) } = {}) {
  const body = b64url(JSON.stringify({ aud, exp, jti }));
  const key = hmacHex(master, 'client-ticket|v1');
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
}

function connectorHeaders(kind, id, { stream = '', generation = 1, timestamp = now(), secret } = {}) {
  const key = secret ?? connectorSecret(id, generation);
  return {
    upgrade: 'websocket',
    'x-hivra-generation': String(generation),
    'x-hivra-timestamp': String(timestamp),
    'x-hivra-signature': hmacHex(key, `${kind}|${id}|${stream}|${timestamp}`),
  };
}

async function relay(t, bindings = { HOST_RELAY_SECRET: SECRET }) {
  const config = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const compatibilityDate = config.match(/^compatibility_date\s*=\s*"([\d-]+)"/m)[1];
  const options = convertV4MiniflareOptions({
    name: 'host-relay',
    modules: true,
    script: readFileSync(new URL('../dist/index.js', import.meta.url), 'utf8'),
    compatibilityDate,
    cf: false,
    bindings,
    durableObjects: { HOST_RELAY: { className: 'HostRelay', useSQLite: true } },
    log: new Log(LogLevel.NONE),
  });
  const mf = new Miniflare({ ...options, telemetry: { enabled: false } });
  t.after(() => mf.dispose());
  await mf.ready;
  return mf;
}

function open(response) {
  assert.equal(response.status, 101, `expected an upgrade, got ${response.status}`);
  const socket = response.webSocket;
  socket.accept();
  const messages = [];
  const waiters = [];
  let closed = null;
  socket.addEventListener('message', (event) => {
    messages.push(event.data);
    for (const waiter of waiters.splice(0)) waiter();
  });
  socket.addEventListener('close', (event) => {
    closed = { code: event.code, reason: event.reason };
    for (const waiter of waiters.splice(0)) waiter();
  });
  const until = async (check, label) => {
    const deadline = Date.now() + 5000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((resolve) => { waiters.push(resolve); setTimeout(resolve, 50); });
    }
  };
  let cursor = 0;
  return {
    socket,
    messages,
    get closed() { return closed; },
    async next(label = 'a message') {
      await until(() => messages.length > cursor, label);
      return messages[cursor++];
    },
    waitClosed: () => until(() => closed !== null, 'close'),
  };
}

async function agent(mf, id = HOST_A, options = {}) {
  return open(await mf.dispatchFetch(`${BASE}/v1/hosts/${id}/agent`, { headers: connectorHeaders('agent', id, options) }));
}

test('two concurrent client upgrades bearing the same jti cannot both connect', async (t) => {
  const mf = await relay(t);
  await agent(mf);
  const url = `${BASE}/v1/hosts/${HOST_A}/client`;
  const same = ticket(HOST_A);
  const headers = { upgrade: 'websocket', authorization: `Bearer ${same}` };
  const [first, second] = await Promise.all([
    mf.dispatchFetch(url, { headers }),
    mf.dispatchFetch(url, { headers }),
  ]);
  assert.deepEqual([first.status, second.status].sort((a, b) => a - b), [101, 401]);
  open(first.status === 101 ? first : second);
  // The ticket is spent for good: a later retry is refused as well.
  const retry = await mf.dispatchFetch(url, { headers });
  assert.equal(retry.status, 401);
});

test('revoking an agent generation immediately settles an in-flight exec and clears bridge_busy', async (t) => {
  const mf = await relay(t);
  const a1 = await agent(mf, HOST_A, { generation: 1 });
  const admin = hmacHex(SECRET, 'admin|v1');

  const execPromise = mf.dispatchFetch(`${BASE}/v1/hosts/${HOST_A}/exec`, {
    method: 'POST',
    headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket: 'signed-ticket', request: { cmd: 'echo hi', timeoutSeconds: 60 } }),
  });

  const execMsg = JSON.parse(await a1.next('exec request'));
  assert.equal(execMsg.type, 'exec');

  const startedAt = Date.now();
  const revokeRes = await mf.dispatchFetch(`${BASE}/v1/hosts/${HOST_A}/revoke`, {
    method: 'POST',
    headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
    body: JSON.stringify({ minGeneration: 2 }),
  });
  assert.equal(revokeRes.status, 200);

  const execRes = await execPromise;
  const elapsedMs = Date.now() - startedAt;
  assert.equal(execRes.status, 504);
  assert.ok(elapsedMs < 3000, `expected prompt 504 on revoke, took ${elapsedMs}ms`);

  // Reconnect at generation 2 and confirm exec is not stuck with 429 bridge_busy.
  const a2 = await agent(mf, HOST_A, { generation: 2 });
  const exec2Promise = mf.dispatchFetch(`${BASE}/v1/hosts/${HOST_A}/exec`, {
    method: 'POST',
    headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket: 'signed-ticket-2', request: { cmd: 'echo ok', timeoutSeconds: 10 } }),
  });
  const exec2Msg = JSON.parse(await a2.next('second exec request'));
  a2.socket.send(JSON.stringify({ type: 'exec_result', id: exec2Msg.id, ok: true, stdout: 'ok' }));
  const exec2Res = await exec2Promise;
  assert.equal(exec2Res.status, 200);
});

test("local bridge: JSON null body returns 400 instead of 500", async (t) => {
  const mf = await relay(t);
  const res = await mf.dispatchFetch(`${BASE}/v1/hosts/${HOST_A}/exec`, {
    method: "POST",
    headers: { authorization: `Bearer ${hmacHex(SECRET, "admin|v1")}`, "content-type": "application/json" },
    body: "null",
  });
  assert.equal(res.status, 400);
});

const incoming = randomBytes(32).toString('hex');
const rotation = (start, end) => ({
  HOST_RELAY_SECRET: SECRET,
  HOST_RELAY_ROTATION_SECRET: incoming,
  HOST_RELAY_ROTATION_START: String(start),
  HOST_RELAY_ROTATION_END: String(end),
});
const hostUrl = BASE + '/v1/hosts/' + HOST_A;
const adminHeaders = (key) => ({ authorization: 'Bearer ' + hmacHex(key, 'admin|v1') });
const clientHeaders = (master, jti) => ({
  authorization: 'Bearer ' + ticket(HOST_A, { master, jti }), upgrade: 'websocket',
});

test('during rotation the incoming dashboard reaches an existing connector and shares replay and revocation state', async (t) => {
  const mf = await relay(t, rotation(now() - 10, now() + 300));
  const control = await agent(mf);
  for (const key of [SECRET, incoming]) {
    const res = await mf.dispatchFetch(hostUrl + '/status', { headers: adminHeaders(key) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).generation, 1);
  }
  const jti = b64url(randomBytes(18));
  const client = open(await mf.dispatchFetch(hostUrl + '/client', { headers: clientHeaders(incoming, jti) }));
  const request = JSON.parse(await control.next());
  const stream = open(await mf.dispatchFetch(hostUrl + '/stream/' + request.stream, {
    headers: connectorHeaders('stream', HOST_A, { stream: request.stream }),
  }));
  stream.socket.send('reply');
  assert.equal(await client.next(), 'reply');
  client.socket.send('request');
  assert.equal(await stream.next(), 'request');
  assert.equal((await mf.dispatchFetch(hostUrl + '/client', { headers: clientHeaders(SECRET, jti) })).status, 401);

  const revoked = await mf.dispatchFetch(hostUrl + '/revoke', {
    method: 'POST', headers: adminHeaders(incoming), body: JSON.stringify({ minGeneration: 2 }),
  });
  assert.equal(revoked.status, 200);
  assert.deepEqual(JSON.parse(await control.next('revocation notice')), { type: 'closing', reason: 'revoked' });
  const status = await mf.dispatchFetch(hostUrl + '/status', { headers: adminHeaders(SECRET) });
  assert.deepEqual(await status.json(), { online: false, generation: null, minGeneration: 2, sessions: 0 });
  for (const key of [SECRET, incoming]) {
    const secret = hmacHex(key, 'connector|' + HOST_A + '|1');
    const denied = await mf.dispatchFetch(hostUrl + '/agent', { headers: connectorHeaders('agent', HOST_A, { secret }) });
    assert.equal(denied.status, 401);
  }
  const secret = hmacHex(incoming, 'connector|' + HOST_A + '|2');
  const next = await agent(mf, HOST_A, { generation: 2, secret });
  const prior = open(await mf.dispatchFetch(hostUrl + '/client', { headers: clientHeaders(SECRET) }));
  const { stream: streamId } = JSON.parse(await next.next());
  const nextStream = open(await mf.dispatchFetch(hostUrl + '/stream/' + streamId, {
    headers: connectorHeaders('stream', HOST_A, { stream: streamId, generation: 2, secret }),
  }));
  prior.socket.send('rollback');
  assert.equal(await nextStream.next(), 'rollback');
});

test('missing, malformed, expired, future and excessive rotation windows preserve primary-only access', async (t) => {
  const at = now();
  for (const bindings of [
    { HOST_RELAY_SECRET: SECRET, HOST_RELAY_ROTATION_SECRET: incoming },
    rotation(at - 60, at - 1), rotation(at + 60, at + 600), rotation(at, at + 8 * 86400),
    rotation(at - 10, at - 11), rotation('invalid', at + 60),
    { ...rotation(at - 60, at + 60), HOST_RELAY_ROTATION_SECRET: 'short' },
  ]) {
    const mf = await relay(t, bindings);
    await agent(mf);
    assert.equal((await mf.dispatchFetch(hostUrl + '/status', { headers: adminHeaders(SECRET) })).status, 200);
    assert.equal((await mf.dispatchFetch(hostUrl + '/status', { headers: adminHeaders(incoming) })).status, 401);
    assert.equal((await mf.dispatchFetch(hostUrl + '/client', { headers: clientHeaders(incoming) })).status, 401);
  }
});

test('rotation alone cannot enable an unconfigured relay', async (t) => {
  const mf = await relay(t, { ...rotation(now() - 10, now() + 60), HOST_RELAY_SECRET: '' });
  assert.equal((await mf.dispatchFetch(hostUrl + '/status', { headers: adminHeaders(incoming) })).status, 503);
});

const successor = 'a'.repeat(64);
const pinned = { id: HOST_A, generation: 1 };
const handover = { version: 1, successor, devices: [pinned] };
const hostB = '22222222-2222-4222-8222-222222222222';
const optionsFor = (key, generation = 1, id = HOST_A) => ({
  generation, secret: hmacHex(key, 'connector|' + id + '|' + generation),
});

test('handover retires dashboard and ticket authority even during an active rotation', async (t) => {
  const mf = await relay(t, {
    ...rotation(now() - 10, now() + 300),
    HOST_RELAY_HANDOVER: JSON.stringify(handover),
  });
  const control = await agent(mf);
  for (const key of [SECRET, incoming]) {
    const headers = adminHeaders(key);
    assert.equal((await mf.dispatchFetch(hostUrl + '/status', { headers })).status, 401);
    assert.equal((await mf.dispatchFetch(hostUrl + '/exec', { headers, method: 'POST', body: 'null' })).status, 401);
    assert.equal((await mf.dispatchFetch(hostUrl + '/revoke', {
      headers, method: 'POST', body: JSON.stringify({ minGeneration: 2 }),
    })).status, 401);
    assert.equal((await mf.dispatchFetch(hostUrl + '/client', { headers: clientHeaders(key) })).status, 401);
  }
  const headers = adminHeaders(successor);
  assert.equal((await mf.dispatchFetch(hostUrl + '/status', { headers })).status, 200);
  assert.equal((await mf.dispatchFetch(hostUrl + '/exec', { headers, method: 'POST', body: 'null' })).status, 400);
  const jti = b64url(randomBytes(18));
  const client = open(await mf.dispatchFetch(hostUrl + '/client', { headers: clientHeaders(successor, jti) }));
  assert.equal((await mf.dispatchFetch(hostUrl + '/client', { headers: clientHeaders(successor, jti) })).status, 401);
  const { stream } = JSON.parse(await control.next());
  const join = (options) => mf.dispatchFetch(hostUrl + '/stream/' + stream, {
    headers: connectorHeaders('stream', HOST_A, { stream, ...options }),
  });
  for (const options of [optionsFor(incoming), optionsFor(successor), optionsFor(SECRET, 2), optionsFor(successor, 2), { timestamp: now() - 180 }]) {
    assert.equal((await join(options)).status, 401);
  }
  const tunnel = open(await join(optionsFor(SECRET)));
  client.socket.send('request');
  assert.equal(await tunnel.next(), 'request');
  tunnel.socket.send('reply');
  assert.equal(await client.next(), 'reply');

  const revoked = await mf.dispatchFetch(hostUrl + '/revoke', {
    method: 'POST', headers, body: JSON.stringify({ minGeneration: 2 }),
  });
  assert.equal(revoked.status, 200);
  assert.deepEqual(JSON.parse(await control.next()), { type: 'closing', reason: 'revoked' });
  assert.equal((await join(optionsFor(SECRET))).status, 401);
  assert.equal((await mf.dispatchFetch(hostUrl + '/agent', { headers: connectorHeaders('agent', HOST_A) })).status, 401);
  await agent(mf, HOST_A, optionsFor(successor, 2));
});

test('handover limits each retired device key to one connection and generation', async (t) => {
  const mf = await relay(t, {
    HOST_RELAY_SECRET: SECRET,
    HOST_RELAY_HANDOVER: JSON.stringify({ ...handover, devices: [pinned, { id: hostB, generation: 3 }] }),
  });
  const other = '33333333-3333-4333-8333-333333333333';
  for (const [id, key, generation] of [
    [HOST_A, successor, 1], [HOST_A, SECRET, 2], [hostB, SECRET, 1],
    [hostB, successor, 3], [other, SECRET, 1],
  ]) {
    const denied = await mf.dispatchFetch(BASE + '/v1/hosts/' + id + '/agent', {
      headers: connectorHeaders('agent', id, optionsFor(key, generation, id)),
    });
    assert.equal(denied.status, 401);
  }
  await agent(mf);
  await agent(mf, hostB, { generation: 3 });
  await agent(mf, other, optionsFor(successor, 1, other));
});

test('an invalid handover disables the relay instead of restoring either dashboard', { timeout: 60_000 }, async (t) => {
  const original = 'b'.repeat(64);
  for (const invalid of [
    '', '{', 'null', '[]', ' '.repeat(4096) + JSON.stringify(handover), { ...handover, version: 2 }, { ...handover, extra: true },
    { ...handover, successor: 'X'.repeat(64) }, { ...handover, successor: original },
    { ...handover, devices: [] }, { ...handover, devices: [pinned, { ...pinned, generation: 2 }] },
    { ...handover, devices: Array.from({ length: 17 }, (_, i) => ({ ...pinned, id: i.toString(16).padStart(8, '0') + HOST_A.slice(8) })) },
    ...[null, { ...pinned, extra: 1 }, { ...pinned, id: 'invalid' }, ...[0, 1.1, '1', 1_000_000_001].map((generation) => ({ ...pinned, generation }))]
      .map((device) => ({ ...handover, devices: [device] })),
  ]) {
    const mf = await relay(t, {
      ...rotation(now() - 10, now() + 300),
      HOST_RELAY_SECRET: original,
      HOST_RELAY_HANDOVER: typeof invalid === 'string' ? invalid : JSON.stringify(invalid),
    });
    assert.equal((await (await mf.dispatchFetch(BASE + '/health')).json()).configured, false);
    for (const key of [original, incoming, successor]) {
      assert.equal((await mf.dispatchFetch(hostUrl + '/status', { headers: adminHeaders(key) })).status, 503);
    }
  }
});
