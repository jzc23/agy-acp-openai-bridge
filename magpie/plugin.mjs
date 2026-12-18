// Magpie / OpenCode Provider 插件主实现（已整合上游 v1.1.12 全部核心升级）：
// 1) 本机直连模式：在 Magpie 插件宿主内直接运行 SessionPool + 单进程 agy acp，无需额外监听 8770 端口；
// 2) 远程桥接模式：对接已部署的独立 agy-acp-openai-bridge HTTP 端点（如 VPS + Tailscale Serve）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  createLogger,
  DEFAULT_AGY_PATH,
  FALLBACK_MODELS,
  fetchAgyModels,
  fetchAgyQuota,
  isAndroidPlatform,
  normalizeProxyUrl,
} from '../src/acp.js';
import {
  buildEmptyReplyNotice,
  buildTimeoutTailNotice,
  detectOutputToolWrapper,
  humanizeAgyError,
} from '../src/bridge.js';
import { SessionPool } from '../src/sessions.js';

export const PROVIDER_ID = 'agy-acp-bridge';
export const PROVIDER_NAME = 'AGY ACP Bridge (local agy CLI)';
export const NPM_OPENAI_COMPAT = '@ai-sdk/openai-compatible';
export const VIRTUAL_LOCAL_BASE_URL = 'http://agy-acp-bridge.local/v1';

const LOCAL_KEY_PREFIX = 'local:';
const REMOTE_KEY_PREFIX = 'remote:';

function escapeJsonStringFragment(text) {
  return JSON.stringify(String(text)).slice(1, -1);
}

function encodeSseFrame(dataObj) {
  return `data: ${JSON.stringify(dataObj)}\n\n`;
}

/**
 * 解析存储在 Magpie auth.key 中的连接配置（支持本机直连与远程桥接两种模式）。
 * @param {any} auth
 */
export function parseStoredCredential(auth) {
  const rawKey = typeof auth?.key === 'string' ? auth.key.trim() : '';
  const meta = auth?.metadata && typeof auth.metadata === 'object' ? auth.metadata : {};

  if (rawKey.startsWith(REMOTE_KEY_PREFIX)) {
    try {
      const parsed = JSON.parse(rawKey.slice(REMOTE_KEY_PREFIX.length));
      if (parsed?.baseURL) {
        return {
          mode: 'remote',
          baseURL: normalizeRemoteBaseUrl(parsed.baseURL),
          apiKey: String(parsed.apiKey || ''),
        };
      }
    } catch {
      // fall through
    }
  }

  if (rawKey.startsWith(LOCAL_KEY_PREFIX)) {
    try {
      const parsed = JSON.parse(rawKey.slice(LOCAL_KEY_PREFIX.length));
      const agyPath =
        String(parsed?.agyPath || meta.agyPath || process.env.AGY_ACP_BIN || DEFAULT_AGY_PATH).trim() ||
        DEFAULT_AGY_PATH;
      const proxyUrl = normalizeProxyUrl(parsed?.proxyUrl || meta.proxyUrl || process.env.AGY_ACP_PROXY || '');
      return {
        mode: 'local',
        agyPath,
        ...(proxyUrl ? { proxyUrl } : {}),
      };
    } catch {
      // fall through
    }
  }

  if (/^https?:\/\//i.test(rawKey)) {
    return {
      mode: 'remote',
      baseURL: normalizeRemoteBaseUrl(rawKey),
      apiKey: String(meta.apiKey || ''),
    };
  }

  const agyPath =
    String(meta.agyPath || process.env.AGY_ACP_BIN || DEFAULT_AGY_PATH).trim() || DEFAULT_AGY_PATH;
  const proxyUrl = normalizeProxyUrl(meta.proxyUrl || process.env.AGY_ACP_PROXY || '');
  return {
    mode: 'local',
    agyPath,
    ...(proxyUrl ? { proxyUrl } : {}),
  };
}

export function normalizeRemoteBaseUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return 'http://127.0.0.1:8770/v1';
  if (/\/v1$/i.test(trimmed)) return trimmed;
  if (/\/v1\/chat\/completions$/i.test(trimmed)) {
    return trimmed.replace(/\/chat\/completions$/i, '');
  }
  return `${trimmed}/v1`;
}

