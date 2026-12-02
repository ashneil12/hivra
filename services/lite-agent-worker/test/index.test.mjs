import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from 'miniflare';

const SECRET = 'test-lite-secret-with-at-least-32-characters';
const BASE = 'https://lite.example.test';
const MODELS = JSON.stringify([
  { id: 'primary', baseUrl: 'https://primary.example.test/v1', model: 'fast-model', keySecret: 'KEY_PRIMARY' },
  { id: 'fallback', baseUrl: 'https://fallback.example.test/v1', model: 'backup-model', keySecret: 'KEY_FALLBACK' },
]);

// Restated with node:crypto on purpose: the dashboard signs these the same way.
const sha = (text) => createHash('sha256').update(text).digest('hex');
const now = () => String(Math.floor(Date.now() / 1000));

function signed(account, method, path, body, { secret = SECRET, timestamp = now() } = {}) {
  const text = body === undefined ? '' : JSON.stringify(body);
  const signature = createHmac('sha256', secret)
    .update(`lite|v1|${method}|${path}|${account}|${timestamp}|${sha(text)}`)
    .digest('hex');
  return {
    method,
    headers: {
      'content-type': 'application/json',
      'x-hivra-account': account,
      'x-hivra-timestamp': timestamp,
      'x-hivra-signature': signature,
    },
    ...(body === undefined ? {} : { body: text }),
  };
}

/** A fake OpenAI-compatible provider. `script(host, body)` returns {status, body}. */
async function worker(t, { script, bindings = {} } = {}) {
  const config = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const compatibilityDate = config.match(/^compatibility_date\s*=\s*"([\d-]+)"/m)[1];
  const calls = [];
  const options = convertV4MiniflareOptions({
    name: 'lite-agent',
    modules: true,
    script: readFileSync(new URL('../dist/index.js', import.meta.url), 'utf8'),
    compatibilityDate,
    cf: false,
    bindings: {
      LITE_AGENT_SECRET: SECRET,
      LITE_MODELS: MODELS,
      KEY_PRIMARY: 'pk',
      KEY_FALLBACK: 'fk',
      LITE_MAX_AGENTS: '1',
      LITE_MAX_SESSIONS: '2',
      LITE_DAILY_MESSAGES: '2',
      ...bindings,
    },
    durableObjects: {
      LITE_AGENT: { className: 'LiteAgent', useSQLite: true },
      LITE_ACCOUNT: { className: 'LiteAccount', useSQLite: true },
    },
    outboundService: async (request) => {
      const url = new URL(request.url);
      const raw = await request.text();
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ host: url.host, path: url.pathname, method: request.method, auth: request.headers.get('authorization'), headers: Object.fromEntries(request.headers.entries()), body });
      if (url.hostname === 'canary.hermesos.cloud') {
        const owner = request.headers.get('x-hivra-account');
        const timestamp = request.headers.get('x-hivra-timestamp');
        const expected = createHmac('sha256', SECRET)
          .update(`lite-managed-qa|v1|POST|${url.pathname}|${owner}|${timestamp}|${sha(raw)}`).digest('hex');
        assert.equal(owner, 'user_alice');
        assert.equal(request.headers.get('x-hivra-signature'), expected);
      }
      const result = script ? script(url.host, body, calls, url.pathname) : reply('Hello!');
      return new Response(JSON.stringify(result.body), { status: result.status ?? 200, headers: { 'content-type': 'application/json', ...result.headers } });
    },
    log: new Log(LogLevel.NONE),
  });
  const mf = new Miniflare({ ...options, telemetry: { enabled: false } });
  t.after(() => mf.dispose());
  await mf.ready;
  const call = async (account, method, path, body, opts) => {
    const response = await mf.dispatchFetch(`${BASE}${path}`, signed(account, method, path, body, opts));
    return { status: response.status, body: await response.json() };
  };
  return { mf, call, calls };
}

const reply = (content) => ({ body: { choices: [{ message: { role: 'assistant', content } }] } });

