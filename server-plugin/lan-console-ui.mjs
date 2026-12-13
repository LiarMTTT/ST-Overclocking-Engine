/**
 * Single-Page Dark-Mode PC Remote Diagnostic Console HTML UI
 * Served on GET /?token=... by the dedicated 0.0.0.0:<port> LAN Diagnostic Server.
 * Pure vanilla HTML/CSS/JS — zero external CDN or npm dependencies (works on isolated local Wi-Fi LANs).
 */

export function renderLanConsoleHtml({ token, port, lanIps = [] }) {
  const safeTokenJson = JSON.stringify(String(token || ''));
  const safeHostInfoJson = JSON.stringify({ port, lanIps });

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>ST-StageHost · 局域网远程诊断控制台</title>
<style>
  :root {
    --bg: #0b0e14;
    --panel: #131822;
    --panel-alt: #181f2c;
    --border: #253044;
    --text: #e6edf3;
    --muted: #8b9bb4;
    --accent: #38bdf8;
    --accent-dim: rgba(56, 189, 248, 0.14);
    --ok: #22c55e;
    --warn: #f59e0b;
    --err: #ef4444;
    --purple: #a855f7;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    font-size: 13px;
    line-height: 1.5;
  }
  .topbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 18px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    position: sticky;
    top: 0;
    z-index: 20;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-weight: 700;
    font-size: 15px;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    background: var(--panel-alt);
    border: 1px solid var(--border);
    color: var(--muted);
  }
  .badge.live { color: var(--ok); border-color: rgba(34, 197, 94, 0.4); background: rgba(34, 197, 94, 0.1); }
  .badge.offline { color: var(--err); border-color: rgba(239, 68, 68, 0.4); background: rgba(239, 68, 68, 0.1); }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: currentColor;
    box-shadow: 0 0 8px currentColor;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  button {
    cursor: pointer;
    border: 1px solid var(--border);
    background: var(--panel-alt);
    color: var(--text);
    padding: 6px 12px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 600;
    font-family: inherit;
    transition: border-color 0.15s, background 0.15s;
  }
  button:hover { border-color: var(--accent); background: #1e2738; }
  button.primary {
    background: var(--accent-dim);
    border-color: rgba(56, 189, 248, 0.5);
    color: #7dd3fc;
  }
  button.primary:hover { background: rgba(56, 189, 248, 0.24); }
  .container {
    max-width: 1440px;
    margin: 0 auto;
    padding: 16px 18px 28px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .env-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 16px;
    padding: 8px 14px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    color: var(--muted);
    font-size: 12px;
  }
  .env-bar strong { color: var(--text); font-weight: 600; }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
    gap: 12px;
  }
  .kpi-card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 14px;
  }
  .kpi-label {
    color: var(--muted);
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .kpi-val {
    font-family: var(--mono);
    font-size: 24px;
    font-weight: 700;
    margin: 4px 0 2px;
    color: var(--text);
  }
  .kpi-sub {
    color: var(--muted);
    font-size: 11px;
    font-family: var(--mono);
  }
  .section-card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
  }
  .section-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border);
    background: rgba(255, 255, 255, 0.015);
  }
  .section-title {
    font-weight: 700;
    font-size: 13px;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .hints-list {
    padding: 10px 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .hint-item {
    padding: 9px 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--panel-alt);
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .hint-item.critical { border-left: 4px solid var(--err); }
  .hint-item.warning { border-left: 4px solid var(--warn); }
  .hint-item.info { border-left: 4px solid var(--accent); }
  .hint-head {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 700;
  }
  .sev {
    font-family: var(--mono);
    font-size: 10px;
    padding: 1px 6px;
    border-radius: 4px;
    text-transform: uppercase;
  }
  .sev.critical { background: rgba(239, 68, 68, 0.2); color: #fca5a5; }
  .sev.warning { background: rgba(245, 158, 11, 0.2); color: #fcd34d; }
  .sev.info { background: rgba(56, 189, 248, 0.2); color: #7dd3fc; }
  .hint-rec { color: #93c5fd; font-size: 12px; }
  .filter-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }
  .chip {
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 11px;
    font-family: var(--mono);
  }
  .chip.active {
    background: var(--accent);
    color: #06121d;
    border-color: var(--accent);
    font-weight: 700;
  }
  input.search {
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--text);
    padding: 5px 10px;
    border-radius: 6px;
    font-size: 12px;
    min-width: 210px;
  }
  .log-viewport {
    height: 460px;
    overflow-y: auto;
    font-family: var(--mono);
    font-size: 12px;
    padding: 8px 12px;
    background: #080b10;
  }
  .log-row {
    padding: 5px 8px;
    border-bottom: 1px solid rgba(37, 48, 68, 0.45);
    display: grid;
    grid-template-columns: 88px 66px 76px 1fr;
    gap: 8px;
    align-items: baseline;
    word-break: break-word;
  }
  .log-row:hover { background: rgba(56, 189, 248, 0.05); }
  .log-ts { color: var(--muted); }
  .lvl-ERROR { color: #f87171; font-weight: 700; }
  .lvl-WARN { color: #fbbf24; font-weight: 700; }
  .lvl-INFO { color: #38bdf8; }
  .cat-tag {
    display: inline-block;
    text-align: center;
    padding: 1px 5px;
    border-radius: 4px;
    font-size: 10px;
    background: #1c2536;
    color: #cbd5e1;
  }
  .cat-IFRAME { background: rgba(168, 85, 247, 0.22); color: #d8b4fe; }
  .cat-PERF { background: rgba(245, 158, 11, 0.2); color: #fde68a; }
  .cat-HOOK { background: rgba(56, 189, 248, 0.18); color: #bae6fd; }
  .log-stack {
    grid-column: 1 / -1;
    margin: 4px 0 2px 92px;
    padding: 6px 8px;
    background: rgba(239, 68, 68, 0.08);
    border-left: 2px solid var(--err);
    color: #fca5a5;
    white-space: pre-wrap;
    font-size: 11px;
  }
  .toast {
    position: fixed;
    right: 18px;
    bottom: 18px;
    background: #1e293b;
    border: 1px solid var(--accent);
    color: var(--text);
    padding: 8px 14px;
    border-radius: 8px;
    font-size: 12px;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.2s;
    z-index: 50;
  }
  .toast.show { opacity: 1; }
</style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span>📡 ST-StageHost 局域网远程诊断台</span>
      <span id="sseBadge" class="badge"><span class="dot"></span><span id="sseText">连接 SSE 中...</span></span>
    </div>
    <div class="actions">
      <button id="btnCmdDom" title="向手机/平板前端下发实时 DOM 快照采集指令">🔍 采集前端 DOM</button>
      <button id="btnCmdHooks" title="请求前端立即上报 Hook 与正则耗时统计">⏱️ 刷新 Hook 耗时</button>
      <button id="btnCmdToggleStage" title="远程切换 ST-StageHost 渲染优化模式">⚡ 切换 Stage 模式</button>
      <button id="btnCopyAi" class="primary">📋 复制 AI 排障摘要 (供 AGY/Claude 分析)</button>
      <button id="btnDownloadJson" class="primary">📥 下载脱敏诊断包 (.json)</button>
    </div>
  </header>

  <main class="container">
    <div class="env-bar" id="envBar">
      <span>设备环境: <strong id="envDevice">等待前端上报...</strong></span>
      <span>SillyTavern: <strong id="envStVer">--</strong></span>
      <span>当前阶段: <strong id="envPhase">idle</strong></span>
      <span>已启用扩展: <strong id="envExts">--</strong></span>
      <span>隐私保护: <strong id="envPrivacy">聊天正文默认脱敏 ON · 密钥自动擦除 ON</strong></span>
    </div>

    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">FPS (实时帧率)</div>
        <div class="kpi-val" id="kpiFps">--</div>
        <div class="kpi-sub" id="kpiFrameGap">最大帧间隔: -- ms</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">DOM .mes Count (楼层节点)</div>
        <div class="kpi-val" id="kpiMesCount">0</div>
        <div class="kpi-sub" id="kpiDomNodes">总 DOM 节点: --</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Active Iframes (活跃沙盒)</div>
        <div class="kpi-val" id="kpiIframes">0</div>
        <div class="kpi-sub" id="kpiIframeErrors">Iframe 报错: 0</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Skipped Stream Reflows</div>
        <div class="kpi-val" id="kpiSkippedReflows">0</div>
        <div class="kpi-sub" id="kpiTtft">首字 TTFT: -- ms</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Long Tasks &gt;50ms</div>
        <div class="kpi-val" id="kpiLongTasks">0</div>
        <div class="kpi-sub" id="kpiMaxLongTask">峰值阻塞: -- ms</div>
      </div>
    </section>

    <section class="section-card">
      <div class="section-header">
        <div class="section-title">🩺 自动瓶颈诊断与优化建议 (Bottleneck &amp; Optimization Hints)</div>
        <span class="badge" id="hintCountBadge">0 项建议</span>
      </div>
      <div class="hints-list" id="hintsList">
        <div class="hint-item info">
          <div class="hint-head"><span class="sev info">INFO</span><span>等待或分析前端遥测数据中...</span></div>
        </div>
      </div>
    </section>

    <section class="section-card">
      <div class="section-header">
        <div class="section-title">📜 实时遥测日志流 (<span id="logCountText">0</span> 条)</div>
        <div class="filter-bar">
          <button class="chip active" data-filter="ALL">ALL</button>
          <button class="chip" data-filter="ERROR">ERROR</button>
          <button class="chip" data-filter="WARN">WARN</button>
          <button class="chip" data-filter="IFRAME">IFRAME</button>
          <button class="chip" data-filter="HOOK">HOOK</button>
          <button class="chip" data-filter="PERF">PERF</button>
          <input id="searchInput" class="search" type="search" placeholder="搜索关键字 / mesid / 错误栈..." />
          <button id="btnPause">⏸️ 暂停滚动</button>
          <button id="btnClear">🧹 清空视图</button>
        </div>
      </div>
      <div class="log-viewport" id="logViewport"></div>
    </section>
  </main>

  <div class="toast" id="toast"></div>

  <script>
    const TOKEN = ${safeTokenJson};
    const HOST_INFO = ${safeHostInfoJson};
    const state = {
      logs: [],
      filter: 'ALL',
      keyword: '',
      paused: false,
      latestBundle: null,
    };

    function showToast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.add('show');
      clearTimeout(showToast._t);
      showToast._t = setTimeout(() => el.classList.remove('show'), 2400);
    }

    function esc(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }

    function formatTime(ts) {
      try {
        const d = new Date(ts || Date.now());
        return d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');
      } catch {
        return '--:--:--';
      }
    }

    function updateDashboard(snap) {
      if (!snap) return;
      state.latestBundle = snap;
      const env = snap.environment || {};
      const perf = snap.perfMetrics || {};
      const hints = Array.isArray(snap.bottleneckHints) ? snap.bottleneckHints : [];

      document.getElementById('envDevice').textContent =
        env.platform || env.userAgent || '未上报';
      document.getElementById('envStVer').textContent = env.stVersion || 'unknown';
      document.getElementById('envPhase').textContent = perf.activePhase || env.activePhase || 'idle';
      document.getElementById('envExts').textContent =
        Array.isArray(env.activeExtensions) && env.activeExtensions.length
          ? env.activeExtensions.join(', ')
          : '默认';
      document.getElementById('envPrivacy').textContent =
        env.includeRawSnippets ? '原始片段排障已临时开启 · 密钥自动擦除 ON' : '聊天正文默认脱敏 ON · 密钥自动擦除 ON';

      document.getElementById('kpiFps').textContent =
        perf.fps != null ? Math.round(perf.fps) : '--';
      document.getElementById('kpiFrameGap').textContent =
        '最大帧间隔: ' + (perf.maxFrameGapMs != null ? Math.round(perf.maxFrameGapMs) : '--') + ' ms';
      document.getElementById('kpiMesCount').textContent = perf.domMesCount ?? 0;
      document.getElementById('kpiDomNodes').textContent =
        '总 DOM 节点: ' + (perf.totalDomNodes ?? '--');
      document.getElementById('kpiIframes').textContent = perf.activeIframes ?? 0;
      document.getElementById('kpiIframeErrors').textContent =
        'Iframe 报错: ' + (perf.iframeErrorCount ?? 0);
      document.getElementById('kpiSkippedReflows').textContent = perf.skippedStreamReflows ?? 0;
      document.getElementById('kpiTtft').textContent =
        '首字 TTFT: ' + (perf.lastTtftMs != null ? Math.round(perf.lastTtftMs) : '--') + ' ms';
      document.getElementById('kpiLongTasks').textContent = perf.longTaskCount ?? 0;
      document.getElementById('kpiMaxLongTask').textContent =
        '峰值阻塞: ' + (perf.maxLongTaskMs != null ? Math.round(perf.maxLongTaskMs) : '--') + ' ms';

      document.getElementById('hintCountBadge').textContent = hints.length + ' 项建议';
      const hintsEl = document.getElementById('hintsList');
      if (hints.length === 0) {
        hintsEl.innerHTML = '<div class="hint-item info"><div class="hint-head"><span class="sev info">OK</span><span>当前未检测到明显渲染瓶颈或沙盒崩溃。</span></div></div>';
      } else {
        hintsEl.innerHTML = hints.map((h) => {
          const sev = esc(h.severity || 'info');
          return '<div class="hint-item ' + sev + '">' +
            '<div class="hint-head"><span class="sev ' + sev + '">' + sev + '</span><span>' + esc(h.title) + '</span></div>' +
            '<div>' + esc(h.detail || '') + '</div>' +
            (h.recommendation ? '<div class="hint-rec">💡 建议: ' + esc(h.recommendation) + '</div>' : '') +
          '</div>';
        }).join('');
      }
    }

    function matchesFilter(entry) {
      const f = state.filter;
      const lvl = String(entry.level || 'INFO').toUpperCase();
      const cat = String(entry.category || 'CONSOLE').toUpperCase();
      if (f === 'ERROR' && lvl !== 'ERROR') return false;
      if (f === 'WARN' && lvl !== 'WARN') return false;
      if (f === 'IFRAME' && cat !== 'IFRAME') return false;
      if (f === 'HOOK' && cat !== 'HOOK') return false;
      if (f === 'PERF' && cat !== 'PERF') return false;
      if (state.keyword) {
        const hay = JSON.stringify(entry).toLowerCase();
        if (!hay.includes(state.keyword.toLowerCase())) return false;
      }
      return true;
    }

    function renderLogs() {
      const vp = document.getElementById('logViewport');
      const filtered = state.logs.filter(matchesFilter);
      document.getElementById('logCountText').textContent = filtered.length + ' / ' + state.logs.length;
      vp.innerHTML = filtered.slice(-600).map((e) => {
        const lvl = esc(String(e.level || 'INFO').toUpperCase());
        const cat = esc(String(e.category || 'LOG').toUpperCase());
        const floorTag = e.mesid != null ? ' [floor #' + esc(e.mesid) + (e.iframeIndex != null ? '/iframe#' + esc(e.iframeIndex) : '') + ']' : '';
        const phaseTag = e.phase ? ' (' + esc(e.phase) + ')' : '';
        const durTag = e.durationMs != null ? ' [' + Math.round(Number(e.durationMs) * 10) / 10 + 'ms]' : '';
        return '<div class="log-row">' +
          '<span class="log-ts">' + formatTime(e.ts) + '</span>' +
          '<span class="lvl-' + lvl + '">' + lvl + '</span>' +
          '<span class="cat-tag cat-' + cat + '">' + cat + '</span>' +
          '<span>' + esc(e.message || '') + floorTag + phaseTag + durTag + '</span>' +
          (e.stack ? '<div class="log-stack">' + esc(e.stack) + '</div>' : '') +
        '</div>';
      }).join('');
      if (!state.paused) {
        vp.scrollTop = vp.scrollHeight;
      }
    }

    async function fetchFullBundle() {
      const res = await fetch('/api/bundle?token=' + encodeURIComponent(TOKEN));
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    }

    async function sendCommand(command, args = {}) {
      try {
        const res = await fetch('/api/command?token=' + encodeURIComponent(TOKEN), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Stage-Token': TOKEN },
          body: JSON.stringify({ command, args }),
        });
        const data = await res.json();
        if (data.ok) {
          showToast('已向 ST 前端下发指令: ' + command);
        } else {
          showToast('指令发送失败: ' + (data.error || 'unknown'));
        }
      } catch (err) {
        showToast('网络异常: ' + err.message);
      }
    }

    function buildAiMarkdownSummary(bundle) {
      const env = bundle.environment || {};
      const perf = bundle.perfMetrics || {};
      const hints = bundle.bottleneckHints || [];
      const errLogs = (bundle.logs || []).filter((l) => l.level === 'ERROR' || l.category === 'IFRAME' || (l.category === 'PERF' && (l.durationMs || 0) >= 80)).slice(-25);
      return [
        '## ST-StageHost Diagnostic Summary (Sanitized)',
        '- GeneratedAt: ' + (bundle.generatedAt || new Date().toISOString()),
        '- ST Version: ' + (env.stVersion || 'unknown') + ' | Platform: ' + (env.platform || env.userAgent || 'unknown'),
        '- Extensions: ' + ((env.activeExtensions || []).join(', ') || 'none'),
        '- KPIs: FPS=' + (perf.fps ?? 'n/a') + ', .mes=' + (perf.domMesCount ?? 0) + ', activeIframes=' + (perf.activeIframes ?? 0) +
          ', skippedReflows=' + (perf.skippedStreamReflows ?? 0) + ', longTasks(>50ms)=' + (perf.longTaskCount ?? 0) +
          ' (max=' + (perf.maxLongTaskMs ?? 0) + 'ms), TTFT=' + (perf.lastTtftMs ?? 'n/a') + 'ms',
        '',
        '### Bottleneck Hints (' + hints.length + ')',
        ...(hints.length ? hints.map((h) => '- [' + String(h.severity).toUpperCase() + '] ' + h.title + ': ' + h.detail + (h.recommendation ? ' -> Fix: ' + h.recommendation : '')) : ['- None']),
        '',
        '### Key Error / Jank Events (' + errLogs.length + ')',
        ...errLogs.map((e) => '- [' + e.level + '/' + e.category + ']' + (e.mesid != null ? '[mesid=' + e.mesid + ']' : '') +
          (e.durationMs != null ? '[' + e.durationMs + 'ms]' : '') + ' ' + e.message),
      ].join('\\n');
    }

    document.querySelectorAll('.chip[data-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.chip[data-filter]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.filter = btn.dataset.filter;
        renderLogs();
      });
    });

    document.getElementById('searchInput').addEventListener('input', (ev) => {
      state.keyword = ev.target.value.trim();
      renderLogs();
    });

    document.getElementById('btnPause').addEventListener('click', (ev) => {
      state.paused = !state.paused;
      ev.target.textContent = state.paused ? '▶️ 恢复滚动' : '⏸️ 暂停滚动';
    });

    document.getElementById('btnClear').addEventListener('click', () => {
      state.logs = [];
      renderLogs();
    });

    document.getElementById('btnCmdDom').addEventListener('click', () => sendCommand('capture_dom_stats'));
    document.getElementById('btnCmdHooks').addEventListener('click', () => sendCommand('dump_hook_timings'));
    document.getElementById('btnCmdToggleStage').addEventListener('click', () => sendCommand('toggle_stage_mode'));

    document.getElementById('btnDownloadJson').addEventListener('click', async () => {
      try {
        const bundle = await fetchFullBundle();
        const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'st-stage-diag-' + Date.now() + '.json';
        a.click();
        URL.revokeObjectURL(a.href);
        showToast('已下载脱敏诊断包 (.json)');
      } catch (err) {
        showToast('下载失败: ' + err.message);
      }
    });

    document.getElementById('btnCopyAi').addEventListener('click', async () => {
      try {
        const bundle = await fetchFullBundle();
        const summary = buildAiMarkdownSummary(bundle);
        await navigator.clipboard.writeText(summary);
        showToast('已复制 AI 排障摘要到剪贴板！可直接粘贴给 AGY / Claude');
      } catch (err) {
        showToast('复制失败: ' + err.message);
      }
    });

    function connectSse() {
      const badge = document.getElementById('sseBadge');
      const txt = document.getElementById('sseText');
      const es = new EventSource('/api/stream?token=' + encodeURIComponent(TOKEN));

      es.addEventListener('open', () => {
        badge.className = 'badge live';
        txt.textContent = '实时连接已就绪 (SSE · Port ' + HOST_INFO.port + ')';
      });

      es.addEventListener('snapshot', (ev) => {
        try {
          const snap = JSON.parse(ev.data);
          state.logs = Array.isArray(snap.logs) ? snap.logs.slice(-2000) : [];
          updateDashboard(snap);
          renderLogs();
        } catch {}
      });

      es.addEventListener('batch', (ev) => {
        try {
          const payload = JSON.parse(ev.data);
          if (Array.isArray(payload.events) && payload.events.length) {
            state.logs.push(...payload.events);
            if (state.logs.length > 2000) {
              state.logs.splice(0, state.logs.length - 2000);
            }
          }
          if (payload.summary) {
            updateDashboard(payload.summary);
          }
          renderLogs();
        } catch {}
      });

      es.onerror = () => {
        badge.className = 'badge offline';
        txt.textContent = 'SSE 断开，自动重连中...';
      };
    }

    connectSse();
  </script>
</body>
</html>`;
}