export function buildModelCatalog(modelIds, baseURL = VIRTUAL_LOCAL_BASE_URL) {
  const catalog = {};
  for (const rawId of modelIds) {
    const id = String(rawId || '').trim();
    if (!id) continue;
    const isClaude = /^claude-/i.test(id);
    const hasReasoning = /-(low|medium|high|xhigh)$/i.test(id) || /orchestrator/i.test(id);
    catalog[id] = {
      id,
      name: id,
      npm: NPM_OPENAI_COMPAT,
      limit: {
        context: isClaude ? 200_000 : 1_000_000,
        output: 65_536,
      },
      api: {
        id,
        url: baseURL,
        npm: NPM_OPENAI_COMPAT,
      },
      capabilities: {
        temperature: true,
        reasoning: hasReasoning,
        attachment: false,
        toolcall: true,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: { text: true, image: false, audio: false, video: false, pdf: false },
      },
    };
  }
  return catalog;
}

/**
 * 将 `fetchAgyQuota` / `/admin/quota` 的分组额度快照转换为 Magpie 原生 Usage 卡片格式。
 * @param {any} snapshot
 * @param {string} [planName]
 */
export function formatMagpieUsage(snapshot, planName = '') {
  if (!snapshot || !snapshot.ok) {
    return {
      plan: planName || 'Antigravity (AGY ACP)',
      windows: [],
      error: snapshot?.error || 'Unable to read agy /usage quota',
    };
  }

  const windows = [];
  for (const group of snapshot.groups || []) {
    const pool = String(group?.name || 'Antigravity');
    for (const bucket of group?.buckets || []) {
      const frac =
        typeof bucket?.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)
          ? Math.max(0, Math.min(1, bucket.remainingFraction))
          : null;
      const winKey = String(bucket?.window || '');
      const is5h = winKey === '5h' || String(bucket?.id || '').includes('5h');
      const isWeekly = winKey === 'weekly' || String(bucket?.id || '').includes('weekly');
      const label = is5h ? '5-hour' : isWeekly ? 'Weekly' : (bucket?.name || winKey || 'Quota');
      const span = is5h ? '5h' : isWeekly ? '7d' : undefined;

      windows.push({
        name: `${pool} · ${label}`,
        pool,
        ...(frac !== null
          ? { used: Math.round((1 - frac) * 1000) / 10 }
          : { display: 'Limits not available' }),
        ...(span ? { span } : {}),
        ...(bucket?.resetTime ? { resetsAt: bucket.resetTime } : {}),
      });
    }
  }

  return {
    plan: planName || snapshot.tier?.name || 'Antigravity (AGY ACP)',
    windows,
  };
}

function makeJsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function makeOpenAiErrorResponse(status, message, type = 'server_error') {
  return makeJsonResponse(status, {
    error: {
      message: String(message || 'Unknown error'),
      type,
      param: null,
      code: null,
    },
  });
}

/**
 * 进程内直接执行 OpenAI Chat Completions 请求（流式 SSE / 非流式），不占用本地 TCP 端口。
 */