async function agentWithSession(call, account = 'user_alice') {
  const created = await call(account, 'POST', '/v1/agents', { name: 'Pip', persona: 'Cheerful.' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const agentId = created.body.agent.id;
  const session = await call(account, 'POST', `/v1/agents/${agentId}/sessions`, {});
  assert.equal(session.status, 201);
  return { agentId, sessionId: session.body.session.id };
}

test('refuses unsigned, wrongly signed and stale requests', async (t) => {
  const { mf, call } = await worker(t);
  const bare = await mf.dispatchFetch(`${BASE}/v1/me`);
  assert.equal(bare.status, 401);
  assert.equal((await call('user_alice', 'GET', '/v1/me', undefined, { secret: 'x'.repeat(40) })).status, 401);
  assert.equal((await call('user_alice', 'GET', '/v1/me', undefined, { timestamp: String(Math.floor(Date.now() / 1000) - 3600) })).status, 401);
  const ok = await call('user_alice', 'GET', '/v1/me');
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.agents, []);
  assert.equal(ok.body.allowance.limit, 2);
  assert.equal(ok.body.modelsConfigured, true);
});

test('a body signed for one path cannot be replayed on another', async (t) => {
  const { mf } = await worker(t);
  const init = signed('user_alice', 'POST', '/v1/agents', { name: 'Pip' });
  const response = await mf.dispatchFetch(`${BASE}/v1/agents/x/sessions`, init);
  assert.equal(response.status, 401);
});

test('an account gets one agent, and only its owner can see it', async (t) => {
  const { call } = await worker(t);
  const { agentId } = await agentWithSession(call);
  const second = await call('user_alice', 'POST', '/v1/agents', { name: 'Two' });
  assert.equal(second.status, 409);
  assert.equal(second.body.error, 'agent_limit');
  assert.equal(second.body.limit, 1);

  const stranger = await call('user_mallory', 'GET', `/v1/agents/${agentId}`);
  assert.equal(stranger.status, 404);
  assert.equal(stranger.body.error, 'agent_not_found');
  const strangerDelete = await call('user_mallory', 'DELETE', `/v1/agents/${agentId}`);
  assert.equal(strangerDelete.status, 404);

  const mine = await call('user_alice', 'GET', `/v1/agents/${agentId}`);
  assert.equal(mine.status, 200);
  assert.equal(mine.body.agent.name, 'Pip');
  assert.equal(mine.body.agent.persona, 'Cheerful.');
  assert.equal(mine.body.agent.sessions.length, 1);
});

test('a message gets a reply, keeps history and spends the free allowance', async (t) => {
  const { call, calls } = await worker(t);
  const { agentId, sessionId } = await agentWithSession(call);
  const sent = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, { content: 'Plan my week' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.reply.content, 'Hello!');
  assert.equal(sent.body.model, 'primary');
  assert.deepEqual({ used: sent.body.allowance.used, limit: sent.body.allowance.limit }, { used: 1, limit: 2 });
  assert.equal(calls[0].auth, 'Bearer pk');
  assert.match(calls[0].body.messages[0].content, /You are Pip/);
  assert.match(calls[0].body.messages[0].content, /Cheerful\./);

  const history = await call('user_alice', 'GET', `/v1/agents/${agentId}/sessions/${sessionId}`);
  assert.deepEqual(history.body.messages.map((m) => [m.role, m.content]), [['user', 'Plan my week'], ['assistant', 'Hello!']]);
  const view = await call('user_alice', 'GET', `/v1/agents/${agentId}`);
  assert.equal(view.body.agent.sessions[0].title, 'Plan my week');

  await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, { content: 'Again' });
  const third = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, { content: 'Once more' });
  assert.equal(third.status, 429);
  assert.equal(third.body.error, 'daily_limit');
  assert.equal(third.body.allowance.used, 2);
});

test('the agent saves memory notes through the remember tool and sees them next time', async (t) => {
  const { call, calls } = await worker(t, {
    script: (_host, body) => {
      const last = body.messages.at(-1);
      if (last.role === 'user' && /name is/.test(last.content)) {
        return { body: { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'remember', arguments: '{"note":"Their name is Ash."}' } }] } }] } };
      }
      return reply('Noted.');
    },
  });
  const { agentId, sessionId } = await agentWithSession(call);
  const sent = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, { content: 'My name is Ash' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.reply.content, 'Noted.');
  assert.equal(calls.length, 2, 'one call for the tool, one for the reply');
  assert.equal(calls[1].body.messages.at(-1).role, 'tool');

  const view = await call('user_alice', 'GET', `/v1/agents/${agentId}`);
  assert.deepEqual(view.body.agent.notes.map((n) => n.text), ['Their name is Ash.']);
  await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, { content: 'hi' });
  assert.match(calls.at(-1).body.messages[0].content, /1\. Their name is Ash\./);

  const removed = await call('user_alice', 'PATCH', `/v1/agents/${agentId}`, { deleteNote: view.body.agent.notes[0].id });
  assert.deepEqual(removed.body.agent.notes, []);
});

test('falls back to the next model, and refunds the message when none answers', async (t) => {
  let primaryDown = true;
  let allDown = false;
  const { call } = await worker(t, {
    script: (host) => {
      if (allDown) return { status: 503, body: { error: 'down' } };
      if (host === 'primary.example.test' && primaryDown) return { status: 500, body: { error: 'boom' } };
      return reply(`from ${host}`);
    },
  });
  const { agentId, sessionId } = await agentWithSession(call);
  const sent = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, { content: 'hi' });
  assert.equal(sent.body.model, 'fallback');
  assert.equal(sent.body.reply.content, 'from fallback.example.test');

  allDown = true;
  const failed = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, { content: 'lost' });
  assert.equal(failed.status, 502);
  assert.equal(failed.body.error, 'model_unavailable');
  const me = await call('user_alice', 'GET', '/v1/me');
  assert.equal(me.body.allowance.used, 1, 'the failed message was given back');
  const history = await call('user_alice', 'GET', `/v1/agents/${agentId}/sessions/${sessionId}`);
  assert.equal(history.body.messages.length, 2, 'the failed message was not kept');
});

