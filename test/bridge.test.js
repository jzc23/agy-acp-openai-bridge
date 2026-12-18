import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeProxyUrl } from '../src/acp.js';
import { createBridgeServer, detectOutputToolWrapper, humanizeAgyError } from '../src/bridge.js';
import { analyzeMessages, computeChatKey, extractModelFamily } from '../src/sessions.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

function createMockSessionPool(handler) {
  const warnings = [];
  return {
    latestTier: { id: 'pro', name: 'Pro' },
    addWarning(code, message) {
      warnings.push({ code, message });
    },
    clearWarnings() {
      warnings.length = 0;
    },
    getStats() {
      return {
        activeSessions: 0,
        queuedChats: 0,
        warnings,
        lastTurnMetrics: null,
        totals: { turns: 0, reusedTurns: 0, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, thoughtTokens: 0 },
        sessions: [],
      };
    },
    async runChatTurn(params) {
      return handler(params);
    },
  };
}

test('bridge rejects non-loopback bind host', () => {
  assert.throws(
    () =>
      createBridgeServer({
        host: '0.0.0.0',
        port: 0,
        sessionPool: createMockSessionPool(async () => ({ text: 'ok' })),
        getModels: () => ['gemini-4-neon-medium'],
      }),
    /Security violation/,
  );
});

test('OpenAI /health, /v1/models, non-stream and stream /v1/chat/completions', async () => {
  const sessionPool = createMockSessionPool(async ({ model, onChunk }) => {
    if (onChunk) {
      onChunk('Hello ');
      onChunk('World!');
    }
    return {
      text: 'Hello World!',
      finishReason: 'stop',
      usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
      permissionDeniedCount: 0,
      thoughtChars: 0,
      model,
    };
  });

  const bridge = createBridgeServer({
    host: '127.0.0.1',
    port: 0,
    publicDir: PUBLIC_DIR,
    sessionPool,
    getModels: () => ['gemini-4-neon-medium', 'claude-sonnet-5-5-medium'],
  });

  const { port } = await bridge.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Static dashboard HTML
    const uiRes = await fetch(`${baseUrl}/`);
    assert.equal(uiRes.status, 200);
    assert.match(uiRes.headers.get('content-type') || '', /text\/html/);
    const html = await uiRes.text();
    assert.match(html, /AGY ACP OpenAI Bridge/);

    // 2. Health endpoint
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.authRequired, false);

    // 3. Models endpoint + CORS (including subpath /chat/completions/models compatibility)
    const modelsRes = await fetch(`${baseUrl}/v1/models`);
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.headers.get('access-control-allow-origin'), '*');
    const modelsJson = await modelsRes.json();
    assert.equal(modelsJson.object, 'list');
    assert.equal(typeof modelsJson.data[0].created, 'number');
    assert.deepEqual(
      modelsJson.data.map((m) => m.id),
      ['gemini-4-neon-medium', 'claude-sonnet-5-5-medium'],
    );

    const compatModelsRes = await fetch(`${baseUrl}/v1/chat/completions/models`);
    assert.equal(compatModelsRes.status, 200);
    const compatModelsJson = await compatModelsRes.json();
    assert.equal(compatModelsJson.data.length, 2);

    // 4. Non-streaming chat completion
    const nonStreamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-medium',
        stream: false,
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    });
    assert.equal(nonStreamRes.status, 200);
    const nonStreamJson = await nonStreamRes.json();
    assert.equal(nonStreamJson.object, 'chat.completion');
    assert.equal(nonStreamJson.choices[0].message.content, 'Hello World!');
    assert.equal(nonStreamJson.usage.total_tokens, 17);

    // 5. Streaming SSE chat completion
    const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-medium',
        stream: true,
        messages: [{ role: 'user', content: 'Stream hi' }],
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') || '', /text\/event-stream/);
    const sseBody = await streamRes.text();
    assert.match(sseBody, /"content":"Hello "/);
    assert.match(sseBody, /"content":"World!"/);
    assert.match(sseBody, /data: \[DONE\]/);
  } finally {
    await bridge.close();
  }
});

test('optional API Key authentication protects /v1/* and /admin/* while keeping /health open', async () => {
  const runtimeCfg = { turnTimeoutSeconds: 300, includeThoughts: false };
  const bridge = createBridgeServer({
    host: '127.0.0.1',
    port: 0,
    apiKey: 'secret-local-token',
    sessionPool: createMockSessionPool(async () => ({ text: 'authed' })),
    getModels: () => ['gemini-4-neon-medium'],
    admin: {
      getStatus: async () => ({ ok: true, config: runtimeCfg }),
      updateConfig: async (patch) => {
        Object.assign(runtimeCfg, patch);
        return { ok: true, config: runtimeCfg };
      },
    },
  });

  const { port } = await bridge.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal((await healthRes.json()).authRequired, true);

    const unauthModels = await fetch(`${baseUrl}/v1/models`);
    assert.equal(unauthModels.status, 401);

    const unauthAdmin = await fetch(`${baseUrl}/admin/status`);
    assert.equal(unauthAdmin.status, 401);

    const authedModels = await fetch(`${baseUrl}/v1/models`, {
      headers: { Authorization: 'Bearer secret-local-token' },
    });
    assert.equal(authedModels.status, 200);

    const authedConfig = await fetch(`${baseUrl}/admin/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'secret-local-token',
      },
      body: JSON.stringify({ includeThoughts: true }),
    });
    assert.equal(authedConfig.status, 200);
    assert.equal((await authedConfig.json()).config.includeThoughts, true);
  } finally {
    await bridge.close();
  }
});

test('tool wrapper detection and session message analysis work standalone', () => {
  const wrapper = detectOutputToolWrapper({
    tools: [
      {
        type: 'function',
        function: {
          name: 'submit_story_output',
          parameters: {
            type: 'object',
            properties: { response: { type: 'string' } },
            required: ['response'],
          },
        },
      },
    ],
  });
  assert.deepEqual(wrapper, { toolName: 'submit_story_output', argKey: 'response' });

  const messages = [
    { role: 'system', content: 'You are a helpful assistant.' },
    { role: 'user', content: 'Hello' },
    { role: 'assistant', content: 'Hi there!' },
    { role: 'user', content: 'How are you?' },
  ];
  const key1 = computeChatKey(messages);
  const key2 = computeChatKey([...messages, { role: 'assistant', content: 'Good!' }, { role: 'user', content: 'Next?' }]);
  assert.equal(key1, key2);

  const analyzed = analyzeMessages(messages);
  assert.equal(analyzed.userText, 'How are you?');
  assert.match(analyzed.systemPrompt, /You are a helpful assistant/);
  assert.match(analyzed.systemPrompt, /<prior_conversation_history>/);

  // Upstream v1.1.12 helpers: model family lanes, proxy URL normalization, friendly error translation
  assert.equal(extractModelFamily('gemini-4-neon-medium'), 'gemini-4-neon');
  assert.equal(extractModelFamily('claude-sonnet-5-5-high'), 'claude-sonnet-5-5');
  assert.equal(normalizeProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(normalizeProxyUrl('socks5://127.0.0.1:10808'), 'socks5://127.0.0.1:10808');
  assert.match(humanizeAgyError(new Error('RESOURCE_EXHAUSTED 429')), /速率限制或模型额度见底/);
  assert.match(humanizeAgyError(new Error('PROHIBITED_CONTENT')), /安全护甲/);
});
