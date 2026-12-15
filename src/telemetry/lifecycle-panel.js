import { scanLifecycle } from './lifecycle.js';

const advice = {
  'busy-callback': '把耗时计算分成小段，优先处理用户输入。',
  'offscreen-work': '缓冲中的页面仍有活动，检查能否在不可见时暂停。',
  'short-period': '发现短周期定时器，优先检查能否用事件代替轮询。',
  'declared-short': '代码写了短周期，先确认这段代码是否正在运行。',
  'multiple-loops': '多组循环并行，检查是否重复初始化。',
  'no-cleanup-seen': '内联脚本未见标准清理调用，检查外部脚本和卸载逻辑。',
};
const ms = value => Number.isFinite(value) ? Math.round(value * 10) / 10 + ' ms' : '—';
const state = { active: '活动', frozen: '缓冲', detached: '已卸载' };
const access = { observed: '可观测', static: '仅代码', unavailable: '不可读' };
const cleanup = { observed: '已观测到清理', pending: '仍有定时器', unknown: '未观测到清理' };

export function createLifecyclePanel(agent, doc, { show, minimize } = {}) {
  const root = doc.createElement('section');
  root.className = 'oce-life';
  const add = (parent, tag, text, className = '') => {
    const el = doc.createElement(tag);
    el.className = className;
    el.textContent = text;
    parent.appendChild(el);
    return el;
  };
  const button = (parent, label, action, handler) => {
    const el = add(parent, 'button', label);
    el.type = 'button';
    el.setAttribute('data-life', action);
    el.addEventListener('click', handler);
    return el;
  };
  let controller, transfer, finishMini, flaggedOnly = false, generation = 0;
  let report = agent.lastLifecycleReport;
  const pages = new Map();
  const bar = add(root, 'div', '', 'oce-feature');
  const headline = add(bar, 'div', '', 'oce-feature-title');
  const glyph = add(headline, 'i', '', 'fa-solid fa-wave-square');
  glyph.setAttribute('aria-hidden', 'true');
  const label = add(headline, 'div', '');
  const title = add(label, 'h3', '');
  const subtitle = add(label, 'p', '');
  const actions = add(bar, 'div', '', 'oce-actions oce-scan-actions');
  const start = button(actions, '', 'scan', () => run(false));
  const interactive = button(actions, '边操作边测', 'interact', () => run(true));
  interactive.title = '收起面板，在 5 秒内操作角色卡，再点浮条查看结果';
  const send = button(actions, '', 'send', upload);
  const progress = add(bar, 'div', '', 'oce-progress');
  const status = add(bar, 'p', '', 'oce-life-status');
  status.setAttribute('role', 'status');
  const intro = add(root, 'div', '', 'oce-scan-intro');
  const target = add(intro, 'strong', '');
  const modes = add(intro, 'div', '', 'oce-life-cols');
  const idle = add(modes, 'div', '');
  add(idle, 'b', '页面静置时');
  add(idle, 'p', '普通扫描会检查循环、长任务和清理情况，适合排查放着不动也卡顿的页面。');
  const active = add(modes, 'div', '');
  add(active, 'b', '点击或滚动时');
  add(active, 'p', '选择「边操作边测」，面板会暂时收起。操作角色卡后，点页面上方的浮条查看结果。');
  const toolbar = add(root, 'div', '', 'oce-life-head');
  const summary = add(toolbar, 'strong', '');
  const filter = button(toolbar, '只看提示', 'filter', () => {
    flaggedOnly = !flaggedOnly;
    draw();
  });
  const list = add(root, 'div', '', 'oce-life-list');
  const note = add(root, 'details', '', 'oce-disclosure');
  add(note, 'summary', '如何读这份体检');
  add(note, 'p', '代码声明从已加载页面的内联脚本中查找循环和标准清理调用，不能证明它们被执行。最多检查 32 个页面，每页读取前 65,536 个字符。');
  add(note, 'p', '运行观测只统计采样期间新登记的任务、可归属的长帧回调和页面自身的长任务。普通扫描 3 秒，边操作边测会收起面板 5 秒。短周期不超过 100 ms，长任务至少 50 ms。');
  add(note, 'p', '没有观测到清理不等于泄漏。保留楼层可减少滚动导致的页面重载，也会占用额外内存。换聊天或关闭超频后保留状态会重置。');

  function update() {
    const paired = agent.getTwHubStatus().connected;
    const done = !!report?.rows.length;
    const t = report?.totals;
    intro.hidden = done || !!controller || !minimize;
    if (!intro.hidden) {
      const chat = agent.getHost?.()?.bridge?.getChatElement?.();
      const count = chat?.querySelectorAll?.(':scope > .mes iframe').length || 0;
      target.textContent = count ? '可检查 ' + Math.min(count, 32) + ' 个已加载页面' + (count > 32 ? '（共 ' + count + ' 个）' : '')
        : '请先滚动到角色卡前端，等待页面加载';
    }
    title.textContent = controller ? '正在观测已加载的前端' : done ? (t.flagged ? t.flagged + ' 个页面值得检查' : '采样结束') : '检查前端生命周期';
    subtitle.textContent = controller ? '正在捕捉新任务和页面耗时。'
      : done ? '共 ' + t.frames + ' 页 · 可观测 ' + t.observed + ' · 不可读 ' + t.unavailable
      : '只检查当前聊天中已加载的内嵌页面。';
    progress.hidden = !controller;
    start.textContent = controller ? '取消扫描' : report ? '重新扫描' : '开始扫描 · 3 秒';
    start.disabled = interactive.disabled = !!transfer;
    interactive.hidden = !minimize || !!controller;
    interactive.textContent = done ? '边操作边测' : '边操作边测 · 5 秒';
    start.className = done || controller ? '' : 'oce-primary';
    send.hidden = !done || !!controller;
    send.className = 'oce-primary';
    send.disabled = !!controller || !!transfer;
    send.textContent = transfer ? '正在发送…' : paired ? '发送至 TW' : '去配对电脑';
    toolbar.hidden = !done;
    filter.hidden = !t?.flagged || t.frames === t.flagged;
    filter.setAttribute('aria-pressed', String(flaggedOnly));
    filter.textContent = flaggedOnly ? '显示全部' : '只看提示';
  }

  function draw() {
    update();
    list.replaceChildren();
    if (!report?.rows.length) return;
    const at = new Date(report.sampledAt).toLocaleTimeString('zh-CN', { hour12: false });
    summary.textContent = '楼层详情 · ' + at + ' · ' + (report.durationMs / 1000) + ' 秒';
    for (const row of report.rows) {
      const hints = Object.keys(advice).filter(key => row.flags.includes(key) &&
        !(key === 'declared-short' && row.flags.includes('short-period')));
      if (flaggedOnly && !hints.length) continue;
      const item = add(list, 'article', '');
      const head = add(item, 'div', '', 'oce-life-head');
      const heading = add(head, 'div', '');
      add(heading, 'strong', '第 ' + row.floor + ' 楼');
      add(heading, 'span', '页面 ' + (row.frame + 1) + ' · ' + state[row.state] + ' · ' + access[row.access]);
      const host = agent.getHost?.();
      const page = pages.get(row.floor);
      if (host?.isStageModeEnabled() && row.state !== 'detached' && page) {
        const pinned = () => host.tailWindow.isFloorPinned(row.floor);
        const pin = button(head, pinned() ? '解除保留' : '保留楼层', 'pin', () => {
          if (!host.isStageModeEnabled() || !page.node.isConnected ||
              Number(page.node.getAttribute('mesid')) !== row.floor || host.bridge.getChat()?.[row.floor] !== page.message ||
              !page.node.contains(page.frames[row.frame])) {
            pin.disabled = true;
            pin.textContent = '请重新扫描';
            return;
          }
          if (pinned()) host.dehydrateFloor(row.floor);
          else host.hydrateFloor(row.floor);
          for (const el of list.querySelectorAll('[data-pin-floor="' + row.floor + '"]')) {
            el.textContent = pinned() ? '解除保留' : '保留楼层';
            el.setAttribute('aria-pressed', String(pinned()));
          }
        });
        pin.setAttribute('data-pin-floor', String(row.floor));
        pin.setAttribute('aria-pressed', String(pinned()));
      }
      const columns = add(item, 'div', '', 'oce-life-cols');
      const declaration = add(columns, 'div', '');
      const runtime = add(columns, 'div', '');
      const d = row.declared;
      add(declaration, 'b', '代码声明');
      if (d && row.access !== 'unavailable') {
        add(declaration, 'strong', ms(d.minPeriodMs));
        add(declaration, 'small', '最短周期');
        add(declaration, 'p', '定时 ' + d.intervals + ' · 动画 ' + d.rafLoops);
        add(declaration, 'p', '递归延时 ' + d.timeouts);
        add(declaration, 'p', d.hasCleanup ? '有清理调用' : '未见清理调用');
      } else add(declaration, 'p', '内联脚本不可读');
      add(runtime, 'b', '运行观测');
      if (row.access === 'observed') {
        add(runtime, 'strong', ms(row.minPeriodMs));
        add(runtime, 'small', '新定时最短周期');
        add(runtime, 'p', '新定时 ' + row.intervals + ' · 动画 ' + row.rafLoops);
        add(runtime, 'p', '新延时 ' + row.timeouts);
        add(runtime, 'p', cleanup[row.cleanup]);
        const stats = add(item, 'div', '', 'oce-task');
        add(stats, 'span', '最长任务 ');
        add(stats, 'b', ms(row.maxTaskMs), row.maxTaskMs >= 50 ? 'oce-warn-text' : '');
        add(stats, 'span', '长帧回调 ');
        add(stats, 'b', row.calls + ' 次');
      } else add(runtime, 'p', '此页面无法观测');
      if (hints.length) {
        const tips = add(item, 'details', '', 'oce-warning');
        add(tips, 'summary', advice[hints[0]] + (hints.length > 1 ? '  +' + (hints.length - 1) : ''));
        for (const hint of hints.slice(1)) add(tips, 'p', advice[hint]);
        if (hints.length === 1) add(tips, 'p', '请结合实际操作重复采样，再判断是否需要修改。');
      }
    }
  }

  async function run(interact) {
    if (controller) { controller.abort(); return; }
    const host = agent.getHost?.();
    const chatEl = host?.bridge?.getChatElement?.() || doc.querySelector('#sheld #chat');
    if (!chatEl) { status.textContent = '请打开一段聊天后重试。'; return; }
    const id = ++generation;
    controller = new AbortController();
    flaggedOnly = false;
    report = agent.lastLifecycleReport = null;
    pages.clear();
    for (const node of chatEl.children) {
      if (!node.classList.contains('mes')) continue;
      const floor = Number(node.getAttribute('mesid'));
      const frames = Array.from(node.querySelectorAll('iframe')).slice(0, 32);
      if (frames.length) pages.set(floor, { node, frames, message: host?.bridge?.getChat()?.[floor] });
      if (pages.size >= 32) break;
    }
    const durationMs = interact ? 5000 : 3000;
    progress.style.animationDuration = durationMs + 'ms';
    draw();
    status.textContent = '仅在本机采样，关闭面板会取消扫描。';
    if (interact && pages.size) finishMini = minimize?.();
    try {
      const result = await scanLifecycle({ chatEl, durationMs, signal: controller.signal });
      if (generation !== id) return;
      report = result;
      if (report.rows.length) agent.lastLifecycleReport = report;
      status.textContent = report.rows.length ? '手动发送仅包含统计，不含聊天、脚本和截图。'
        : '还没有已加载的内嵌页面。请滚动到角色卡前端，等待加载后再扫。';
    } catch (error) {
      if (generation === id) status.textContent = error.name === 'AbortError' ? '扫描已取消。' : '扫描未完成，请重新打开前端后再试。';
    } finally {
      if (generation === id) {
        controller = null;
        finishMini?.(report?.rows.length ? '采样结束 · 查看结果' : '返回前端体检');
        finishMini = null;
        draw();
      }
    }
  }

  async function upload() {
    const hub = agent.getTwHubStatus();
    if (!hub.connected || !hub.hubUrl || !agent.fetchFn) {
      status.textContent = '配对后回到前端体检即可发送。';
      show?.('tw');
      return;
    }
    if (!report || transfer) return;
    const id = generation;
    const abort = transfer = new AbortController();
    const timer = setTimeout(() => abort.abort(), 8000);
    update();
    try {
      const response = await agent.fetchFn(hub.hubUrl + '/oce-hub/ingest', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OCE-Pin': hub.pin },
        body: JSON.stringify({ perfMetrics: { lifecycle: report } }), signal: abort.signal,
        redirect: 'error',
      });
      if (!response.ok || !(await response.json()).ok) throw new Error();
      if (generation === id) status.textContent = 'TW 已接收本次统计。';
    } catch {
      if (generation === id) status.textContent = '未收到 TW 确认。请检查电脑接收状态。';
    } finally {
      clearTimeout(timer);
      if (generation === id) { transfer = null; update(); }
    }
  }
  function cancel() {
    generation++;
    controller?.abort();
    transfer?.abort();
    finishMini?.('采样已取消 · 返回体检');
    finishMini = null;
    controller = transfer = report = null;
    pages.clear();
    flaggedOnly = false;
  }
  function reset() {
    cancel();
    status.textContent = '已切换聊天，请重新扫描当前楼层。';
    draw();
  }
  status.textContent = report ? '当前聊天上次体检的统计。重新扫描后可保留楼层。' : '仅在本机采样，结果由你选择是否发送。';
  draw();
  return { root, reset, cancel, update };
}