test("the owner's own key is used instead of the allowance and is never shown back", async (t) => {
  const { call, calls } = await worker(t, { bindings: { LITE_DAILY_MESSAGES: '0' } });
  const { agentId, sessionId } = await agentWithSession(call);
  const blocked = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, { content: 'hi' });
  assert.equal(blocked.status, 429);

  const badKey = await call('user_alice', 'PATCH', `/v1/agents/${agentId}`, { ownKey: { baseUrl: 'http://insecure.test/v1', model: 'm', apiKey: 'k' } });
  assert.equal(badKey.status, 400);
  const set = await call('user_alice', 'PATCH', `/v1/agents/${agentId}`, { ownKey: { baseUrl: 'https://own.example.test/v1/', model: 'my-model', apiKey: 'secret-own' } });
  assert.equal(set.status, 200);
  assert.equal(set.body.agent.usesOwnKey, true);
  assert.equal(set.body.agent.ownKeyModel, 'my-model');
  assert.ok(!JSON.stringify(set.body).includes('secret-own'));

  const sent = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, { content: 'hi' });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.allowance, null);
  assert.equal(calls.at(-1).host, 'own.example.test');
  assert.equal(calls.at(-1).auth, 'Bearer secret-own');
  assert.equal(calls.at(-1).body.model, 'my-model');
});

test('session limit, and deleting an agent frees the slot and its data', async (t) => {
  const { call } = await worker(t);
  const { agentId } = await agentWithSession(call);
  assert.equal((await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions`, {})).status, 201);
  const third = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions`, {});
  assert.equal(third.status, 409);
  assert.equal(third.body.error, 'session_limit');

  assert.equal((await call('user_alice', 'DELETE', `/v1/agents/${agentId}`)).status, 200);
  assert.equal((await call('user_alice', 'GET', `/v1/agents/${agentId}`)).status, 404);
  const again = await call('user_alice', 'POST', '/v1/agents', { name: 'New' });
  assert.equal(again.status, 201);
});

test('validates input', async (t) => {
  const { call } = await worker(t);
  assert.equal((await call('user_alice', 'POST', '/v1/agents', { name: '' })).body.error, 'name_required');
  assert.equal((await call('user_alice', 'POST', '/v1/agents', { name: 'x'.repeat(61) })).body.error, 'name_too_long');
  const { agentId, sessionId } = await agentWithSession(call);
  const long = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, { content: 'x'.repeat(8001) });
  assert.equal(long.body.error, 'content_too_long');
  assert.equal((await call('user_alice', 'GET', '/v1/agents/not-an-id')).status, 404);
});

test("explicit managed and own-key sends never silently use sponsored models", async (t) => {
  let managedStatus = 200;
  const { call, calls } = await worker(t, {
    script: (host) => host === 'canary.hermesos.cloud'
      ? { status: managedStatus, body: { text: 'paid reply', receipt: {
        requestedModel: 'deepseek-v4-1-flash', returnedModel: 'provider-model', inputTokens: 8, outputTokens: null, ignored: 'internal',
      } }, headers: { location: 'https://redirect.example.test/' } }
      : reply('must not call legacy providers'),
  });
  const { agentId, sessionId } = await agentWithSession(call);
  const endpoint = `/v1/agents/${agentId}/sessions/${sessionId}`;
  const send = (requestId) => call('user_alice', 'POST', `${endpoint}/managed-messages`, { content: 'only this prompt', requestId });
  const blocked = await call('user_alice', 'POST', `${endpoint}/own-key-messages`, { content: 'no key configured' });
  assert.equal(blocked.body.error, 'own_key_required');
  const other = await call('user_bob', 'POST', `${endpoint}/managed-messages`, { content: 'wrong owner', requestId: crypto.randomUUID() });
  assert.equal(other.status, 404);
  assert.deepEqual(calls, []);

  const requestId = crypto.randomUUID();
  const answer = await send(requestId);
  assert.equal(answer.status, 200);
  assert.equal(answer.body.reply.content, 'paid reply');
  assert.equal(answer.body.allowance, null);
  assert.deepEqual(answer.body.receipt, {
    requestedModel: 'deepseek-v4-1-flash', returnedModel: 'provider-model', inputTokens: 8, outputTokens: null,
  });
  managedStatus = 402;
  const empty = await send(crypto.randomUUID());
  assert.equal(empty.status, 402);
  assert.equal(empty.body.error, 'managed_credits_required');
  managedStatus = 502;
  const failed = await send(crypto.randomUUID());
  assert.equal(failed.body.error, 'managed_reply_failed');
  managedStatus = 302;
  assert.equal((await send(crypto.randomUUID())).status, 502);

  assert.deepEqual(calls.map(({ host }) => host), Array(4).fill('canary.hermesos.cloud'));
  assert.deepEqual(calls[0].body, { content: 'only this prompt', requestId });
  assert.equal(calls[0].auth, null, 'the Worker has no managed-provider bearer key');
  const me = await call('user_alice', 'GET', '/v1/me');
  assert.equal(me.body.allowance.used, 0);
  const history = await call('user_alice', 'GET', endpoint);
  assert.deepEqual(history.body.messages.map(({ content }) => content), ['only this prompt', 'paid reply']);
});

