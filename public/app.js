(() => {
  const STORAGE_KEY = 'agy_acp_api_key';
  let lastStatus = null;
  let lastQuota = null;
  let toastTimer = null;

  const $ = (id) => document.getElementById(id);

  function getApiKey() {
    return sessionStorage.getItem(STORAGE_KEY) || '';
  }

  function setApiKey(val) {
    if (val) sessionStorage.setItem(STORAGE_KEY, val);
    else sessionStorage.removeItem(STORAGE_KEY);
  }

  function buildHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    const key = getApiKey();
    if (key) headers.Authorization = `Bearer ${key}`;
    return headers;
  }

  function showToast(msg) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatNumber(n) {
    const num = Number(n || 0);
    if (!Number.isFinite(num)) return '0';
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 10_000) return `${(num / 1000).toFixed(1)}k`;
    return num.toLocaleString();
  }

  function formatPct(pct) {
    if (pct === null || pct === undefined || !Number.isFinite(pct)) return '--';
    return pct === 100 ? '100%' : `${pct.toFixed(1)}%`;
  }

  function pctClass(pct) {
    if (pct === null || pct === undefined) return 'mid';
    if (pct >= 50) return 'high';
    if (pct >= 20) return 'mid';
    return 'low';
  }

  function formatResetCountdown(isoStr) {
    if (!isoStr) return '满额待触发';
    const targetMs = Date.parse(isoStr);
    if (!Number.isFinite(targetMs)) return '未知';
    const diffSec = Math.floor((targetMs - Date.now()) / 1000);
    if (diffSec <= 0) return '即将刷新';
    const days = Math.floor(diffSec / 86400);
    const hours = Math.floor((diffSec % 86400) / 3600);
    const mins = Math.floor((diffSec % 3600) / 60);
    if (days > 0) return `${days}天${hours}小时后重置`;
    if (hours > 0) return `${hours}小时${mins}分后重置`;
    return `${Math.max(1, mins)}分钟后重置`;
  }

  async function apiFetch(url, options = {}) {
    const res = await fetch(url, {
      ...options,
      headers: { ...buildHeaders(), ...(options.headers || {}) },
    });
    if (res.status === 401) {
      $('auth-box')?.classList.remove('hidden');
      throw new Error('需要有效 API Key');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || data?.error || `HTTP ${res.status}`);
    }
    $('auth-box')?.classList.add('hidden');
    return data;
  }

  function renderStatus() {
    const endpoint = `${window.location.origin}/v1`;
    $('endpoint-url').textContent = endpoint;

    const badges = $('header-badges');
    if (!lastStatus) {
      badges.innerHTML = '<span class="badge off">未连接</span>';
      return;
    }

    const tierName = lastStatus.tier?.name || lastQuota?.tier?.name || '';
    const upstreamTag = lastStatus.upstreamVersion ? ` (上游 v${escapeHtml(lastStatus.upstreamVersion)})` : '';
    badges.innerHTML =
      `<span class="badge ok">在线 v${escapeHtml(lastStatus.version)}${upstreamTag}</span>` +
      (lastStatus.authRequired ? '<span class="badge">API Key 已启用</span>' : '') +
      (tierName ? `<span class="badge tier">${escapeHtml(tierName)}</span>` : '');

    // 告警
    const warnings = lastStatus.pool?.warnings || [];
    const warnBox = $('warn-box');
    if (warnings.length === 0) {
      warnBox.classList.add('hidden');
      warnBox.innerHTML = '';
    } else {
      warnBox.classList.remove('hidden');
      warnBox.innerHTML = `
        <div class="card-head" style="margin-bottom:8px;">
          <h2>省额度 / 缓存诊断提示</h2>
          <button id="btn-clear-warn" class="btn" type="button">知道了</button>
        </div>
        ${warnings.map((w) => `<div style="font-size:13px;margin-top:4px;">· ${escapeHtml(w.message)}</div>`).join('')}
      `;
      $('btn-clear-warn')?.addEventListener('click', async () => {
        await apiFetch('/admin/reset', {
          method: 'POST',
          body: JSON.stringify({ clearWarnings: true }),
        }).catch(() => {});
        await refreshStatus();
      });
    }

    // 统计卡片
    const pool = lastStatus.pool || {};
    const totals = pool.totals || {};
    const lastTurn = pool.lastTurnMetrics;
    const denom = (totals.inputTokens || 0) + (totals.cachedReadTokens || 0);
    const cacheRate = denom > 0 ? `${Math.round((totals.cachedReadTokens / denom) * 100)}%` : '0%';
    const lastHitTxt = lastTurn ? `${lastTurn.cacheHitPercent}% (${lastTurn.reused ? '复用' : '首轮'})` : '--';

    $('stats-grid').innerHTML = `
      <div class="stat-card">
        <div class="stat-label">活跃会话 / 复用轮数</div>
        <div class="stat-val">${pool.activeSessions || 0} 个 · ${totals.reusedTurns || 0}/${totals.turns || 0} 轮</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">上一轮缓存命中率</div>
        <div class="stat-val">${escapeHtml(lastHitTxt)}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">累计缓存读取</div>
        <div class="stat-val">${formatNumber(totals.cachedReadTokens)} (${cacheRate})</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">累计输出 / 思考 Token</div>
        <div class="stat-val">${formatNumber(totals.outputTokens)} / ${formatNumber(totals.thoughtTokens)}</div>
      </div>
    `;

    // 活跃会话列表
    const sessions = pool.sessions || [];
    const listEl = $('sessions-list');
    if (sessions.length === 0) {
      listEl.innerHTML = '<div class="muted">当前无活跃 ACP 会话（发送聊天请求后自动创建并复用缓存）。</div>';
    } else {
      listEl.innerHTML = sessions
        .map((s) => {
          const ctxUsed = s.contextWindow?.used ?? 0;
          const ctxSize = s.contextWindow?.size ?? 0;
          const ctxTxt = ctxSize > 0 ? `${formatNumber(ctxUsed)} / ${formatNumber(ctxSize)}` : '--';
          const familyTxt = s.modelFamily ? ` · 通道: ${escapeHtml(s.modelFamily)}` : '';
          return `
            <div class="session-item">
              <div>
                <div><strong>${escapeHtml(s.model || 'default')}</strong> · ${s.turnCount} 轮 ${s.busy ? '(生成中)' : ''}</div>
                <div class="muted">key: ${escapeHtml(s.chatKey)}${familyTxt} · 上下文: ${ctxTxt}</div>
              </div>
              <button class="btn danger btn-close-one" data-key="${escapeHtml(s.chatKey)}" type="button">关闭</button>
            </div>
          `;
        })
        .join('');

      listEl.querySelectorAll('.btn-close-one').forEach((btn) => {
        btn.addEventListener('click', () => resetSessions(btn.getAttribute('data-key') || ''));
      });
    }

    // 运行期配置同步
    const cfg = lastStatus.config || {};
    $('cfg-wb-delta').checked = cfg.injectWorldbookDelta !== false;
    $('cfg-rewind-rebuild').checked = cfg.autoRebuildOnRewind !== false;
    $('cfg-keep-reroll-cache').checked = Boolean(cfg.keepCacheOnReroll);
    $('cfg-auto-rebuild').checked = Boolean(cfg.autoRebuildOnEdit);
    $('cfg-inline-errors').checked = cfg.inlineErrors !== false;
    $('cfg-include-thoughts').checked = Boolean(cfg.includeThoughts);
    if (document.activeElement !== $('cfg-proxy-url')) {
      $('cfg-proxy-url').value = String(cfg.proxyUrl || '');
    }
    if (document.activeElement !== $('cfg-timeout')) {
      $('cfg-timeout').value = String(cfg.turnTimeoutSeconds ?? 300);
    }

    // 模型下拉框
    const models = Array.isArray(lastStatus.models) ? lastStatus.models : [];
    const select = $('test-model');
    const prev = select.value;
    if (models.length > 0) {
      select.innerHTML = models
        .map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`)
        .join('');
      if (prev && models.includes(prev)) {
        select.value = prev;
      }
    }
  }

  function renderQuota() {
    const quota = lastQuota || lastStatus?.quota || null;
    const timeEl = $('quota-time');
    const box = $('quota-content');

    if (quota?.fetchedAt) {
      timeEl.textContent = `更新于 ${new Date(quota.fetchedAt).toLocaleTimeString()}`;
    } else {
      timeEl.textContent = '尚未拉取';
    }

    if (!quota) {
      box.innerHTML = '<div class="muted">点击右上角「刷新额度」通过官方 agy /usage 查询剩余百分比（0 Token 消耗）。</div>';
      return;
    }

    if (!quota.ok) {
      box.innerHTML = `<div class="pct-low">额度拉取失败：${escapeHtml(quota.error || '未知错误')}</div>`;
      return;
    }

    if (!Array.isArray(quota.groups) || quota.groups.length === 0) {
      box.innerHTML = '<div class="muted">当前账号未返回分组额度数据。</div>';
      return;
    }

    box.innerHTML = quota.groups
      .map((g) => {
        const buckets = (g.buckets || [])
          .map((b) => {
            const label = b.window === '5h' ? '5 小时额度' : b.window === 'weekly' ? '每周额度' : b.name;
            const pct = b.remainingPercent;
            const cls = pctClass(pct);
            const width = pct === null ? 0 : Math.max(0, Math.min(100, pct));
            return `
              <div class="bucket">
                <div class="bucket-row">
                  <span>${escapeHtml(label)}</span>
                  <span>
                    <strong class="pct-${cls}">${formatPct(pct)}</strong>
                    <span class="muted"> · ${escapeHtml(formatResetCountdown(b.resetTime))}</span>
                  </span>
                </div>
                <div class="bar-track">
                  <div class="bar-fill ${cls}" style="width:${width}%"></div>
                </div>
              </div>
            `;
          })
          .join('');
        return `
          <div class="quota-group">
            <div class="quota-group-title">${escapeHtml(g.name)}</div>
            ${buckets}
          </div>
        `;
      })
      .join('');
  }

  async function refreshStatus() {
    try {
      lastStatus = await apiFetch('/admin/status');
      if (lastStatus?.quota && !lastQuota) {
        lastQuota = lastStatus.quota;
      }
      renderStatus();
      renderQuota();
    } catch (err) {
      lastStatus = null;
      renderStatus();
      showToast(err.message);
    }
  }

  async function refreshQuota(force = false) {
    const btn = $('btn-refresh-quota');
    btn.disabled = true;
    try {
      const data = await apiFetch(`/admin/quota${force ? '?force=1' : ''}`);
      lastQuota = data;
      renderQuota();
      renderStatus();
      if (force) {
        showToast(data.cooldown ? '15 秒内已刷新，展示最新缓存' : data.ok ? '已更新官方额度' : `额度拉取失败：${data.error}`);
      }
    } catch (err) {
      showToast(`额度查询失败：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  }

  async function resetSessions(chatKey = '') {
    try {
      const res = await apiFetch('/admin/reset', {
        method: 'POST',
        body: JSON.stringify(chatKey ? { chatKey } : {}),
      });
      showToast(chatKey ? `已关闭会话 ${chatKey}` : `已重置全部会话（共 ${res.closedCount || 0} 个）`);
      await refreshStatus();
    } catch (err) {
      showToast(`重置失败：${err.message}`);
    }
  }

  async function updateConfig(patch) {
    try {
      await apiFetch('/admin/config', {
        method: 'POST',
        body: JSON.stringify(patch),
      });
      showToast('运行期配置已生效');
      await refreshStatus();
    } catch (err) {
      showToast(`配置更新失败：${err.message}`);
    }
  }

  async function runQuickTest() {
    const btn = $('btn-send-test');
    const out = $('test-output');
    const model = $('test-model').value || 'gemini-4-neon-medium';
    const prompt = $('test-prompt').value.trim() || '你好，请回复连接正常。';

    btn.disabled = true;
    out.textContent = `[请求中] 模型: ${model}...\n`;

    try {
      const res = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({
          model,
          stream: true,
          messages: [{ role: 'user', content: prompt }],
        }),
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData?.error?.message || `HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let text = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const raw of lines) {
          const line = raw.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') continue;
          try {
            const parsed = JSON.parse(payload);
            const delta = parsed?.choices?.[0]?.delta?.content;
            if (delta) {
              text += delta;
              out.textContent = text;
            }
          } catch {
            // ignore non-json frames
          }
        }
      }

      if (!text) {
        out.textContent = '(流已结束，未收到正文输出)';
      }
      await refreshStatus();
    } catch (err) {
      out.textContent = `[测试失败] ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  }

  $('btn-copy-url')?.addEventListener('click', async () => {
    const text = $('endpoint-url').textContent;
    try {
      await navigator.clipboard.writeText(text);
      showToast(`已复制 ${text}`);
    } catch {
      showToast('复制失败，请手动选中复制');
    }
  });

  $('btn-refresh-all')?.addEventListener('click', async () => {
    await refreshStatus();
    await refreshQuota(false);
  });

  $('btn-refresh-quota')?.addEventListener('click', () => refreshQuota(true));
  $('btn-reset-all')?.addEventListener('click', () => resetSessions(''));
  $('btn-refresh-models')?.addEventListener('click', async () => {
    try {
      const res = await apiFetch('/admin/models/refresh', { method: 'POST' });
      showToast(`已刷新 ${res.count || 0} 个模型`);
      await refreshStatus();
    } catch (err) {
      showToast(`刷新模型失败：${err.message}`);
    }
  });

  $('btn-save-key')?.addEventListener('click', async () => {
    setApiKey($('input-api-key').value.trim());
    await refreshStatus();
    await refreshQuota(false);
  });

  $('cfg-wb-delta')?.addEventListener('change', (e) => updateConfig({ injectWorldbookDelta: e.target.checked }));
  $('cfg-rewind-rebuild')?.addEventListener('change', (e) => updateConfig({ autoRebuildOnRewind: e.target.checked }));
  $('cfg-keep-reroll-cache')?.addEventListener('change', (e) => updateConfig({ keepCacheOnReroll: e.target.checked }));
  $('cfg-auto-rebuild')?.addEventListener('change', (e) => updateConfig({ autoRebuildOnEdit: e.target.checked }));
  $('cfg-inline-errors')?.addEventListener('change', (e) => updateConfig({ inlineErrors: e.target.checked }));
  $('cfg-include-thoughts')?.addEventListener('change', (e) => updateConfig({ includeThoughts: e.target.checked }));
  $('btn-save-proxy')?.addEventListener('click', () => {
    const val = String($('cfg-proxy-url')?.value || '').trim();
    updateConfig({ proxyUrl: val });
  });
  $('btn-save-timeout')?.addEventListener('click', () => {
    const val = Number($('cfg-timeout').value || 300);
    updateConfig({ turnTimeoutSeconds: val });
  });

  $('btn-send-test')?.addEventListener('click', runQuickTest);

  refreshStatus().then(() => {
    if (lastStatus && !lastQuota) {
      refreshQuota(false);
    }
  });
})();
