# AGY ACP OpenAI Bridge（独立本地版 / Magpie 插件）

从 [isomerpoi/sillytavern-agy-acp](https://github.com/isomerpoi/sillytavern-agy-acp)（已同步至上游 **`v1.1.12`**，MIT）抽离而成的**完全独立、零第三方依赖**本地服务与 **Magpie / OpenCode Provider 插件**：脱离 SillyTavern 运行，通过 Google Antigravity CLI（`agy`）官方内置 **ACP（Agent Client Protocol）** stdio JSON-RPC 协议，在本机暴露标准 **OpenAI 兼容接口**（`http://127.0.0.1:8770/v1`）与内置本地 Web 控制台（`http://127.0.0.1:8770/`）。

可用于任何支持自定义 OpenAI 接口的客户端：**TauriTavern、Cherry Studio、Chatbox、Open WebUI、SillyTavern、OpenAI Python/Node SDK** 等。

> **安全与合规提醒**
> 1. 本服务**强制仅绑定 `127.0.0.1` 回环地址**，禁止直接监听 `0.0.0.0` 或用于公网反代/多人共享。
> 2. 本项目仅调用本机已登录的官方 `agy` 可执行文件，不读取或修改 `.gemini` 凭据。
> 3. 个人订阅账号接入第三方客户端存在触发风控的可能，**请仅限本人使用且优先使用独立测试小号，风险自担**。

---

## 核心特性

- **零依赖纯 Node.js（≥ 20）**：无需 `npm install`，克隆或复制目录后直接 `node server.js` 启动。
- **标准 OpenAI 兼容端点**：
  - `GET /v1/models`（自动调用 `agy models` 拉取可用模型）
  - `POST /v1/chat/completions`（支持流式 SSE + 10 秒空包心跳防断连、非流式、单字符串输出封装 `tool_calls` 兼容）
  - `GET /health`（健康检查）
  - 内置 CORS 支持与可选本地 `AGY_ACP_API_KEY` Bearer 鉴权
- **有状态会话池与深度 KV 缓存优化（同步上游 `v1.1.12`）**：
  - 单进程 `agy acp` 架构（移除冗余二级 `--process-per-session` worker，省 ~40% 内存并修复 `-32603` 退出问题）；
  - 按**模型家族**拆分独立缓存通道，临时切模型救场不毁主模型缓存；
  - 支持多锚点楼层匹配、滑动窗口隐藏保缓存、两阶段无损动态世界书与 Markdown 表格行级增量；
  - 删楼/撤回/新开对话自动重建会话（`autoRebuildOnRewind`）+ 可选保缓存 Re-Roll（`keepCacheOnReroll`）；
  - 子进程级代理支持（`AGY_ACP_PROXY` / 面板热改并持久化到 `runtime-config.json`）与友好中文排错提示。
- **自带独立 Web 控制台（`http://127.0.0.1:8770/`）**：脱离酒馆也能直接在浏览器查看官方 5h / 每周剩余额度（0 Token 消耗）、缓存命中率、活跃会话管理、运行期热调参和在线流式连通性测试。

---

## 作为 Magpie 插件安装使用（推荐）

本项目已按 [Magpie](https://usemagpie.ai) / OpenCode 官方 Provider 插件规范打包（`opencode.mjs` + `opencode2.mjs` + `magpie/plugin.mjs`），Provider ID 为 `agy-acp-bridge`（与社区 `agy-cli` 互不冲突）：

- **模式 1（本机直连）**：插件宿主内直接运行 `SessionPool` + `agy acp`，**无需另开 `8770` 端口**，原生支持 `provider.models` 自动拉取模型与 `auth.usage` 官方 5h/周额度卡片；
- **模式 2（远程桥接）**：若 `agy` 部署在另一台 VPS，也可在登录向导中填写 VPS 的私有桥接地址（如 `https://<VPS>.<tailnet>.ts.net:8443/v1`）与可选 `AGY_ACP_API_KEY`。

### 安装命令

```bash
# 方式 A：直接从 GitHub 安装
magpie plugin add github:jzc23/agy-acp-openai-bridge

# 方式 B：从本地克隆目录安装
magpie plugin add /path/to/agy-acp-openai-bridge

# 登录/启用供应商（按提示选择本机直连或远程桥接）
magpie plugin login agy-acp-bridge
```

如需打成 `.tgz` 插件压缩包分发，可在项目根目录运行：

```bash
npm run pack:magpie
```

---

## 快速开始（独立本地 HTTP 部署）

### 1. 前置条件

- **Node.js ≥ 20**
- 本机已安装并登录官方 `agy` CLI：
  - **Windows (PowerShell)**：`irm https://antigravity.google/cli/install.ps1 | iex`
  - **Linux / macOS**：`curl -fsSL https://antigravity.google/cli/install.sh | bash`
- 在终端验证 `agy models` 与 `agy --print /usage --output-format json` 能正常输出。

### 2. 拉取代码与配置（可选）

```bash
git clone https://github.com/jzc23/agy-acp-openai-bridge.git
cd agy-acp-openai-bridge
```

如需修改端口、开启本地 API Key 或调整超时，复制配置模板并编辑：

```bash
cp .env.example .env
```

### 3. 启动服务

```bash
npm start
# 或直接运行
node server.js
```

Windows 也可直接双击 `deploy/start.bat`，Linux/macOS 可运行 `bash deploy/start.sh`。

启动成功后控制台会输出：

```text
[agy-acp-bridge] v1.1.1 running
  OpenAI Base URL : http://127.0.0.1:8770/v1
  Web Console     : http://127.0.0.1:8770/
  Health Check    : http://127.0.0.1:8770/health
```

---

## 接入任意 OpenAI 兼容客户端

- **Base URL**：`http://127.0.0.1:8770/v1`
- **API Key**：
  - 未配置 `AGY_ACP_API_KEY` 时：留空或填任意占位符（如 `agy-local`）
  - 配置了 `AGY_ACP_API_KEY` 时：填 `.env` 中设置的密钥
- **推荐设置**：开启流式输出（Streaming），关闭非必要的 Function Calling。

### `curl` 测试示例

```bash
curl http://127.0.0.1:8770/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-4-neon-medium",
    "stream": false,
    "messages": [{"role": "user", "content": "你好，测试连通性"}]
  }'
```

---

## VPS 部署并私有桥接到手机 TauriTavern

1. 将本项目放到 VPS（如 `/home/<USER>/agy-acp-openai-bridge`），参考 `deploy/agy-acp-bridge.service` 配置 `systemd` 常驻。
2. VPS 与手机安装 **Tailscale** 并登录同一个个人账号，在 Tailscale 后台开启 MagicDNS 与 HTTPS Certificates。
3. 在 VPS 上执行（仅本人 Tailnet 私有访问，**切勿使用 `tailscale funnel`**）：
   ```bash
   sudo tailscale serve --bg --https=8443 http://127.0.0.1:8770
   ```
4. 手机端：
   - **TauriTavern**：API 选「聊天补全」→「自定义（兼容 OpenAI）」，端点填 `https://<VPS名>.<tailnet域名>.ts.net:8443/v1`；
   - **手机浏览器**：直接打开 `https://<VPS名>.<tailnet域名>.ts.net:8443/` 即可查看官方 5h/周额度条、缓存命中率并一键重置会话。

---

## 环境变量说明

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `AGY_ACP_PORT` | `8770` | 本地回环监听端口（强制仅绑定 `127.0.0.1`） |
| `AGY_ACP_API_KEY` | 空 | 可选本地鉴权密钥，设置后 `/v1/*` 与 `/admin/*` 需携带 `Authorization: Bearer <KEY>` |
| `AGY_ACP_BIN` | 自动探测 | 自定义 `agy` 可执行文件路径 |
| `AGY_ACP_PROXY` | 空 | 可选 `agy` 子进程专属代理（如 `127.0.0.1:7890` / `socks5://...`），也可在面板热修改 |
| `AGY_ACP_IDLE_MINUTES` | `30` | 会话空闲自动回收分钟数 |
| `AGY_ACP_TURN_TIMEOUT_SECONDS` | `300` | 单轮生成超时秒数（30~900） |
| `AGY_ACP_HEARTBEAT_SECONDS` | `10` | 流式 SSE 空包心跳间隔秒数（最小 5） |
| `AGY_ACP_INCLUDE_THOUGHTS` | `0` | 设为 `1` 将思考流拼入正文 |
| `AGY_ACP_INLINE_ERRORS` | `1` | 设为 `0` 关闭内联中文报错（改为返回 HTTP 502） |
| `AGY_ACP_REWIND_REBUILD` | `1` | 删楼/撤回改词/新开对话时间线回退时自动重建会话 |
| `AGY_ACP_KEEP_REROLL_CACHE` | `0` | 设为 `1` 开启纯重 Roll 保缓存省额度模式 |
| `AGY_ACP_AUTO_REBUILD` | `0` | 设为 `1` 在检测到任意前文微变时强制销毁重建会话 |
| `AGY_ACP_WORLDBOOK_DELTA` | `1` | 设为 `0` 关闭动态世界书与 Markdown 表格行级增量注入 |
| `AGY_ACP_SANDBOX` | 自动判定 | 设为 `0` 关闭 `agy acp --sandbox`（Android/Termux 默认自动关闭） |

---

## 运行单元测试

```bash
npm test
```