test('explicit own-key QA returns bounded provider evidence without fallback or tools', async (t) => {
  let status = 200;
  let usage;
  const { call, calls } = await worker(t, {
    script: () => ({ status, body: { ...reply('own-key reply').body, model: 'provider-model', usage } }),
  });
  const { agentId, sessionId } = await agentWithSession(call);
  const agent = `/v1/agents/${agentId}`;
  const endpoint = `${agent}/sessions/${sessionId}/own-key-messages`;
  const model = 'deepseek-v4-1-flash';
  assert.equal((await call('user_alice', 'PATCH', agent, { ownKey: {
    baseUrl: 'https://byok.example.test/v1', model, apiKey: 'fixture-byok',
  } })).status, 200);
  const first = await call('user_alice', 'POST', endpoint, { content: 'first controlled prompt' });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.receipt, { requestedModel: model, returnedModel: 'provider-model', inputTokens: null, outputTokens: null });
  usage = { prompt_tokens: 7, completion_tokens: 3 };
  const second = await call('user_alice', 'POST', endpoint, { content: 'next controlled prompt' });
  assert.deepEqual(second.body.receipt, { requestedModel: model, returnedModel: 'provider-model', inputTokens: 7, outputTokens: 3 });
  assert.deepEqual(calls[1].body, {
    model, max_tokens: 128, stream: false, messages: [{ role: 'user', content: 'next controlled prompt' }],
  });
  status = 502;
  assert.deepEqual((await call('user_alice', 'POST', endpoint, { content: 'failed prompt' })).body, { error: 'own_key_failed' });
  assert.deepEqual(calls.map(({ host }) => host), Array(3).fill('byok.example.test'));
  assert.equal((await call('user_alice', 'GET', '/v1/me')).body.allowance.used, 0);
});

test('shared memory-worker round-trip (wake, remember, recall) and Builder maxAgents override', async (t) => {
  const memSecret = 'm'.repeat(40);
  const remembered = [];
  let modelRound = 0;
  const { call, calls } = await worker(t, {
    bindings: {
      MEMORY_WORKER_URL: 'https://memory.example.test',
      MEMORY_WORKER_SECRET: memSecret,
    },
    script: (host, body, _calls, pathname) => {
      if (host === 'memory.example.test') {
        if (pathname === '/admin/keys') return { body: { key: 'hm_test_key' } };
        if (pathname === '/v1/wake') return { body: { lines: ['1. Owner prefers dark mode'] } };
        if (pathname === '/v1/remember') {
          remembered.push(body.text);
          return { body: { id: 2, saved: true } };
        }
        if (pathname === '/v1/recall') {
          return { body: { matches: [{ id: 1, text: 'Owner prefers dark mode' }] } };
        }
      }
      modelRound++;
      if (modelRound === 1) {
        assert.match(body.messages[0].content, /Owner prefers dark mode/);
        return {
          body: {
            choices: [{
              message: {
                content: null,
                tool_calls: [
                  { id: 'c1', type: 'function', function: { name: 'remember', arguments: JSON.stringify({ note: 'Owner builds Hivra' }) } },
                  { id: 'c2', type: 'function', function: { name: 'recall', arguments: JSON.stringify({ query: 'dark mode' }) } },
                ],
              },
            }],
          },
        };
      }
      return reply('Saved to shared memory.');
    },
  });

  // Builder maxAgents override allows creating multiple agents
  const a1 = await call('user_alice', 'POST', '/v1/agents', { name: 'One', maxAgents: 5 });
  assert.equal(a1.status, 201);
  assert.equal(a1.body.agent.sharedMemoryConnected, true);
  const a2 = await call('user_alice', 'POST', '/v1/agents', { name: 'Two', maxAgents: 5 });
  assert.equal(a2.status, 201);

  const session = await call('user_alice', 'POST', `/v1/agents/${a1.body.agent.id}/sessions`, {});
  const res = await call('user_alice', 'POST', `/v1/agents/${a1.body.agent.id}/sessions/${session.body.session.id}/messages`, {
    content: 'Remember I build Hivra',
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.reply.content, 'Saved to shared memory.');
  assert.deepEqual(remembered, ['Owner builds Hivra']);
  assert.ok(calls.some((c) => c.host === 'memory.example.test' && c.path === '/admin/keys'));
  assert.ok(calls.some((c) => c.host === 'memory.example.test' && c.path === '/v1/wake'));
  assert.ok(calls.some((c) => c.host === 'memory.example.test' && c.path === '/v1/recall'));
});

test('non-blocking dispatch_task, approval/cancel flow, and multi-bubble replies', async (t) => {
  let round = 0;
  const { call } = await worker(t, {
    script: (_host, body) => {
      round++;
      const sys = body.messages?.[0]?.content ?? '';
      if (sys.includes('focused background worker delegated')) {
        return reply('Finished deep research summary.');
      }
      if (round === 1) {
        return {
          body: {
            choices: [{
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 't1',
                    type: 'function',
                    function: {
                      name: 'dispatch_task',
                      arguments: JSON.stringify({
                        title: 'Publish release note',
                        instructions: 'Draft and post the changelog',
                        requiresApproval: true,
                        approvalSummary: 'Confirm publishing the release note?',
                      }),
                    },
                  },
                ],
              },
            }],
          },
        };
      }
      return reply('Got it!<<<BUBBLE>>>Queued that for your approval.<<<BUBBLE>>>Keep chatting meanwhile.');
    },
  });

  const { agentId, sessionId } = await agentWithSession(call);
  const res = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, {
    content: 'Publish the release note',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.reply.bubbles, [
    'Got it!',
    'Queued that for your approval.',
    'Keep chatting meanwhile.',
  ]);

  const tasks = await call('user_alice', 'GET', `/v1/agents/${agentId}/tasks`);
  assert.equal(tasks.status, 200);
  assert.equal(tasks.body.tasks.length, 1);
  assert.equal(tasks.body.tasks[0].status, 'awaiting_approval');
  const taskId = tasks.body.tasks[0].id;

  const approved = await call('user_alice', 'POST', `/v1/agents/${agentId}/tasks/${taskId}/approve`, { approved: true });
  assert.equal(approved.status, 200);

  // Give waitUntil background task a brief moment to complete
  await new Promise((r) => setTimeout(r, 80));
  const after = await call('user_alice', 'GET', `/v1/agents/${agentId}/tasks`);
  assert.equal(after.body.tasks[0].status, 'completed');
  assert.match(after.body.tasks[0].result, /Finished deep research summary/);
});

