# ST-Overclocking Engine · 酒馆超频引擎 (v0.5.0)

> **100% 原版酒馆 UI 零侵入 · 零核心补丁 (Zero-Core-Patch)** 的 SillyTavern 高性能视口动态滑窗渲染引擎、PC / 移动端 / **SillyDroid** 芯片自动帧率定档与跨设备局域网日志排障扩展。  
> **开箱保持 100% 原版酒馆顶栏、满屏气泡占比与输入框毛玻璃质感**，在原生 `#chat` 内按屏幕视口自动执行楼层前端 **动态加载 · 冻结保形 · 等高卸载（双层手指锚点锁防滑条偏移）**，100% 通吃预设、正则、第三方 CSS 主题与 **TavernHelper (`JS-Slash-Runner` v4.13.0+)** / **双马尾** / **浪潮** / **MVU** / **ST-UniPhone** 沙箱生态。

---

## 已验证运行环境

- **SillyTavern 版本**：`v1.14.0` / `v1.18.0` / `v1.19.1`（自动兼容 `third-party` 全局扩展与多用户 `data/<user>/extensions/` 目录）
- **移动端与安卓一体包**：原生主动适配 **[SillyDroid](https://github.com/jialmaster/SillyDroid)**（同时支持 `Android System WebView` 与内置火狐 `GeckoView` 双内核、50%~100% 界面密度缩放、软键盘动态视口 `100dvh`、同机 Node 温控与内置 `glass` 毛玻璃主题自动联动）、iOS Safari、Android Chrome / Edge / Firefox、Termux
- **前端沙箱生态**：`TavernHelper` (`JS-Slash-Runner v4.13.0+`)、`ST-Prompt-Template`、`MVU` 状态栏、角色卡内嵌 `<iframe>` / Vue 沙箱、SillyTavern 四层正则与第三方 CSS 美化主题

---

## 真实 PC 实测性能提升（Ryzen 9 7950X + RTX 4060 Ti · Chrome 158）

| 实测场景 | 原版 SillyTavern | 开启酒馆超频引擎 (`v0.4.0`) | 实测改善幅度 |
| :--- | :---: | :---: | :---: |
| **300 楼长存档（1.56 MB）冷启动首屏** | `2,592 ~ 2,925 ms` | **`335 ~ 468 ms`** | **提速 5.5x ~ 8.7x (`-82% ~ -88%`)** |
| **主舞台 `#sheld` 挂载 DOM 节点数** | `24,747` 个节点 | **`490` 个节点** | **精简 `-98.0%`** |
| **500 楼重度沙箱档存活 `<iframe>` 实例** | `120` 个全量常驻 | **`2` 个活跃尾窗**（历史楼层按需零重载唤醒） | **内存沙箱减负 `-98.3%`** |
| **80 分片 AI 流式吐字主线程耗时** | `76 ~ 318 ms`（81 次全量正则+重排） | **`8.4 ~ 10.7 ms`**（流式期间 0 次重排，收尾 1 次精排） | **CPU 减负 `-86% ~ -97%`** |
| **29 应用沙箱全量巡检总耗时** | `7,032 ~ 8,522 ms` | **`1,580 ~ 2,075 ms`** | **提速 3.9x ~ 4.5x (`-72% ~ -80%`)** |
| **长历史连续快速滚动帧率 & 长任务阻塞** | `20.8 ~ 32.8 FPS`（36~45 次 >50ms 卡顿） | **`51.7 ~ 56.1 FPS`（`0` 次长任务卡顿）** | **告别掉帧卡顿** |

---

## 六大核心特性

1. **SSE 流式输出零重排合并 (`src/hijack/stream-interceptor.js`)**
   - 在首个流式分片无侵入接管 `StreamingProcessor.prototype.onProgressStreaming(messageId, text, isFinal)`：流式中间帧仅同步内存 `chat[messageId].mes` 并按当前芯片挡位（`12~60 Hz`）合并刷新到隔离轻量层 `#st-fast-stream`，**100% 跳过流式期间高频重复的正则格式化与同步回流**；收尾帧 (`isFinal === true`) 精确放行 1 次原生完整渲染，与下游插件事件零差异衔接。
2. **原位 `#chat` 活跃尾窗 + 零重载唤醒历史沙箱 (`src/hijack/tail-window.js`)**
   - 严格保持 `body > #sheld > #chat` 原生 DOM 祖先链（免疫 `ST v1.18+` 顶部主题预览区的同名 `#sheld` 干扰），默认仅在 `#chat` 保留最新 `K = 2` 层（可调 `K = 1..6`），并支持点击任意历史楼层的 **`[⚡ 唤醒此楼沙箱]`** 原地升序插入，已挂载的尾窗 `<iframe>` **0 重载、0 丢状态**。
3. **O(log N) 树状数组变高虚拟历史轨道 (`src/stage/virtual-history.js`)**
   - 基于 **Fenwick Tree（树状数组）** 动态测高索引，百楼至数千楼长档在 DOM 中始终仅维持十余张轻量卡片；历史楼层的重型 HTML / `<script>` / `<iframe>` 自动转为零开销休眠卡片。
4. **PC / 移动端芯片型号自动定档 + 手动细调面板 (`src/core/hardware-profiler.js` + `src/stage/settings-panel.js`)**
   - 自动识别桌面显卡（`RTX 50/40/30/20`、`RX 9000/7000/6000`、`Radeon 780M/890M`、`Apple M1~M4`、`Intel Arc/Iris/UHD`、`SwiftShader` 软渲染）与手机平板芯片（骁龙 `Adreno`、天玑 `Immortalis/Mali`、`iPhone/iPad`、麒麟/鸿蒙），自动匹配 **5 大性能挡位**（`120Hz 旗舰满血` / `60Hz 均衡` / `45Hz 移动温控` / `30Hz 省电` / `15Hz 极限救砖`）。
   - 同时挂载在**酒馆顶部「扩展」设置栏**与**右上角舞台 HUD `⚡` 弹窗**，支持 25 项芯片型号手动校准与全参数滑块微调（帧率上限、流式刷新 Hz、尾窗 K、预加载层数、DPR 倍率、毛玻璃与动画开关）。
5. **SillyDroid 安卓一体包专属主动适配**
   - 自动探测 `window.SillyDroidAndroidHostBridge`（兼容 `Android WebView` 与 `GeckoView` 火狐双内核）：针对手机同机同时运行 Linux Node.js 后端与前端浏览器的算力共享特性，智能切入 `45Hz 移动温控档`（若读取到安卓系统**省电模式、机身发热控温或 ≤15% 低电量**则自动降为 `30Hz 省电档`）。
   - 采用 `100dvh` 动态视口高度 + `safe-area-inset` 全面屏安全边距，完美适配 SillyDroid `50%~100%` 界面密度缩放与安卓软键盘顶起；检测到 SillyDroid 内置 `glass` 毛玻璃主题时自动开启美化兼容，并防误触顶部下拉刷新与避让右侧悬浮日志球。
6. **`📡 TavernWeave (TW) 同 Wi-Fi 6 位 PIN 码联调 · 实机截图 & 开启前后性能/发热 A/B 对比 (`src/telemetry/*`)**
   - **同一网络 6 位纯数字 PIN 码免输 IP 配对**：支持**双向配对**——电脑端运行 TW 的 `oce-lan-bridge.mjs serve` 开启接收台后，**手机端（如 SillyDroid）无需安装任何后端插件**，直接在右上角展开 `📡 日志` 输入 6 位 PIN 码即可直连电脑；若安装了可选后端插件 `server-plugin`，也可由电脑端通过 `--pin <6位码>` 自动扫描同网段认领。
   - **实机画面截图与性能/发热控制对比直传 PC**：电脑端可远程（或在手机面板一键）触发**实机视口 `.png` 截图 + 布局坐标检测**（免 ADB、免录屏授权），以及**一键自动对比 OCE 开启前后的帧率、DOM/Iframe 内存占用、SillyDroid 安卓真实机身热状态 (`thermalStatus`) 与发热负载评分**，自动回传完整报告与前后对比图到电脑目录。
   - **⚠️ 云酒馆边界声明（重要）**：**6 位 PIN 码直连配对仅支持「同一局域网 / 同一 Wi-Fi」（或同机本地酒馆）**。**云酒馆 / 公网远程服务器部署暂不支持 PIN 码远程配对调试**（未内置公网穿透中继），云酒馆环境请直接点击诊断面板右下角的 **`📥 下载脱敏诊断包 (.json)`** 离线导出发给开发端排查。

---

## 安装方法

### 方式 A：在 SillyTavern 或 SillyDroid 中通过 GitHub 地址一键安装（推荐）
1. 打开酒馆顶部的 **扩展（Extensions）→ 安装扩展（Install Extension）**（或在 **SillyDroid 宿主设置页 → 扩展管理**）；
2. 填入本仓库 GitHub 地址：
   ```text
   https://github.com/LiarMTTT/ST-Overclocking-Engine
   ```
3. 安装完成后刷新页面即自动启用（快捷键 `Alt + S` 可随时一键对比原版 / 超频舞台模式）。

### 方式 B：手动放入本地扩展目录
```bash
cp -r ST-Overclocking-Engine <SillyTavern根目录>/public/scripts/extensions/third-party/ST-Overclocking-Engine
```

### 可选：启用同 Wi-Fi 局域网远程日志排障后端插件
```bash
node public/scripts/extensions/third-party/ST-Overclocking-Engine/scripts/install-server-plugin.mjs <SillyTavern根目录>
```
重启酒馆后点击右上角控制台 **`📡 远程日志`** 即可生成 6 位配对码链接。

---

## 开发者接口与兼容别名

插件在全局同时暴露 `window.STOverclockingEngine` 与向后兼容别名 `window.STStageHost`：

```js
// 读取当前芯片识别结果、SillyDroid 宿主状态与实时性能遥测
window.STOverclockingEngine.getPerformanceState();
window.STOverclockingEngine.getSillyDroidStatus();
window.STOverclockingEngine.getTelemetry();
```

## 本地自动化测试

```bash
npm test
```