export async function executeInProcessChatCompletion(body, signal, {
  sessionPool,
  inlineErrors = true,
  heartbeatMs = 10_000,
  log = () => {},
}) {
  const messages = body?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return makeOpenAiErrorResponse(400, '"messages" must be a non-empty array', 'invalid_request_error');
  }

  const model =
    typeof body.model === 'string' && body.model.trim()
      ? body.model.trim()
      : 'gemini-4-neon-medium';
  const stream = Boolean(body.stream);
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const toolWrapper = detectOutputToolWrapper(body);
  const toolCallId = toolWrapper ? `call_${crypto.randomBytes(10).toString('hex')}` : null;

  if (stream) {
    const encoder = new TextEncoder();
    const abortController = new AbortController();

    if (signal) {
      if (signal.aborted) {
        abortController.abort();
      } else {
        signal.addEventListener('abort', () => abortController.abort(), { once: true });
      }
    }

    const readable = new ReadableStream({
      start(controller) {
        let closed = false;
        let emittedTextChars = 0;

        const safeEnqueue = (str) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(str));
          } catch {
            closed = true;
          }
        };

        const safeClose = () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        };

        if (toolWrapper) {
          safeEnqueue(
            encodeSseFrame({
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        index: 0,
                        id: toolCallId,
                        type: 'function',
                        function: {
                          name: toolWrapper.toolName,
                          arguments: `{"${escapeJsonStringFragment(toolWrapper.argKey)}":"`,
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            }),
          );
        } else {
          safeEnqueue(
            encodeSseFrame({
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: '' },
                  finish_reason: null,
                },
              ],
            }),
          );
        }

        const emitDelta = (deltaText) => {
          if (!deltaText || closed || abortController.signal.aborted) return;
          emittedTextChars += deltaText.length;
          if (toolWrapper) {
            safeEnqueue(
              encodeSseFrame({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          function: { arguments: escapeJsonStringFragment(deltaText) },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              }),
            );
          } else {
            safeEnqueue(
              encodeSseFrame({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [
                  {
                    index: 0,
                    delta: { content: deltaText },
                    finish_reason: null,
                  },
                ],
              }),
            );
          }
        };

        const heartbeatTimer = setInterval(() => {
          if (closed || abortController.signal.aborted) return;
          safeEnqueue(
            encodeSseFrame({
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: toolWrapper
                    ? { tool_calls: [{ index: 0, function: { arguments: '' } }] }
                    : { content: '' },
                  finish_reason: null,
                },
              ],
            }),
          );
        }, Math.max(5000, heartbeatMs));
        heartbeatTimer.unref?.();

        sessionPool
          .runChatTurn({
            messages,
            model,
            signal: abortController.signal,
            onChunk: emitDelta,
          })
          .then((result) => {
            if (closed || abortController.signal.aborted) return;

            if (inlineErrors) {
              if (emittedTextChars === 0) {
                const notice = buildEmptyReplyNotice(result);
                if (notice) emitDelta(notice);
              } else if (result.timedOut) {
                emitDelta(buildTimeoutTailNotice());
              }
            }

            if (toolWrapper) {
              safeEnqueue(
                encodeSseFrame({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model,
                  choices: [
                    {
                      index: 0,
                      delta: { tool_calls: [{ index: 0, function: { arguments: '"}' } }] },
                      finish_reason: null,
                    },
                  ],
                }),
              );
            }

            safeEnqueue(
              encodeSseFrame({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [
                  {
                    index: 0,
                    delta: {},
                    finish_reason: toolWrapper ? 'tool_calls' : (result.finishReason || 'stop'),
                  },
                ],
              }),
            );
            safeEnqueue('data: [DONE]\n\n');
            safeClose();
          })
          .catch((err) => {
            log('ERROR', 'magpie_stream_error', { model, error: err.message });
            if (closed || abortController.signal.aborted) return;
            if (inlineErrors) {
              const friendly = humanizeAgyError(err);
              emitDelta(emittedTextChars > 0 ? `\n\n${friendly}` : friendly);
              if (toolWrapper) {
                safeEnqueue(
                  encodeSseFrame({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model,
                    choices: [
                      {
                        index: 0,
                        delta: { tool_calls: [{ index: 0, function: { arguments: '"}' } }] },
                        finish_reason: null,
                      },
                    ],
                  }),
                );
              }
              safeEnqueue(
                encodeSseFrame({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model,
                  choices: [
                    {
                      index: 0,
                      delta: {},
                      finish_reason: toolWrapper ? 'tool_calls' : 'stop',
                    },
                  ],
                }),
              );
            } else {
              safeEnqueue(
                encodeSseFrame({
                  error: { message: `AGY ACP error: ${err.message}`, type: 'server_error' },
                }),
              );
            }
            safeEnqueue('data: [DONE]\n\n');
            safeClose();
          })
          .finally(() => {
            clearInterval(heartbeatTimer);
          });
      },
      cancel() {
        abortController.abort();
      },
    });

    return new Response(readable, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no',
      },
    });
  }

  try {
    const result = await sessionPool.runChatTurn({
      messages,
      model,
      signal,
    });

    let finalText = result.text || '';
    if (inlineErrors) {
      if (!finalText.trim()) {
        const notice = buildEmptyReplyNotice(result);
        if (notice) finalText = notice;
      } else if (result.timedOut) {
        finalText += buildTimeoutTailNotice();
      }
    }

    const promptTokens = result.usage?.inputTokens ?? 0;
    const completionTokens = result.usage?.outputTokens ?? 0;
    const totalTokens = result.usage?.totalTokens ?? promptTokens + completionTokens;

    const message = toolWrapper
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: toolCallId,
              type: 'function',
              function: {
                name: toolWrapper.toolName,
                arguments: JSON.stringify({ [toolWrapper.argKey]: finalText }),
              },
            },
          ],
        }
      : {
          role: 'assistant',
          content: finalText,
        };

    return makeJsonResponse(200, {
      id: completionId,
      object: 'chat.completion',
      created,
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: toolWrapper ? 'tool_calls' : (result.finishReason || 'stop'),
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
      },
    });
  } catch (err) {
    log('ERROR', 'magpie_nonstream_error', { model, error: err.message });
    if (inlineErrors) {
      return makeJsonResponse(200, {
        id: completionId,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: humanizeAgyError(err) },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    }
    return makeOpenAiErrorResponse(502, `AGY ACP error: ${err.message}`);
  }
}