test('Telegram webhook enforces secret token and delivers multi-bubble HTML replies', async (t) => {
  const { mf, call, calls } = await worker(t, {
    script: (host) => {
      if (host === 'api.telegram.org') return { body: { ok: true } };
      return reply('Hey **there**!<<<BUBBLE>>>Check `code` too.');
    },
  });

  const { agentId } = await agentWithSession(call);
  const patch = await call('user_alice', 'PATCH', `/v1/agents/${agentId}`, {
    telegram: { botToken: '123:abc', webhookSecret: 's'.repeat(24) },
  });
  assert.equal(patch.status, 200);
  assert.equal(patch.body.agent.channels.telegramConnected, true);

  // Bad secret rejected without calling Telegram or model
  const bad = await mf.dispatchFetch(`${BASE}/telegram/webhook/${agentId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'wrong' },
    body: JSON.stringify({ message: { chat: { id: 99 }, text: 'hi' } }),
  });
  assert.equal(bad.status, 401);
  assert.equal(calls.length, 0);

  // Valid secret sends typing + 2 sequential HTML messages
  const ok = await mf.dispatchFetch(`${BASE}/telegram/webhook/${agentId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 's'.repeat(24) },
    body: JSON.stringify({ message: { chat: { id: 99 }, text: 'hi' } }),
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.bubblesSent, 2);
  const tgMessages = calls.filter((c) => c.host === 'api.telegram.org' && c.path.endsWith('/sendMessage'));
  assert.equal(tgMessages.length, 2);
  assert.equal(tgMessages[0].body.text, 'Hey <b>there</b>!');
  assert.equal(tgMessages[1].body.text, 'Check <code>code</code> too.');
});

