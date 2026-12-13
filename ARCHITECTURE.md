# ST-StageHost 架构设计规范 (`ARCHITECTURE.md`)

## 1. 设计红线与上游源码契约

基于对 `SillyTavern` (`v1.14.0` / `v1.18.0` / `v1.19.1`) 与 `JS-Slash-Runner` (`TavernHelper v4.13.0`) 的源码级核验，`st-stage-host` 严格遵守以下不变量：

1. **零核心补丁 (Zero-Core-Patch) & 零构建 (Zero-Build ES2022)**
   - 不修改 `public/script.js`、`public/index.html` 或任何官方文件。
   - `public/script.js` 未导出 `class StreamingProcessor`，但导出了动态 `export let streamingProcessor = null;` 以及 `export let chat = [];`。`src/core/st-bridge.js` 通过 **ES Module Namespace 对象属性实时读取** `scriptModule.streamingProcessor` 与 `scriptModule.chat`，确保每次生成与切换角色 (`CHAT_CHANGED`) 时始终拿到最新活绑定。
2. **原生 DOM 祖先路径不可变性 (`body > #sheld > #chat > .mes`)**
   - `TavernHelper` 强依赖 `$('#chat > .mes')` 与 `$('#chat > .mes[mesid = "..."]').find('div.mes_text')` 挂载 `.TH-render` Vue `<Iframe>`。
   - HTML5 规范中，对包含存活 `<iframe>` 的节点执行 `newParent.appendChild(node)` 会强制触发 iframe 重载。
   - 因此，`st-stage-host` **绝不包裹或移动 `#chat`**：而是将 `#sheld` 直接设为 `overflow-y: auto` 统一滚动容器，将 `#st-virtual-history` 作为兄弟节点插入在 `#chat` **正前方** (`#sheld.insertBefore(vhRoot, chatEl)`)，并将 `#chat` 设为 `overflow: visible; height: auto; flex: none`，实现历史虚拟轨道与原生交互尾窗的无缝拼接。
3. **升序 `mesid` 与 TavernHelper 自动 GC 协同**
   - `TavernHelper` 的 `calcToRender` 读取 `Number($('#chat > .mes').first().attr('mesid'))` 作为最小存活楼层阈值来自动销毁被裁剪楼层的历史 Vue Iframe 实例。
   - `tail-window.js` 在执行 `hydrateFloor(mesId)` 时，通过 `withSortedFirstInsertion` 拦截首次 `appendChild`，使被唤醒的历史 `.mes` 节点在**第一次进入 DOM 时**就直接落在正确的升序兄弟位置（且在 `addOneMessage` 触发 `CHARACTER_MESSAGE_RENDERED` 之前完成就位），既不移动任何已有存活 `.mes` 节点，也让 `TavernHelper` 的渲染与自动 GC 完美闭环。

## 2. 三层舞台视口拓扑 (Three-Layer Stage Topology)

```
document.body.st-stage-mode[data-stage-layout="standard|theater|gal"]
 ├── Layer 0: <canvas id="st-stage-canvas">        (100vw × 100vh, z-index: 0, DPR 缩放, 默认静态 0% GPU 空闲功耗)
 ├── Layer 1: <div id="sheld">                     (统一滚动容器 overflow-y: auto, z-index: 10)
 │    ├── <div id="st-virtual-history">            (0 .. cutoffIndex - 1 变高虚拟滚动轨道, Fenwick Tree + ResizeObserver)
 │    │    ├── .st-vh-spacer-top
 │    │    ├── .st-vh-pool                         (仅挂载可视区 + overscan=4 共 ~10-16 张无脚本卡片)
 │    │    └── .st-vh-spacer-bottom
 │    ├── <div id="chat">                          (原地保留! 仅含最新 K=2 活跃楼层 + 按需唤醒的 pinned 楼层)
 │    │    └── <div class="mes" mesid="...">       (完整运行 TavernHelper / ST-UniPhone / TW 交互沙箱)
 │    ├── <div id="st-fast-stream">                (SSE 流式期间 60fps rAF 合并纯文本层, contain: content)
 │    └── <div id="form_sheld">                    (position: sticky; bottom: 0 底部停靠输入栏)
 └── Layer 2: 悬浮交互与原生抽屉层
      ├── <div id="st-drawer-backdrop">            (点击/Esc 关闭遮罩, z-index: 3040)
      ├── <div id="top-settings-holder">           (原地 GPU transform 滑出式原生配置抽屉, z-index: 3050)
      └── <aside id="st-stage-hud">                (实时遥测胶囊 + 布局切换 + K 值调节 + Alt+S 原版切换, z-index: 3150)
```

## 3. 模块职责清单

| 文件路径 | 核心职责 |
| --- | --- |
| `manifest.json` | ST 扩展清单 (`loading_order: 1`, `index.js`, `style.css`) |
| `src/core/event-bus.js` | `StageEventBus` 同步事件总线 + `StreamTagExtractor` 流式增量 `<tag>` / `[stage:...]` 解析器 |
| `src/core/st-bridge.js` | 跨全局/用户路径动态解析 `script.js` 与 `scripts/power-user.js`，支持 `createBridge(injectedDeps)` 依赖注入测试 |
| `src/hijack/stream-interceptor.js` | `StreamingProcessor.prototype.onProgressStreaming` 零重排拦截、rAF 帧合并、`#st-fast-stream` 驱动与无损 `uninstall()` |
| `src/hijack/tail-window.js` | `#chat` 原地尾窗裁剪 (`K = 1..6`)、`power_user.chat_truncation` 内存级覆写与 `toJSON` 防脏写保护、`hydrateFloor` / `dehydrateFloor` |
| `src/stage/virtual-history.js` | `FenwickHeightIndex` $O(\log N)$ 变高虚拟列表、`ResizeObserver` 锚点补偿、重型 HTML/Script/Iframe 剥离与唤醒徽章 |
| `src/stage/canvas-stage.js` | Layer-0 全屏 DPR `<canvas>` 舞台、命名图层合成、静态 0% GPU 模式与 60fps 氛围粒子切换、流标签灯光联动 |
| `src/stage/hud-layer.js` | Layer-2 性能遥测 HUD (`DOM .mes`, `Virtual Pool`, `Skipped Reflows`, `FPS`)、三态布局切换与 `Alt+S` 快捷键 |
| `src/stage/native-drawer.js` | `#top-settings-holder` 零重挂载滑出式配置抽屉控制器 |
| `style.css` | `body.st-stage-mode` 全局去模糊去阴影、统一滚动视口、标准/剧场/GAL 三布局与抽屉样式 |
| `index.js` | 生命周期编排、浏览器自动挂载保护、`window.STStageHost` 公共 API 导出 |
