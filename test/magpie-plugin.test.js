import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import opencodeV1 from '../opencode.mjs';
import opencodeV2 from '../opencode2.mjs';
import {
  AgyAcpBridgePlugin,
  formatMagpieUsage,
  NPM_OPENAI_COMPAT,
  parseStoredCredential,
  PROVIDER_ID,
  VIRTUAL_LOCAL_BASE_URL,
} from '../magpie/plugin.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Magpie / OpenCode 1.x and 2.x entry points conform to plugin host contract', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  assert.equal(pkg.main, './opencode.mjs');
  assert.equal(pkg.exports['.'], './opencode2.mjs');
  assert.equal(Object.hasOwn(pkg.exports, './server'), false, 'exports["./server"] must not shadow main opencode.mjs in Magpie');

  // OpenCode 1.x / Magpie plugin host contract
  assert.equal(opencodeV1.id, PROVIDER_ID);
  assert.equal(typeof opencodeV1.server, 'function');

  // OpenCode 2.x contract
  assert.equal(opencodeV2.id, pkg.name);
  assert.equal(typeof opencodeV2.setup, 'function');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-agy-check-'));
  try {
    const hooks = await opencodeV1.server({
      directory: tmpDir,
      worktree: tmpDir,
      project: {},
      client: { app: { log: async () => {} }, auth: { set: async () => {} } },
    });

    // config hook
    const cfg = { provider: {} };
    await hooks.config(cfg);
    const providerCfg = cfg.provider[PROVIDER_ID];
    assert.ok(providerCfg, 'config registers provider');
    assert.equal(providerCfg.npm, NPM_OPENAI_COMPAT);
    assert.ok(Object.keys(providerCfg.models).length > 0, 'config provides default models');

    // auth hook
    assert.equal(hooks.auth.provider, PROVIDER_ID);
    assert.equal(typeof hooks.auth.loader, 'function');
    assert.equal(typeof hooks.auth.usage, 'function');
    assert.ok(Array.isArray(hooks.auth.methods) && hooks.auth.methods.length === 2);
    for (const m of hooks.auth.methods) {
      assert.equal(m.type, 'api');
      assert.equal(typeof m.authorize, 'function');
    }

    // provider.models hook
    assert.equal(hooks.provider.id, PROVIDER_ID);
    assert.equal(typeof hooks.provider.models, 'function');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('local mode plugin loader executes streaming & non-streaming chat in-process + usage & models', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-agy-local-'));
  try {
    const hooks = await AgyAcpBridgePlugin(
      { directory: tmpDir },
      {
        fetchAgyModels: async () => ['gemini-4-neon-medium', 'claude-sonnet-5-5-medium'],
        fetchAgyQuota: async () => ({
          ok: true,
          fetchedAt: '2026-12-07T12:00:00Z',
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini_5h',
                  window: '5h',
                  remainingFraction: 0.75,
                  resetTime: '2026-12-07T17:00:00Z',
                },
                {
                  id: 'gemini_weekly',
                  window: 'weekly',
                  remainingFraction: 0.9,
                  resetTime: '2026-12-14T00:00:00Z',
                },
              ],
            },
          ],
        }),
        createSessionPool: () => ({
          latestTier: { id: 'pro', name: 'Google AI Pro' },
          async runChatTurn({ onChunk }) {
            if (onChunk) {
              onChunk('Magpie ');
              onChunk('ACP!');
            }
            return {
              text: 'Magpie ACP!',
              finishReason: 'stop',
              usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24 },
              permissionDeniedCount: 0,
              thoughtChars: 0,
            };
          },
          async closeAll() {},
        }),
      },
    );

    const authResult = await hooks.auth.methods[0].authorize({
      agyPath: '/custom/bin/agy',
      proxyUrl: '127.0.0.1:7890',
    });
    assert.equal(authResult.type, 'success');
    const authObj = { type: 'api', key: authResult.key, metadata: authResult.metadata };
    assert.deepEqual(parseStoredCredential(authObj), {
      mode: 'local',
      agyPath: '/custom/bin/agy',
      proxyUrl: 'http://127.0.0.1:7890',
    });

    // provider.models discovery
    const catalog = await hooks.provider.models({}, { auth: authObj });
    assert.deepEqual(Object.keys(catalog), ['gemini-4-neon-medium', 'claude-sonnet-5-5-medium']);
    assert.equal(catalog[Symbol.for('magpie.fellBack')], undefined);

    // auth.usage card formatting
    const usage = await hooks.auth.usage(async () => authObj);
    assert.equal(usage.plan, 'Google AI Pro');
    assert.equal(usage.windows.length, 2);
    assert.equal(usage.windows[0].used, 25);
    assert.equal(usage.windows[0].span, '5h');
    assert.equal(usage.windows[1].used, 10);
    assert.equal(usage.windows[1].span, '7d');

    // auth.loader.fetch non-streaming + streaming
    const loaded = await hooks.auth.loader(async () => authObj);
    assert.equal(loaded.baseURL, VIRTUAL_LOCAL_BASE_URL);

    const res1 = await loaded.fetch(`${VIRTUAL_LOCAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-medium',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res1.status, 200);
    const json1 = await res1.json();
    assert.equal(json1.choices[0].message.content, 'Magpie ACP!');

    const res2 = await loaded.fetch(`${VIRTUAL_LOCAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-medium',
        stream: true,
        messages: [{ role: 'user', content: 'stream' }],
      }),
    });
    assert.equal(res2.status, 200);
    const sse = await res2.text();
    assert.match(sse, /"content":"Magpie "/);
    assert.match(sse, /"content":"ACP!"/);
    assert.match(sse, /data: \[DONE\]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('remote mode plugin forwards requests and quota reads to standalone HTTP bridge', async () => {
  const seen = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-agy-remote-'));
  try {
    const hooks = await AgyAcpBridgePlugin(
      { directory: tmpDir },
      {
        fetch: async (url, init) => {
          seen.push({ url, auth: new Headers(init?.headers).get('authorization') });
          if (String(url).endsWith('/models')) {
            return new Response(JSON.stringify({ object: 'list', data: [{ id: 'gemini-4-neon-high' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (String(url).endsWith('/admin/quota')) {
            return new Response(
              JSON.stringify({
                ok: true,
                tier: { name: 'Remote Pro' },
                groups: [{ name: 'Claude', buckets: [{ window: '5h', remainingFraction: 0.6 }] }],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              id: 'chatcmpl-remote',
              object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content: 'from-vps' }, finish_reason: 'stop' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    );

    const authRes = await hooks.auth.methods[1].authorize({
      baseURL: 'https://vps.example.ts.net:8443/v1',
      apiKey: 'my-secret',
    });
    const authObj = { type: 'api', key: authRes.key, metadata: authRes.metadata };

    const models = await hooks.provider.models({}, { auth: authObj });
    assert.deepEqual(Object.keys(models), ['gemini-4-neon-high']);

    const usage = await hooks.auth.usage(async () => authObj);
    assert.equal(usage.plan, 'Remote Pro');
    assert.equal(usage.windows[0].used, 40);

    const loaded = await hooks.auth.loader(async () => authObj);
    const chatRes = await loaded.fetch(`${loaded.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-4-neon-high', messages: [{ role: 'user', content: 'ping' }] }),
    });
    assert.equal((await chatRes.json()).choices[0].message.content, 'from-vps');
    assert.ok(seen.every((s) => s.auth === 'Bearer my-secret'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('formatMagpieUsage handles failed snapshot gracefully', () => {
  const out = formatMagpieUsage({ ok: false, error: 'spawn agy ENOENT' });
  assert.deepEqual(out.windows, []);
  assert.equal(out.error, 'spawn agy ENOENT');
});