test('Community Fleet isolates group members and enforces memberDailyLimit', async (t) => {
  const { mf, call, calls } = await worker(t, {
    script: (host) => {
      if (host === 'api.telegram.org') return { body: { ok: true } };
      return reply('Fleet answer');
    },
  });

  const { agentId } = await agentWithSession(call);
  await call('user_alice', 'PATCH', `/v1/agents/${agentId}`, {
    ownKey: { baseUrl: 'https://byok.example.test/v1', model: 'deepseek-4.1-flash', apiKey: 'k' },
    telegram: { botToken: '123:abc', webhookSecret: 'f'.repeat(24) },
    fleet: { enabled: true, memberDailyLimit: 1, allowedGroupIds: ['-1001'] },
  });

  const sendGroup = (fromId, text) =>
    mf.dispatchFetch(`${BASE}/telegram/webhook/${agentId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'f'.repeat(24) },
      body: JSON.stringify({ message: { chat: { id: -1001, type: 'supergroup' }, from: { id: fromId }, text } }),
    });

  // Member 1's first message succeeds; second hits daily limit; Member 2 still gets their own 1 message
  assert.equal((await sendGroup(501, 'hello from m1')).status, 200);
  assert.equal((await sendGroup(501, 'second from m1')).status, 200);
  assert.equal((await sendGroup(502, 'hello from m2')).status, 200);

  const modelCalls = calls.filter((c) => c.host === 'byok.example.test');
  assert.equal(modelCalls.length, 2);
  const tgTexts = calls
    .filter((c) => c.host === 'api.telegram.org' && c.path.endsWith('/sendMessage'))
    .map((c) => c.body.text);
  assert.ok(tgTexts.some((t) => /Daily group message limit \(1\) reached/.test(t)));
});

test('Scheduled check-ins support CRUD and enforce dailyCronLimit (Starter 3/day vs Builder 20/day)', async (t) => {
  const { call } = await worker(t, {
    bindings: { LITE_DAILY_MESSAGES: '20' },
    script: () => reply('Good morning!<<<BUBBLE>>>Here are your 3 priorities.'),
  });

  const { agentId } = await agentWithSession(call);

  const created = await call('user_alice', 'POST', `/v1/agents/${agentId}/schedules`, {
    title: 'Morning brief',
    prompt: 'Give me my top 3 priorities for today.',
    intervalMinutes: 1440,
    channel: 'web',
    dailyCronLimit: 3,
  });
  assert.equal(created.status, 201);
  const scheduleId = created.body.schedule.id;

  const listed = await call('user_alice', 'GET', `/v1/agents/${agentId}/schedules`);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.schedules.length, 1);
  assert.equal(listed.body.dailyLimit, 3);

  // 3 runs succeed on Starter quota, 4th is blocked with 429 cron_daily_limit
  for (let i = 1; i <= 3; i++) {
    const run = await call('user_alice', 'POST', `/v1/agents/${agentId}/schedules/${scheduleId}/run`, { dailyCronLimit: 3 });
    assert.equal(run.status, 200);
    assert.equal(run.body.usedToday, i);
    assert.equal(run.body.reply.bubbles.length, 2);
  }
  const fourth = await call('user_alice', 'POST', `/v1/agents/${agentId}/schedules/${scheduleId}/run`, { dailyCronLimit: 3 });
  assert.equal(fourth.status, 429);
  assert.equal(fourth.body.error, 'cron_daily_limit');

  // Upgrading to Builder quota (20/day) allows the 4th run immediately
  const builderRun = await call('user_alice', 'POST', `/v1/agents/${agentId}/schedules/${scheduleId}/run`, { dailyCronLimit: 20 });
  assert.equal(builderRun.status, 200);
  assert.equal(builderRun.body.usedToday, 4);

  // Pause & delete work cleanly
  const paused = await call('user_alice', 'PATCH', `/v1/agents/${agentId}/schedules/${scheduleId}`, { enabled: false });
  assert.equal(paused.status, 200);
  assert.equal(paused.body.schedule.enabled, false);
  const removed = await call('user_alice', 'DELETE', `/v1/agents/${agentId}/schedules/${scheduleId}`);
  assert.equal(removed.status, 200);
});

test('Discord and custom webhooks verify secrets and return multi-bubble replies', async (t) => {
  const { mf, call } = await worker(t, {
    script: () => reply('First note<<<BUBBLE>>>Second note'),
  });

  const { agentId } = await agentWithSession(call);
  const patch = await call('user_alice', 'PATCH', `/v1/agents/${agentId}`, {
    discord: { webhookSecret: 'd'.repeat(24) },
    webhook: { secret: 'w'.repeat(24) },
  });
  assert.equal(patch.status, 200);
  assert.equal(patch.body.agent.channels.discordConnected, true);
  assert.equal(patch.body.agent.channels.webhookConnected, true);

  // Discord rejects bad secret
  const badDiscord = await mf.dispatchFetch(`${BASE}/discord/webhook/${agentId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hivra-discord-secret': 'nope' },
    body: JSON.stringify({ type: 1 }),
  });
  assert.equal(badDiscord.status, 401);

  // Discord PING returns { type: 1 }
  const ping = await mf.dispatchFetch(`${BASE}/discord/webhook/${agentId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hivra-discord-secret': 'd'.repeat(24) },
    body: JSON.stringify({ type: 1 }),
  });
  assert.equal(ping.status, 200);
  assert.deepEqual(await ping.json(), { type: 1 });

  // Discord message returns multi-bubble payload
  const discordMsg = await mf.dispatchFetch(`${BASE}/discord/webhook/${agentId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hivra-discord-secret': 'd'.repeat(24) },
    body: JSON.stringify({ content: 'Status update?' }),
  });
  assert.equal(discordMsg.status, 200);
  const discordJson = await discordMsg.json();
  assert.deepEqual(discordJson.bubbles, ['First note', 'Second note']);

  // Custom webhook rejects wrong secret and replies on valid secret
  const badWh = await mf.dispatchFetch(`${BASE}/webhook/${agentId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hivra-webhook-secret': 'bad' },
    body: JSON.stringify({ message: 'ping' }),
  });
  assert.equal(badWh.status, 401);

  const okWh = await mf.dispatchFetch(`${BASE}/webhook/${agentId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hivra-webhook-secret': 'w'.repeat(24) },
    body: JSON.stringify({ message: 'Run summary', sender: 'zapier' }),
  });
  assert.equal(okWh.status, 200);
  const whJson = await okWh.json();
  assert.deepEqual(whJson.bubbles, ['First note', 'Second note']);
});

