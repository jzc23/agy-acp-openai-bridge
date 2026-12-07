// 零依赖配置加载器：自动读取项目根目录 .env 并结合环境变量生成运行配置
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { DEFAULT_AGY_PATH } from './acp.js';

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
  const turnTimeoutSeconds = parseNumber(process.env.AGY_ACP_TURN_TIMEOUT_SECONDS, 300, 30, 900);
  const heartbeatSeconds = parseNumber(process.env.AGY_ACP_HEARTBEAT_SECONDS, 10, 5, 120);

  return {
    rootDir,
    host,
    port,
    agyPath,
    apiKey,
    idleMinutes,
    useSandbox: process.env.AGY_ACP_SANDBOX !== '0',
    logFile: path.join(rootDir, 'agy-acp.log'),
    workspacesRoot: path.join(rootDir, 'workspaces'),
    publicDir: path.join(rootDir, 'public'),
    runtime: {
      turnTimeoutSeconds,
      includeThoughts: process.env.AGY_ACP_INCLUDE_THOUGHTS === '1',
      inlineErrors: process.env.AGY_ACP_INLINE_ERRORS !== '0',
      autoRebuildOnEdit: process.env.AGY_ACP_AUTO_REBUILD === '1',
      injectWorldbookDelta: process.env.AGY_ACP_WORLDBOOK_DELTA !== '0',
      heartbeatSeconds,
    },
  };
}
