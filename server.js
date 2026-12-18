#!/usr/bin/env node
// 独立本地 OpenAI 兼容服务入口（完全脱离 SillyTavern，已整合上游 v1.1.12 全部核心升级）
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  createLogger,
  FALLBACK_MODELS,
  fetchAgyModels,
  fetchAgyQuota,
  normalizeProxyUrl,
} from './src/acp.js';
import { createBridgeServer } from './src/bridge.js';
import { loadConfig, savePersistedRuntimeConfig } from './src/config.js';
import { SessionPool } from './src/sessions.js';

const APP_VERSION = '1.3.0';
const UPSTREAM_VERSION = '1.1.12';
const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const QUOTA_AUTO_TTL_MS = 5 * 60 * 1000;
const QUOTA_MIN_COOLDOWN_MS = 15 * 1000;

export async function startStandaloneServer(overrides = {}) {
  const config = {
    ...loadConfig(ROOT_DIR),
    ...overrides,
  };
  const runtimeConfig = {
    ...config.runtime,
    ...(overrides.runtime || {}),
  };

  const log = createLogger(config.logFile);
  let cachedModels = [...FALLBACK_MODELS];
  let quotaCache = null;
  let quotaFetchedAtMs = 0;
  let quotaInFlight = null;
  const startedAt = new Date().toISOString();

  async function refreshModels() {
    const models = await fetchAgyModels(config.agyPath, log, runtimeConfig.proxyUrl);
    cachedModels = models;
    return { ok: true, count: cachedModels.length, models: cachedModels };
  }

  async function getQuotaSnapshot({ force = false } = {}) {
    const now = Date.now();
    const ageMs = now - quotaFetchedAtMs;

    if (quotaCache && quotaCache.ok) {
      if (!force && ageMs < QUOTA_AUTO_TTL_MS) {
        return { ...quotaCache, cached: true, ageSeconds: Math.round(ageMs / 1000) };
      }
      if (force && ageMs < QUOTA_MIN_COOLDOWN_MS) {
        return {
          ...quotaCache,
          cached: true,
          cooldown: true,
          ageSeconds: Math.round(ageMs / 1000),
        };
      }
    }

    if (!quotaInFlight) {
      quotaInFlight = fetchAgyQuota(config.agyPath, log, runtimeConfig.proxyUrl)
        .then((res) => {
          if (res.ok || !quotaCache) {
            quotaCache = res;
            if (res.ok) {
              quotaFetchedAtMs = Date.now();
            }
          }
          return res;
        })
        .finally(() => {
          quotaInFlight = null;
        });
    }

    const fresh = await quotaInFlight;
    return { ...fresh, cached: false, ageSeconds: 0 };
  }

  const sessionPool = new SessionPool({
    agyPath: config.agyPath,
    workspacesRoot: config.workspacesRoot,
    idleTimeoutMs: Math.max(1, config.idleMinutes) * 60 * 1000,
    turnTimeoutMs: runtimeConfig.turnTimeoutSeconds * 1000,
    includeThoughts: runtimeConfig.includeThoughts,
    autoRebuildOnRewind: runtimeConfig.autoRebuildOnRewind,
    keepCacheOnReroll: runtimeConfig.keepCacheOnReroll,
    autoRebuildOnEdit: runtimeConfig.autoRebuildOnEdit,
    injectWorldbookDelta: runtimeConfig.injectWorldbookDelta,
    proxyUrl: runtimeConfig.proxyUrl,
    useSandbox: config.useSandbox,
    log,
  });

  let actualPort = config.port;

  const admin = {
    async getStatus() {
      return {
        app: 'agy-acp-openai-bridge',
        version: APP_VERSION,
        upstreamVersion: UPSTREAM_VERSION,
        ok: true,
        running: true,
        startedAt,
        authRequired: Boolean(config.apiKey),
        agyPath: config.agyPath,
        bridgeUrl: `http://${config.host}:${actualPort}/v1`,
        modelsCount: cachedModels.length,
        models: cachedModels,
        config: { ...runtimeConfig },
        tier: sessionPool.latestTier || null,
        pool: sessionPool.getStats(),
        quota: quotaCache
          ? {
              ...quotaCache,
              ageSeconds: quotaFetchedAtMs ? Math.round((Date.now() - quotaFetchedAtMs) / 1000) : null,
            }
          : null,
      };
    },

    async getQuota({ force = false } = {}) {
      const snapshot = await getQuotaSnapshot({ force });
      return {
        ...snapshot,
        tier: sessionPool.latestTier || null,
      };
    },

    async reset(body = {}) {
      if (body?.clearWarnings) {
        sessionPool.clearWarnings();
        return { ok: true, clearedWarnings: true };
      }
      const chatKey = typeof body?.chatKey === 'string' ? body.chatKey.trim() : '';
      const result = await sessionPool.resetSessions(chatKey);
      return { ok: true, ...result };
    },

    async updateConfig(body = {}) {
      const prevProxy = runtimeConfig.proxyUrl;

      if (typeof body.turnTimeoutSeconds === 'number' && Number.isFinite(body.turnTimeoutSeconds)) {
        runtimeConfig.turnTimeoutSeconds = Math.max(30, Math.min(900, Math.round(body.turnTimeoutSeconds)));
      }
      if (typeof body.includeThoughts === 'boolean') {
        runtimeConfig.includeThoughts = body.includeThoughts;
      }
      if (typeof body.inlineErrors === 'boolean') {
        runtimeConfig.inlineErrors = body.inlineErrors;
      }
      if (typeof body.autoRebuildOnRewind === 'boolean') {
        runtimeConfig.autoRebuildOnRewind = body.autoRebuildOnRewind;
      }
      if (typeof body.keepCacheOnReroll === 'boolean') {
        runtimeConfig.keepCacheOnReroll = body.keepCacheOnReroll;
      }
      if (typeof body.autoRebuildOnEdit === 'boolean') {
        runtimeConfig.autoRebuildOnEdit = body.autoRebuildOnEdit;
      }
      if (typeof body.injectWorldbookDelta === 'boolean') {
        runtimeConfig.injectWorldbookDelta = body.injectWorldbookDelta;
      }
      if (typeof body.proxyUrl === 'string') {
        runtimeConfig.proxyUrl = normalizeProxyUrl(body.proxyUrl);
      }

      sessionPool.updateConfig({
        turnTimeoutSeconds: runtimeConfig.turnTimeoutSeconds,
        includeThoughts: runtimeConfig.includeThoughts,
        autoRebuildOnRewind: runtimeConfig.autoRebuildOnRewind,
        keepCacheOnReroll: runtimeConfig.keepCacheOnReroll,
        autoRebuildOnEdit: runtimeConfig.autoRebuildOnEdit,
        injectWorldbookDelta: runtimeConfig.injectWorldbookDelta,
        proxyUrl: runtimeConfig.proxyUrl,
      });

      if (!overrides.skipPersistConfig) {
        savePersistedRuntimeConfig(config.configFile, runtimeConfig, log);
      }

      if (runtimeConfig.proxyUrl !== prevProxy && !overrides.skipInitialCliProbes) {
        quotaFetchedAtMs = 0;
        refreshModels().catch(() => {});
        getQuotaSnapshot({ force: true }).catch(() => {});
      }

      return { ok: true, config: { ...runtimeConfig } };
    },

    refreshModels,
  };

  const bridge = createBridgeServer({
    host: config.host,
    port: config.port,
    apiKey: config.apiKey,
    publicDir: config.publicDir,
    sessionPool,
    getModels: () => cachedModels,
    getRuntimeOptions: () => ({
      inlineErrors: runtimeConfig.inlineErrors,
      heartbeatMs: Math.max(5, runtimeConfig.heartbeatSeconds) * 1000,
    }),
    admin,
    log,
  });

  const listening = await bridge.start();
  actualPort = listening.port;

  // 异步拉取模型列表与初始额度，不阻塞启动
  if (!overrides.skipInitialCliProbes) {
    refreshModels().catch(() => {});
    getQuotaSnapshot({ force: false }).catch(() => {});
  }

  let shuttingDown = false;
  async function close() {
    if (shuttingDown) return;
    shuttingDown = true;
    log('INFO', 'server_stopping', {});
    try {
      await bridge.close();
    } finally {
      await sessionPool.closeAll();
    }
  }

  return {
    host: config.host,
    port: actualPort,
    bridge,
    sessionPool,
    close,
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  try {
    const instance = await startStandaloneServer();
    console.log(`[agy-acp-bridge] v${APP_VERSION} (upstream v${UPSTREAM_VERSION}) running`);
    console.log(`  OpenAI Base URL : http://${instance.host}:${instance.port}/v1`);
    console.log(`  Web Console     : http://${instance.host}:${instance.port}/`);
    console.log(`  Health Check    : http://${instance.host}:${instance.port}/health`);

    const onSignal = async (sig) => {
      console.log(`\n[agy-acp-bridge] Received ${sig}, shutting down...`);
      await instance.close();
      process.exit(0);
    };
    process.on('SIGINT', () => onSignal('SIGINT'));
    process.on('SIGTERM', () => onSignal('SIGTERM'));
  } catch (err) {
    console.error(`[agy-acp-bridge] Failed to start: ${err.message}`);
    process.exit(1);
  }
}