test('Hivra Shared Memory / GBrain bridge signs lite-brain|v1 calls, routes remember/recall, and falls back when opted out', async (t) => {
  const brainCalls = [];
  let optedIn = true;
  let modelStep = 0;

  const { call, calls } = await worker(t, {
    bindings: {
      BRAIN_BRIDGE_URL: 'https://brain.example.test/api/internal/lite-brain',
      LITE_DAILY_MESSAGES: '20',
    },
    script(host, body, _calls, pathname) {
      if (host === 'brain.example.test') {
        assert.equal(pathname, '/api/internal/lite-brain');
        const toolName = body.rpc.params.name;
        brainCalls.push({ tool: toolName, args: body.rpc.params.arguments });
        if (!optedIn) {
          return { body: { optedIn: false, backend: null, rpc: null } };
        }
        return {
          body: {
            optedIn: true,
            backend: 'gbrain',
            rpc: {
              jsonrpc: '2.0',
              id: body.rpc.id,
              result: {
                content: [{ type: 'text', text: `gbrain:${toolName}:ok` }],
              },
            },
          },
        };
      }
      modelStep += 1;
      if (modelStep === 1) {
        assert.match(body.messages[0].content, /GBrain shared memory/i);
        assert.match(body.messages[0].content, /gbrain:memory_brief:ok/);
        return {
          body: {
            choices: [{
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'b1',
                    type: 'function',
                    function: {
                      name: 'remember',
                      arguments: JSON.stringify({ title: 'Prefs', note: 'Prefers concise replies', pinned: true }),
                    },
                  },
                ],
              },
            }],
          },
        };
      }
      if (modelStep === 2) {
        const lastTool = body.messages[body.messages.length - 1];
        assert.equal(lastTool.content, 'gbrain:memory_remember:ok');
        return reply('Saved to GBrain.');
      }
      return reply('Local fallback reply.');
    },
  });

  const { agentId, sessionId } = await agentWithSession(call);
  const send1 = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, {
    content: 'Remember I prefer concise replies',
  });
  assert.equal(send1.status, 200);
  assert.equal(send1.body.reply.content, 'Saved to GBrain.');
  assert.deepEqual(
    brainCalls.map((c) => c.tool),
    ['memory_brief', 'memory_remember'],
  );

  // Verify the Worker sent valid lite-brain|v1 HMAC headers
  const brainOutbound = calls.filter((c) => c.host === 'brain.example.test');
  assert.equal(brainOutbound.length, 2);
  for (const c of brainOutbound) {
    assert.equal(c.headers['x-hivra-account'], 'user_alice');
    assert.equal(c.headers['x-hivra-agent'], agentId);
    const expected = createHmac('sha256', SECRET)
      .update(`lite-brain|v1|POST|/api/internal/lite-brain|user_alice|${c.headers['x-hivra-timestamp']}|${sha(JSON.stringify(c.body))}`)
      .digest('hex');
    assert.equal(c.headers['x-hivra-signature'], expected);
  }

  // Agent view surfaces sharedMemoryBackend === 'gbrain'
  const view1 = await call('user_alice', 'GET', `/v1/agents/${agentId}`);
  assert.equal(view1.status, 200);
  assert.equal(view1.body.agent.sharedMemoryConnected, true);
  assert.equal(view1.body.agent.sharedMemoryBackend, 'gbrain');

  // When user opts out of Shared Memory, agent clears brain_backend and falls back cleanly
  optedIn = false;
  const send2 = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, {
    content: 'Hello again',
  });
  assert.equal(send2.status, 200);
  assert.equal(send2.body.reply.content, 'Local fallback reply.');
  const view2 = await call('user_alice', 'GET', `/v1/agents/${agentId}`);
  assert.equal(view2.body.agent.sharedMemoryBackend, null);
});

test('Managed Venice bridge uses deepseek-v4-1-flash as default model with lite-chat|v1 HMAC and propagates 402', async (t) => {
  let bridgeStatus = 200;
  const { call, calls } = await worker(t, {
    bindings: {
      LITE_MODELS: '[]',
      MANAGED_CHAT_BRIDGE_URL: 'https://chat.example.test/api/internal/lite-chat',
      MANAGED_DEFAULT_MODEL: 'deepseek-v4-1-flash',
      LITE_DAILY_MESSAGES: '20',
    },
    script(host, body, _calls, pathname) {
      if (host === 'chat.example.test') {
        assert.equal(pathname, '/api/internal/lite-chat');
        assert.equal(body.model, 'deepseek-v4-1-flash');
        if (bridgeStatus === 402) {
          return { status: 402, body: { error: 'managed_credits_required' } };
        }
        return reply('Hello from Managed Venice DeepSeek V4.1 Flash!');
      }
      throw new Error(`unexpected host ${host}`);
    },
  });

  const me = await call('user_alice', 'GET', '/v1/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.modelsConfigured, true);

  const { agentId, sessionId } = await agentWithSession(call);
  const sendOk = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, {
    content: 'Say hi',
  });
  assert.equal(sendOk.status, 200);
  assert.equal(sendOk.body.model, 'hivra-managed-venice');
  assert.equal(sendOk.body.reply.content, 'Hello from Managed Venice DeepSeek V4.1 Flash!');

  const managedCall = calls.find((c) => c.host === 'chat.example.test');
  assert.ok(managedCall);
  const expectedSig = createHmac('sha256', SECRET)
    .update(`lite-chat|v1|POST|/api/internal/lite-chat|user_alice|${managedCall.headers['x-hivra-timestamp']}|${sha(JSON.stringify(managedCall.body))}`)
    .digest('hex');
  assert.equal(managedCall.headers['x-hivra-signature'], expectedSig);

  // Propagates 402 cleanly when credits are exhausted
  bridgeStatus = 402;
  const send402 = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, {
    content: 'Another message',
  });
  assert.equal(send402.status, 402);
  assert.equal(send402.body.error, 'managed_credits_required');
});

