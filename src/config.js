// 零依赖配置加载器：自动读取项目根目录 .env 与持久化的 runtime-config.json
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { DEFAULT_AGY_PATH, isAndroidPlatform, normalizeProxyUrl } from './acp.js';

/**
 * 解析简单的 .env 文件，仅填充当前 process.env 中未设置的变量。
 * @param {string} envFilePath
 */
export function loadDotEnv(envFilePath) {
  if (!envFilePath || !fs.existsSync(envFilePath)) {
    return;
  }

  let content = '';
  try {
    content = fs.readFileSync(envFilePath, 'utf8');
  } catch {
    return;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (Object.hasOwn(process.env, key) && process.env[key] !== '') continue;

    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    process.env[key] = value;
  }
}

export function loadPersistedRuntimeConfig(configFilePath) {
  try {
    if (!configFilePath || !fs.existsSync(configFilePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(configFilePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function savePersistedRuntimeConfig(configFilePath, runtimeCfg, log = () => {}) {
  if (!configFilePath) return;
  try {
    const payload = {
      turnTimeoutSeconds: runtimeCfg.turnTimeoutSeconds,
      includeThoughts: runtimeCfg.includeThoughts,
      inlineErrors: runtimeCfg.inlineErrors,
      autoRebuildOnRewind: runtimeCfg.autoRebuildOnRewind,
      keepCacheOnReroll: runtimeCfg.keepCacheOnReroll,
      autoRebuildOnEdit: runtimeCfg.autoRebuildOnEdit,
      injectWorldbookDelta: runtimeCfg.injectWorldbookDelta,
      proxyUrl: runtimeCfg.proxyUrl,
    };
    fs.writeFileSync(configFilePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  } catch (err) {
    log('WARN', 'persist_config_failed', { error: err.message });
  }
}

function parseNumber(raw, fallback, min = -Infinity, max = Infinity) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/**
 * 读取完整独立服务配置（强制绑定 127.0.0.1）。
 * @param {string} rootDir
 */
export function loadConfig(rootDir) {
  loadDotEnv(path.join(rootDir, '.env'));

  const host = '127.0.0.1';
  const port = parseNumber(process.env.AGY_ACP_PORT, 8770, 1, 65535);
  const agyPath = (process.env.AGY_ACP_BIN || '').trim() || DEFAULT_AGY_PATH;
  const apiKey = (process.env.AGY_ACP_API_KEY || '').trim();
  const idleMinutes = parseNumber(process.env.AGY_ACP_IDLE_MINUTES, 30, 1, 1440);
  const defaultTurnTimeout = parseNumber(process.env.AGY_ACP_TURN_TIMEOUT_SECONDS, 300, 30, 900);
  const heartbeatSeconds = parseNumber(process.env.AGY_ACP_HEARTBEAT_SECONDS, 10, 5, 120);
  const defaultProxy = normalizeProxyUrl(process.env.AGY_ACP_PROXY || '');
  const configFile = path.join(rootDir, 'runtime-config.json');
  const saved = loadPersistedRuntimeConfig(configFile);

  const explicitSandbox = process.env.AGY_ACP_SANDBOX;
  const useSandbox =
    explicitSandbox === '1'
      ? true
      : explicitSandbox === '0'
        ? false
        : !isAndroidPlatform();

  return {
    rootDir,
    host,
    port,
    agyPath,
    apiKey,
    idleMinutes,
    useSandbox,
    logFile: path.join(rootDir, 'agy-acp.log'),
    configFile,
    workspacesRoot: path.join(rootDir, 'workspaces'),
    publicDir: path.join(rootDir, 'public'),
    runtime: {
      turnTimeoutSeconds:
        typeof saved.turnTimeoutSeconds === 'number' && Number.isFinite(saved.turnTimeoutSeconds)
          ? Math.max(30, Math.min(900, Math.round(saved.turnTimeoutSeconds)))
          : defaultTurnTimeout,
      includeThoughts:
        typeof saved.includeThoughts === 'boolean'
          ? saved.includeThoughts
          : process.env.AGY_ACP_INCLUDE_THOUGHTS === '1',
      inlineErrors:
        typeof saved.inlineErrors === 'boolean'
          ? saved.inlineErrors
          : process.env.AGY_ACP_INLINE_ERRORS !== '0',
      autoRebuildOnRewind:
        typeof saved.autoRebuildOnRewind === 'boolean'
          ? saved.autoRebuildOnRewind
          : process.env.AGY_ACP_REWIND_REBUILD !== '0',
      keepCacheOnReroll:
        typeof saved.keepCacheOnReroll === 'boolean'
          ? saved.keepCacheOnReroll
          : process.env.AGY_ACP_KEEP_REROLL_CACHE === '1',
      autoRebuildOnEdit:
        typeof saved.autoRebuildOnEdit === 'boolean'
          ? saved.autoRebuildOnEdit
          : process.env.AGY_ACP_AUTO_REBUILD === '1',
      injectWorldbookDelta:
        typeof saved.injectWorldbookDelta === 'boolean'
          ? saved.injectWorldbookDelta
          : process.env.AGY_ACP_WORLDBOOK_DELTA !== '0',
      proxyUrl: defaultProxy || normalizeProxyUrl(saved.proxyUrl || ''),
      heartbeatSeconds,
    },
  };
}