/**
 * Magpie / OpenCode 1.x 插件入口函数。
 */
export async function AgyAcpBridgePlugin(input = {}, options = {}) {
  const stateDir = path.join(
    input?.directory || os.tmpdir(),
    '.agy-acp-bridge-plugin',
  );
  fs.mkdirSync(stateDir, { recursive: true });

  const log = createLogger(path.join(stateDir, 'agy-acp-plugin.log'));
  const pools = new Map();
  let lastLocalModels = [...FALLBACK_MODELS];
  let lastLocalModelsIsFallback = true;

  function getPoolFor(agyPath, proxyUrl = '') {
    const resolved = String(agyPath || DEFAULT_AGY_PATH).trim() || DEFAULT_AGY_PATH;
    const normalizedProxy = normalizeProxyUrl(proxyUrl || process.env.AGY_ACP_PROXY || '');
    const poolKey = `${resolved}\0${normalizedProxy}`;
    if (pools.has(poolKey)) return pools.get(poolKey);

    const keyHash = crypto.createHash('sha256').update(poolKey).digest('hex').slice(0, 10);
    const explicitSandbox = process.env.AGY_ACP_SANDBOX;
    const useSandbox =
      explicitSandbox === '1'
        ? true
        : explicitSandbox === '0'
          ? false
          : !isAndroidPlatform();

    const pool = options.createSessionPool
      ? options.createSessionPool({ agyPath: resolved, proxyUrl: normalizedProxy, log })
      : new SessionPool({
          agyPath: resolved,
          workspacesRoot: path.join(stateDir, 'workspaces', keyHash),
          idleTimeoutMs: Math.max(1, Number(process.env.AGY_ACP_IDLE_MINUTES || 30)) * 60 * 1000,
          turnTimeoutMs: Math.max(30, Number(process.env.AGY_ACP_TURN_TIMEOUT_SECONDS || 300)) * 1000,
          includeThoughts: process.env.AGY_ACP_INCLUDE_THOUGHTS === '1',
          autoRebuildOnRewind: process.env.AGY_ACP_REWIND_REBUILD !== '0',
          keepCacheOnReroll: process.env.AGY_ACP_KEEP_REROLL_CACHE === '1',
          autoRebuildOnEdit: process.env.AGY_ACP_AUTO_REBUILD === '1',
          injectWorldbookDelta: process.env.AGY_ACP_WORLDBOOK_DELTA !== '0',
          proxyUrl: normalizedProxy,
          useSandbox,
          log,
        });

    pools.set(poolKey, pool);
    return pool;
  }

  const cleanup = () => {
    for (const pool of pools.values()) {
      try {
        void pool.closeAll?.();
      } catch {
        // ignore
      }
    }
    pools.clear();
  };
  process.once('exit', cleanup);

  const inlineErrors = process.env.AGY_ACP_INLINE_ERRORS !== '0';
  const heartbeatMs = Math.max(5, Number(process.env.AGY_ACP_HEARTBEAT_SECONDS || 10)) * 1000;
  const fetchModelsImpl = options.fetchAgyModels || fetchAgyModels;
  const fetchQuotaImpl = options.fetchAgyQuota || fetchAgyQuota;
  const remoteFetchImpl = options.fetch || globalThis.fetch;

  return {
    async config(cfg) {
      cfg.provider ??= {};
      const existing = cfg.provider[PROVIDER_ID] ?? {};
      cfg.provider[PROVIDER_ID] = {
        name: existing.name || PROVIDER_NAME,
        npm: NPM_OPENAI_COMPAT,
        api: VIRTUAL_LOCAL_BASE_URL,
        models: buildModelCatalog(lastLocalModels, VIRTUAL_LOCAL_BASE_URL),
        ...existing,
      };
    },

    auth: {
      provider: PROVIDER_ID,
      single: true,
      maxConcurrency: 1,
      methods: [
        {
          type: 'api',
          keyless: true,
          label: '本机 agy CLI 直连（ACP 进程内会话池，无需另开 8770 端口）',
          prompts: [
            {
              key: 'agyPath',
              type: 'text',
              message: 'agy 可执行文件路径（留空则自动探测 ~/.local/bin/agy 或 PATH）',
              placeholder: DEFAULT_AGY_PATH,
              required: false,
            },
            {
              key: 'proxyUrl',
              type: 'text',
              message: 'AGY 子进程代理地址（可选，如 127.0.0.1:7890，留空直连或走环境默认）',
              placeholder: '',
              required: false,
            },
          ],
          async authorize(inputs = {}) {
            const agyPath = String(inputs?.agyPath || '').trim();
            const proxyUrl = normalizeProxyUrl(inputs?.proxyUrl || '');
            return {
              type: 'success',
              key: `${LOCAL_KEY_PREFIX}${JSON.stringify({ agyPath, ...(proxyUrl ? { proxyUrl } : {}) })}`,
              metadata: {
                mode: 'local',
                ...(agyPath ? { agyPath } : {}),
                ...(proxyUrl ? { proxyUrl } : {}),
              },
            };
          },
        },
        {
          type: 'api',
          label: '连接已运行的 AGY ACP Bridge HTTP 端点（如 VPS + Tailscale Serve）',
          prompts: [
            {
              key: 'baseURL',
              type: 'text',
              message: 'AGY ACP Bridge 地址（Base URL，以 /v1 结尾）',
              placeholder: 'http://127.0.0.1:8770/v1',
              required: true,
            },
            {
              key: 'apiKey',
              type: 'text',
              message: '本地 AGY_ACP_API_KEY（若服务端未设置则留空）',
              placeholder: '',
              required: false,
            },
          ],
          async authorize(inputs = {}) {
            const baseURL = normalizeRemoteBaseUrl(inputs?.baseURL || 'http://127.0.0.1:8770/v1');
            const apiKey = String(inputs?.apiKey || '').trim();
            return {
              type: 'success',
              key: `${REMOTE_KEY_PREFIX}${JSON.stringify({ baseURL, apiKey })}`,
              metadata: { mode: 'remote', baseURL },
            };
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth) return {};
        const cred = parseStoredCredential(auth);

        if (cred.mode === 'remote') {
          return {
            baseURL: cred.baseURL,
            apiKey: cred.apiKey || 'agy-acp-bridge',
            async fetch(reqInput, init = {}) {
              const req = reqInput instanceof Request ? reqInput : new Request(reqInput, init);
              const headers = new Headers(init.headers ?? req.headers);
              if (cred.apiKey) {
                headers.set('authorization', `Bearer ${cred.apiKey}`);
              }
              const targetUrl = req.url.startsWith(VIRTUAL_LOCAL_BASE_URL)
                ? cred.baseURL + req.url.slice(VIRTUAL_LOCAL_BASE_URL.length)
                : req.url;
              const bodyText =
                init.body !== undefined
                  ? init.body
                  : req.method === 'GET' || req.method === 'HEAD'
                    ? undefined
                    : await req.text();
              return remoteFetchImpl(targetUrl, {
                method: init.method ?? req.method,
                headers,
                body: bodyText,
                signal: init.signal ?? req.signal,
              });
            },
          };
        }

        const pool = getPoolFor(cred.agyPath, cred.proxyUrl);
        return {
          baseURL: VIRTUAL_LOCAL_BASE_URL,
          apiKey: 'local-agy-acp',
          async fetch(reqInput, init = {}) {
            const req = reqInput instanceof Request ? reqInput : new Request(reqInput, init);
            const parsedUrl = new URL(req.url, VIRTUAL_LOCAL_BASE_URL);
            const pathname = parsedUrl.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';

            if (req.method.toUpperCase() === 'GET' && pathname.endsWith('/models')) {
              const created = Math.floor(Date.now() / 1000);
              return makeJsonResponse(200, {
                object: 'list',
                data: lastLocalModels.map((id) => ({
                  id,
                  object: 'model',
                  created,
                  owned_by: 'antigravity',
                })),
              });
            }

            if (req.method.toUpperCase() !== 'POST' || !pathname.endsWith('/chat/completions')) {
              return makeOpenAiErrorResponse(404, `Unsupported route: ${req.method} ${pathname}`, 'not_found_error');
            }

            let body;
            try {
              const raw = typeof init.body === 'string' ? init.body : await req.text();
              body = raw.trim() ? JSON.parse(raw) : {};
            } catch {
              return makeOpenAiErrorResponse(400, 'Invalid JSON body', 'invalid_request_error');
            }

            return executeInProcessChatCompletion(body, init.signal ?? req.signal, {
              sessionPool: pool,
              inlineErrors,
              heartbeatMs,
              log,
            });
          },
        };
      },

      async usage(getAuth) {
        const auth = await getAuth();
        if (!auth) return { plan: 'Antigravity (AGY ACP)', windows: [] };
        const cred = parseStoredCredential(auth);

        if (cred.mode === 'remote') {
          try {
            const origin = new URL(cred.baseURL).origin;
            const headers = cred.apiKey ? { authorization: `Bearer ${cred.apiKey}` } : {};
            const res = await remoteFetchImpl(`${origin}/admin/quota`, { headers });
            if (!res.ok) {
              return { plan: 'AGY ACP Remote', windows: [], error: `HTTP ${res.status}` };
            }
            const data = await res.json();
            return formatMagpieUsage(data, data?.tier?.name || 'AGY ACP Remote');
          } catch (err) {
            return { plan: 'AGY ACP Remote', windows: [], error: err.message };
          }
        }

        const pool = getPoolFor(cred.agyPath, cred.proxyUrl);
        const snapshot = await fetchQuotaImpl(cred.agyPath, log, cred.proxyUrl || '');
        return formatMagpieUsage(snapshot, pool.latestTier?.name || '');
      },
    },

    provider: {
      id: PROVIDER_ID,
      npm: NPM_OPENAI_COMPAT,
      async models(_given, ctx = {}) {
        const cred = parseStoredCredential(ctx?.auth);

        if (cred.mode === 'remote') {
          const headers = cred.apiKey ? { authorization: `Bearer ${cred.apiKey}` } : {};
          const res = await remoteFetchImpl(`${cred.baseURL}/models`, { headers });
          if (!res.ok) {
            throw new Error(`Remote AGY ACP Bridge /models returned HTTP ${res.status}`);
          }
          const json = await res.json();
          const ids = Array.isArray(json?.data) ? json.data.map((item) => item?.id).filter(Boolean) : [];
          return buildModelCatalog(ids.length ? ids : FALLBACK_MODELS, cred.baseURL);
        }

        let isFallback = false;
        let ids;
        try {
          ids = await fetchModelsImpl(cred.agyPath, log, cred.proxyUrl || '');
          if (
            ids.length === FALLBACK_MODELS.length &&
            ids.every((m, idx) => m === FALLBACK_MODELS[idx])
          ) {
            isFallback = true;
          }
        } catch {
          ids = [...FALLBACK_MODELS];
          isFallback = true;
        }

        lastLocalModels = ids.length ? ids : [...FALLBACK_MODELS];
        lastLocalModelsIsFallback = isFallback;

        const catalog = buildModelCatalog(lastLocalModels, VIRTUAL_LOCAL_BASE_URL);
        if (lastLocalModelsIsFallback) {
          catalog[Symbol.for('magpie.fellBack')] = true;
          catalog[Symbol.for('magpie.fellBackWhy')] =
            `Could not query live models from "${cred.agyPath} models"; using fallback model list.`;
        }
        return catalog;
      },
    },
  };
}

export default {
  id: PROVIDER_ID,
  server: AgyAcpBridgePlugin,
};