test('Compute bridge lists targets, runs gVisor sandbox commands directly, and requires Approve before home_computer exec', async (t) => {
  const SANDBOX_ID = '22222222-2222-4222-8222-222222222222';
  const COMPUTER_ID = '33333333-3333-4333-8333-333333333333';
  const computePayloads = [];
  let step = 0;

  const { call, calls } = await worker(t, {
    bindings: {
      COMPUTE_BRIDGE_URL: 'https://compute.example.test/api/internal/lite-compute',
      LITE_DAILY_MESSAGES: '20',
    },
    script(host, body, _calls, pathname) {
      if (host === 'compute.example.test') {
        assert.equal(pathname, '/api/internal/lite-compute');
        computePayloads.push(body);
        if (body.action === 'list_targets') {
          return {
            body: {
              canUseHomeComputer: true,
              canUseCloudSandbox: true,
              targets: [
                { id: SANDBOX_ID, kind: 'gvisor_sandbox', name: 'Cloud Sandbox', online: true },
                { id: COMPUTER_ID, kind: 'home_computer', name: 'My Mac', online: true },
              ],
            },
          };
        }
        if (body.action === 'exec_sandbox') {
          return { body: { ok: true, kind: 'gvisor_sandbox', stdout: 'sandbox-ok\n', stderr: '', exitCode: 0, truncated: false } };
        }
        if (body.action === 'exec_home') {
          assert.equal(body.ownerApproved, true);
          return { body: { ok: true, kind: 'home_computer', stdout: 'mac-ok\n', stderr: '', exitCode: 0, truncated: false, durationMs: 12 } };
        }
      }

      step += 1;
      if (step === 1) {
        return {
          body: {
            choices: [{
              message: {
                content: null,
                tool_calls: [{ id: 't1', type: 'function', function: { name: 'list_computers', arguments: '{}' } }],
              },
            }],
          },
        };
      }
      if (step === 2) {
        return {
          body: {
            choices: [{
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 't2',
                    type: 'function',
                    function: {
                      name: 'run_command',
                      arguments: JSON.stringify({ targetId: SANDBOX_ID, targetKind: 'gvisor_sandbox', argv: ['uname', '-a'] }),
                    },
                  },
                  {
                    id: 't3',
                    type: 'function',
                    function: {
                      name: 'run_command',
                      arguments: JSON.stringify({ targetId: COMPUTER_ID, targetKind: 'home_computer', argv: ['git', 'status'], reason: 'Check git status' }),
                    },
                  },
                ],
              },
            }],
          },
        };
      }
      return reply('Ran on your sandbox and queued your Mac command for approval.');
    },
  });

  const { agentId, sessionId } = await agentWithSession(call);
  const send = await call('user_alice', 'POST', `/v1/agents/${agentId}/sessions/${sessionId}/messages`, {
    content: 'Check my sandbox and my Mac repo',
  });
  assert.equal(send.status, 200);
  assert.equal(send.body.reply.content, 'Ran on your sandbox and queued your Mac command for approval.');

  // Only list_targets + exec_sandbox ran before owner approval (exec_home did NOT run yet!)
  assert.deepEqual(computePayloads.map((p) => p.action), ['list_targets', 'exec_sandbox']);

  // Verify HMAC signature on compute bridge calls
  const computeCall = calls.find((c) => c.host === 'compute.example.test');
  assert.ok(computeCall);
  const expectedSig = createHmac('sha256', SECRET)
    .update(`lite-compute|v1|POST|/api/internal/lite-compute|user_alice|${computeCall.headers['x-hivra-timestamp']}|${sha(JSON.stringify(computeCall.body))}`)
    .digest('hex');
  assert.equal(computeCall.headers['x-hivra-signature'], expectedSig);

  // Task is awaiting approval; approving triggers exec_home with ownerApproved=true
  const tasksRes = await call('user_alice', 'GET', `/v1/agents/${agentId}/tasks`);
  assert.equal(tasksRes.status, 200);
  assert.equal(tasksRes.body.tasks.length, 1);
  const taskId = tasksRes.body.tasks[0].id;
  assert.equal(tasksRes.body.tasks[0].status, 'awaiting_approval');

  const approveRes = await call('user_alice', 'POST', `/v1/agents/${agentId}/tasks/${taskId}/approve`, { approved: true });
  assert.equal(approveRes.status, 200);

  // Poll briefly for background task completion
  for (let i = 0; i < 20; i += 1) {
    const check = await call('user_alice', 'GET', `/v1/agents/${agentId}/tasks`);
    if (check.body.tasks[0].status === 'completed') break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.deepEqual(computePayloads.map((p) => p.action), ['list_targets', 'exec_sandbox', 'exec_home']);
  assert.equal(computePayloads[2].ownerApproved, true);
});
