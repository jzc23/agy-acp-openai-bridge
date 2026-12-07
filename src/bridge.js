// 独立 OpenAI 兼容 HTTP 桥 + 管理接口 + 本地控制台静态托管
// 强制监听 127.0.0.1，提供 SSE 心跳、单字符串输出封装 tool_calls 打包、可选 Bearer 鉴权与 CORS
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const PREFERRED_WRAPPER_NAMES = new Set([
  'submit_story_output',
  'izumi_content',
  'submit_response',
  'output_response',
  'write_response',
  'send_reply',
  'deliver_reply',
]);
const PREFERRED_ARG_KEYS = ['response', 'content', 'text', 'output', 'reply', 'story', 'message'];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-API-Key',
};

const STATIC_FILES = new Map([
  ['/', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/app.js', { file: 'app.js', contentType: 'application/javascript; charset=utf-8' }],
  ['/style.css', { file: 'style.css', contentType: 'text/css; charset=utf-8' }],
]);

function sendJson(res, statusCode, payload) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendOpenAiError(res, statusCode, message, type = 'invalid_request_error', code = null) {
  sendJson(res, statusCode, {
    error: {
      message,
      type,
      param: null,
      code,
    },
  });
}

function writeSseFrame(res, dataObj) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${JSON.stringify(dataObj)}\n\n`);
}

function escapeJsonStringFragment(text) {
  return JSON.stringify(String(text)).slice(1, -1);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;

    req.on('data', (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        failed = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (failed) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON in request body'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => {
      if (failed) return;
      failed = true;
      reject(err);
    });
  });
}

function parseUrl(rawUrl = '/') {
  try {
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const collapsed = parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
    return {
      pathname: collapsed || '/',
      searchParams: parsed.searchParams,
    };
  } catch {
    return {
      pathname: '/',
      searchParams: new URLSearchParams(),
    };
  }
}

function isModelsRoute(pathname) {
  return !pathname.startsWith('/admin/') && (pathname === '/models' || pathname.endsWith('/models'));
}

function isChatCompletionsRoute(pathname) {
  return (
    !pathname.startsWith('/admin/') &&
    (pathname === '/chat/completions' || pathname.endsWith('/chat/completions'))
  );
}

function timingSafeEqualString(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAuthorized(req, expectedKey) {
  if (!expectedKey) return true;

  const authHeader = String(req.headers?.authorization || '').trim();
  if (/^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (timingSafeEqualString(token, expectedKey)) return true;
  }

  const xApiKey = String(req.headers?.['x-api-key'] || '').trim();
  if (xApiKey && timingSafeEqualString(xApiKey, expectedKey)) {
    return true;
  }

  return false;
}

/**
 * 识别客户端传入的单字符串输出封装型工具（如 submit_story_output({ response })、izumi_content({ content })）。
 * 若匹配则返回 `{ toolName, argKey }`，让纯文本回复实时封装为标准 OpenAI `tool_calls` 避免空回。
 * @param {any} body
 * @returns {{ toolName: string, argKey: string } | null}
 */
export function detectOutputToolWrapper(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  if (tools.length === 0) return null;

  const pickSingleStringArg = (tool) => {
    const fn = tool?.function;
    if (!fn || typeof fn.name !== 'string' || !fn.name.trim()) return null;
    const props = fn.parameters?.properties;
    if (!props || typeof props !== 'object') return null;

    const entries = Object.entries(props);
    const stringKeys = entries
      .filter(([, schema]) => schema && typeof schema === 'object' && schema.type === 'string')
      .map(([k]) => k);

    if (stringKeys.length === 0) return null;

    const required = Array.isArray(fn.parameters?.required) ? fn.parameters.required : [];
    const requiredStringKeys = required.filter((k) => stringKeys.includes(k));

    if (entries.length === 1 && stringKeys.length === 1) {
      return { toolName: fn.name, argKey: stringKeys[0] };
    }
    if (requiredStringKeys.length === 1) {
      return { toolName: fn.name, argKey: requiredStringKeys[0] };
    }
    for (const pref of PREFERRED_ARG_KEYS) {
      if (stringKeys.includes(pref) && PREFERRED_WRAPPER_NAMES.has(fn.name)) {
        return { toolName: fn.name, argKey: pref };
      }
    }
    return null;
  };

  const forcedName =
    body?.tool_choice && typeof body.tool_choice === 'object'
      ? body.tool_choice.function?.name
      : null;
  if (typeof forcedName === 'string' && forcedName) {
    const matched = tools.find((t) => t?.function?.name === forcedName);
    if (matched) {
      return pickSingleStringArg(matched);
    }
  }

  if (tools.length === 1) {
    return pickSingleStringArg(tools[0]);
  }

  for (const tool of tools) {
    if (PREFERRED_WRAPPER_NAMES.has(tool?.function?.name)) {
      const picked = pickSingleStringArg(tool);
      if (picked) return picked;
    }
  }

  return null;
}

function buildEmptyReplyNotice(result) {
  if (result.permissionDeniedCount > 0) {
    return `[AGY ACP 提示] 本轮模型尝试调用内置工具（已被安全策略拦截 ${result.permissionDeniedCount} 次）且未输出正文。如客户端开启了「函数调用（Function Calling）」，请先关闭后重试。`;
  }
  if (result.thoughtChars > 0) {
    return '[AGY ACP 提示] 本轮模型仅输出了思考过程而未输出正文，导致内容为空。可尝试重生成，或在控制台开启思考流排查。';
  }
  return '';
}

function serveStaticAsset(res, publicDir, pathname) {
  if (!publicDir) return false;
  const spec = STATIC_FILES.get(pathname);
  if (!spec) return false;

  const fullPath = path.join(publicDir, spec.file);
  try {
    if (!fs.existsSync(fullPath)) return false;
    const data = fs.readFileSync(fullPath);
    res.writeHead(200, {
      'Content-Type': spec.contentType,
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

/**
 * 创建仅绑定回环地址的独立 OpenAI 兼容 HTTP 桥服务器。
 * @param {object} options
 * @param {string} [options.host]
 * @param {number} [options.port]
 * @param {string} [options.apiKey]
 * @param {string} [options.publicDir]
 * @param {import('./sessions.js').SessionPool} options.sessionPool
 * @param {() => string[]} options.getModels
 * @param {() => { inlineErrors: boolean, heartbeatMs: number }} [options.getRuntimeOptions]
 * @param {object} [options.admin]
 * @param {(level: string, event: string, meta?: object) => void} [options.log]
 */
export function createBridgeServer({
  host = '127.0.0.1',
  port = 8770,
  apiKey = '',
  publicDir = '',
  sessionPool,
  getModels,
  getRuntimeOptions = () => ({ inlineErrors: true, heartbeatMs: 10_000 }),
  admin = null,
  log = () => {},
}) {
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`Security violation: bridge server must bind strictly to 127.0.0.1 (got "${host}")`);
  }

  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const { pathname, searchParams } = parseUrl(req.url);

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        ...CORS_HEADERS,
        'Allow': 'GET, POST, OPTIONS',
      });
      res.end();
      return;
    }

    // 独立本地 Web 控制台静态页面
    if (method === 'GET' && serveStaticAsset(res, publicDir, pathname)) {
      return;
    }

    // 健康检查无需鉴权，便于 systemd / 监控探活
    if (method === 'GET' && (pathname === '/health' || pathname === '/v1/health')) {
      sendJson(res, 200, {
        ok: true,
        host,
        port,
        authRequired: Boolean(apiKey),
        ...sessionPool.getStats(),
      });
      return;
    }

    // 可选本地 API Key 校验（同时保护 /v1/* 和 /admin/*）
    if (apiKey && !isAuthorized(req, apiKey)) {
      sendOpenAiError(
        res,
        401,
        'Invalid or missing API key. Provide "Authorization: Bearer <AGY_ACP_API_KEY>".',
        'authentication_error',
        'invalid_api_key',
      );
      return;
    }

    // OpenAI 兼容接口
    if (method === 'GET' && isModelsRoute(pathname)) {
      const models = getModels();
      const created = Math.floor(Date.now() / 1000);
      sendJson(res, 200, {
        object: 'list',
        data: models.map((id) => ({
          id,
          object: 'model',
          created,
          owned_by: 'antigravity',
        })),
      });
      return;
    }

    if (method === 'POST' && isChatCompletionsRoute(pathname)) {
      await handleChatCompletions(req, res, { sessionPool, getRuntimeOptions, log });
      return;
    }

    // 独立管理路由（供本地 Web 控制台与脚本调用）
    if (admin && pathname.startsWith('/admin/')) {
      await handleAdminRoute(req, res, { method, pathname, searchParams, admin });
      return;
    }

    sendOpenAiError(res, 404, `Unknown route: ${method} ${pathname}`, 'not_found_error');
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
  });

  return {
    server,
    async start() {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      log('INFO', 'bridge_listening', { host, port: actualPort, authRequired: Boolean(apiKey) });
      return { host, port: actualPort };
    },
    async close() {
      if (!server.listening) return;
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
      log('INFO', 'bridge_closed', { host, port });
    },
  };
}

async function handleAdminRoute(req, res, { method, pathname, searchParams, admin }) {
  try {
    if (method === 'GET' && pathname === '/admin/status' && typeof admin.getStatus === 'function') {
      sendJson(res, 200, await admin.getStatus());
      return;
    }

    if (method === 'GET' && pathname === '/admin/quota' && typeof admin.getQuota === 'function') {
      const force = searchParams.get('force') === '1' || searchParams.get('force') === 'true';
      sendJson(res, 200, await admin.getQuota({ force }));
      return;
    }

    if (method === 'POST' && pathname === '/admin/reset' && typeof admin.reset === 'function') {
      const body = await readJsonBody(req);
      sendJson(res, 200, await admin.reset(body));
      return;
    }

    if (method === 'POST' && pathname === '/admin/config' && typeof admin.updateConfig === 'function') {
      const body = await readJsonBody(req);
      sendJson(res, 200, await admin.updateConfig(body));
      return;
    }

    if (method === 'POST' && pathname === '/admin/models/refresh' && typeof admin.refreshModels === 'function') {
      sendJson(res, 200, await admin.refreshModels());
      return;
    }

    sendOpenAiError(res, 404, `Unknown admin route: ${method} ${pathname}`, 'not_found_error');
  } catch (err) {
    sendOpenAiError(res, err.statusCode || 500, err.message || 'Admin request failed', 'server_error');
  }
}

async function handleChatCompletions(req, res, { sessionPool, getRuntimeOptions, log }) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendOpenAiError(res, err.statusCode || 400, err.message);
    return;
  }

  const messages = body?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    sendOpenAiError(res, 400, '"messages" must be a non-empty array');
    return;
  }

  const model = typeof body.model === 'string' && body.model.trim()
    ? body.model.trim()
    : 'gemini-4-neon-medium';
  const stream = Boolean(body.stream);
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const toolWrapper = detectOutputToolWrapper(body);
  const toolCallId = toolWrapper ? `call_${crypto.randomBytes(10).toString('hex')}` : null;
  const runtimeOptions = getRuntimeOptions();
  const inlineErrors = runtimeOptions?.inlineErrors !== false;
  const heartbeatMs = Math.max(5000, Number(runtimeOptions?.heartbeatMs || 10_000));

  if (Array.isArray(body?.tools) && body.tools.length > 0 && !toolWrapper) {
    log('WARN', 'bridge_non_wrapper_tools_ignored', {
      model,
      toolCount: body.tools.length,
    });
    sessionPool.addWarning?.(
      'background_tools_detected',
      `检测到请求携带了 ${body.tools.length} 个工具调用定义，可能是客户端开启了「函数调用」或有后台扩展在自动发起请求，会导致额度成倍消耗。建议关闭非必要的 Function Calling。`,
    );
  }

  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  if (stream) {
    let sseStarted = false;
    let toolArgsOpened = false;
    let emittedTextChars = 0;

    const ensureSseOpen = () => {
      if (sseStarted || res.writableEnded || res.destroyed) return;
      sseStarted = true;
      res.writeHead(200, {
        ...CORS_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      if (toolWrapper) {
        toolArgsOpened = true;
        writeSseFrame(res, {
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
        });
      } else {
        writeSseFrame(res, {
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
        });
      }
    };

    const emitTextDelta = (deltaText) => {
      if (!deltaText || abortController.signal.aborted || res.writableEnded || res.destroyed) return;
      ensureSseOpen();
      emittedTextChars += deltaText.length;

      if (toolWrapper) {
        writeSseFrame(res, {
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
                    function: {
                      arguments: escapeJsonStringFragment(deltaText),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      } else {
        writeSseFrame(res, {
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
        });
      }
    };

    ensureSseOpen();
    const heartbeatTimer = setInterval(() => {
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) return;
      if (toolWrapper) {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: '' } }] },
              finish_reason: null,
            },
          ],
        });
      } else {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { content: '' },
              finish_reason: null,
            },
          ],
        });
      }
    }, heartbeatMs);

    try {
      const result = await sessionPool.runChatTurn({
        messages,
        model,
        signal: abortController.signal,
        onChunk: (deltaText) => {
          emitTextDelta(deltaText);
        },
      });

      if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
        return;
      }

      if (emittedTextChars === 0 && inlineErrors) {
        const notice = buildEmptyReplyNotice(result);
        if (notice) {
          emitTextDelta(notice);
        }
      }

      if (toolWrapper && toolArgsOpened) {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"}' } }],
              },
              finish_reason: null,
            },
          ],
        });
      }

      writeSseFrame(res, {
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
      });
      res.write('data: [DONE]\n\n');
      res.end();
    } catch (err) {
      log('ERROR', 'bridge_stream_error', { model, error: err.message });
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
        return;
      }
      if (inlineErrors) {
        emitTextDelta(`\n\n[AGY ACP 错误] ${err.message}`);
        if (toolWrapper && toolArgsOpened) {
          writeSseFrame(res, {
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
          });
        }
        writeSseFrame(res, {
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
        });
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        writeSseFrame(res, {
          error: {
            message: `AGY ACP error: ${err.message}`,
            type: 'server_error',
          },
        });
        res.write('data: [DONE]\n\n');
        res.end();
      }
    } finally {
      clearInterval(heartbeatTimer);
    }
    return;
  }

  // 非流式响应
  try {
    const result = await sessionPool.runChatTurn({
      messages,
      model,
      signal: abortController.signal,
    });

    if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
      return;
    }

    let finalText = result.text;
    if (!finalText.trim() && inlineErrors) {
      const notice = buildEmptyReplyNotice(result);
      if (notice) finalText = notice;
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

    sendJson(res, 200, {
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
    log('ERROR', 'bridge_nonstream_error', { model, error: err.message });
    if (abortController.signal.aborted || res.headersSent) return;

    if (inlineErrors) {
      const errText = `[AGY ACP 错误] ${err.message}`;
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
                  arguments: JSON.stringify({ [toolWrapper.argKey]: errText }),
                },
              },
            ],
          }
        : {
            role: 'assistant',
            content: errText,
          };

      sendJson(res, 200, {
        id: completionId,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message,
            finish_reason: toolWrapper ? 'tool_calls' : 'stop',
          },
        ],
        usage: {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
        },
      });
      return;
    }

    sendOpenAiError(res, 502, `AGY ACP error: ${err.message}`, 'server_error');
  }
}
