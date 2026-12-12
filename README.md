# 乐团排练谱台（Rehearsal Score Workbench）

在随题的 **React 19 + TypeScript + Vite 6** 谱台（`fixture` 的 0-1 交付）上完成的排练入口。
核心不是“每触发一次定时器就推进一拍”的旧台，而是一个**以浏览器单调时钟（`performance.now()`）
为唯一真相源的排练时钟**：暂停冻结拍内位置、改速保留当前拍已走过的比例、主线程被投影电脑
卡顿阻塞几百毫秒后按排练时间一次性追平并直接指向当前演奏拍；最近 24 拍核对单完整保留实际
经过顺序、拍首相对本次开始的时间与主动定位标记。

- 两份合成谱 `public/scores/A-frozen.json`、`B-frozen.json`：各 96 小节、每小节 4 拍、每组 16 小节；
  音高 0–11，音符几何沿用附件约定 `left = 7 + 8×index`、`top = 44 − 3×pitch`。
- **B 谱只更正第 1、70 小节的第一音**（A：第 1 小节首音 `7`、第 70 小节首音 `10`；
  B：分别为 `9`、`0`，其余 382 小节逐音相同，已由验收脚本逐音比对）。
- **反复段核对区（本次新增）**：按实际演奏顺序 `1–8（第一遍）→ 5–8（第二遍）→ 9–96`
  共 100 个演奏位置翻谱核对。重练标记按“纸谱小节 + 遍次”各自独立（两遍第 5 小节不再串标），
  键盘焦点真实进入核对区并随落点移动，谱卡按“落点前后各两张”虚拟化，
  任一时点页面内谱卡 ≤ 24、首次完整出画后累计新装 ≤ 36。
- 纯前端静态应用：**无后端、无登录、无测试账号**（不需要任何账号即可使用与验收）。

---

## 1. 本地启动

运行时使用任务容器预装的 Node 22（`/opt/node-22/bin/node`、`/opt/node-22/bin/npm`）；
在任意装有 Node ≥ 20 的机器上同样适用。npm 源已配置为 `https://registry.npmmirror.com`。

```bash
# 安装依赖（生成的 package-lock.json 已随包提供，推荐 npm ci）
npm ci

# 本地开发（http://127.0.0.1:5173 ，热更新）
npm run dev

# 构建发布版到 dist/（相对 base ./，可托管在任意静态站点根或子路径）
npm run build

# 本地预览发布版（http://127.0.0.1:4173 ，严格端口）
npm run preview
```

浏览器打开 `http://127.0.0.1:4173/`（或 dev 的 `http://127.0.0.1:5173/`）即可使用：

1. “起始/定位小节”选 `16`（默认），点 **定位** 可先把画面放到第 16 小节第一拍（待开始）；
2. 点 **开始** 从第 16 小节第 1 拍以 **240 ms/拍** 起拍；
3. 演奏中可随时切换每拍时长 **240 / 400 / 160 ms**（保留当前拍内比例）、**暂停/继续**
   （冻结拍内位置，继续时走剩余部分）、切换 **A/B 谱**（只换谱面，不动时钟与记录）、
   选择小节后点 **定位**（从所选小节第一拍重新起拍，核对单打 `主动定位` 标记）；
4. 点 **核对单（n）** 打开最近 24 拍清单：按本次实际经过顺序列出
   `#序号 第 X 小节 · 第 Y 拍 +相对本次开始的毫秒数`，起点/主动定位/漏画拍各有标签；
   不足 24 拍时显示实际条数。

### 一键 Docker / Compose（静态站点发布）

```bash
docker compose up --build -d
# 打开 http://127.0.0.1:8080/   （容器内 nginx 监听 80，映射宿主机 8080）
docker compose down
```

`Dockerfile` 为多阶段构建：`node:22-alpine` 中 `npm ci --omit=dev && npm run build`
（Vite/React 在 `dependencies` 中，构建不需要 Playwright/TypeScript 开发依赖），
再把 `dist/` 拷入 `nginx:1.27-alpine`，配置见 `docker/nginx.conf`
（带 gzip、长缓存与 SPA 回退）。`dist` 使用相对路径 base，也可以直接把 `dist/`
整体上传到任意静态托管（Nginx/对象存储/GitHub Pages 子目录等）；
已用本地静态服务器把 `dist` 挂在 `/stand/` 子路径下用 Chromium 实测可正常启动并拉取谱源。

> 说明：当前任务执行容器内没有 Docker 守护进程（无 `docker`/`podman`/socket），
> 因此镜像构建本身未在本容器内执行；镜像内构建的等价产物 `dist/` 已通过
> `vite preview`、子路径静态服务器与 Chromium 全量验收（见下）。

---

## 2. 时序与记录语义（实现要点）

代码位于 `src/engine.ts`（框架无关的 `RehearsalEngine` 单例）与 `src/App.tsx`。

- **时间线段模型**：每条运行线段记 `{ wall0, pos0, period }`，连续拍位置
  `pos = pos0 + (performance.now() − wall0) / period`；整数部分即当前拍。
  每个拍首的排定时刻由线段公式解析得到，而不是回调触发时的时间戳，因此回调迟到、
  主线程阻塞都不会污染拍首时间。
- **唯一跟拍调度链**：任意时刻至多一个自链 `setTimeout`，目标是“下一个未记录拍首 + 6 ms
  唤醒保护”，正常情况下每拍恰好一次回调；回调内 `advance()` 一次性追平所有越过的拍
  （阻塞漏画的拍全部入单、时间为其真实排定拍首），随后只把画面跳到当前拍，**绝不逐拍补放**。
- **改速保比例**：改拍长时先结算到点击时刻，再以同一连续位置、同一墙钟锚点替换线段周期，
  当前拍已走过的无量纲比例不变。
- **暂停冻结**：暂停在操作时刻结算并保存连续位置、清除待发链；恢复时从冻结位置开新线段，
  暂停墙钟时长不计入演奏时间线（核对单时间坐标仍为浏览器墙钟相对本次起点，故包含暂停间隔，
  与“实际操作时刻以浏览器记录为准”的验收方式一致）。
- **主动定位**：跳到 `(bar−1)×4` 全局拍并立即产生 `kind:'seek'` 记录与序号标记；
  历史记录只追加不截断，定位越过的小节不产生任何记录；未开始时的“定位”只设定待起拍位置。
- **打开核对单即结算**：`openChecklist()` 先把时钟同步到打开瞬间再读末行并记 op，
  保证助理打开清单时立即看到“打开时已开始的最新一拍”，不受调度抖动影响。
- **回调预算**：跟拍链只用一个自链定时器，无 `setInterval`、无 `requestAnimationFrame`
  循环、无 Web Worker；引擎暴露 `stats.chainExecuted/chainRegistered`。
  验收脚本另外在页面注入定时器/RAF 包装计数，按“开始演奏→最后暂停”区间统计增量。

### 页面验收钩子（供自动化/交班核验）

- DOM 选择器沿用并增强附件约定：`#transport`、`#period`（240/400/160）、`#target`（1–96）、
  `#seek`、`#edition`（A/B）、`#status`（含 `data-beat/data-bar/data-beat-in-bar/
  data-playing/data-period/data-edition`）、`#score article[data-bar]`、
  `.note[data-pitch]`、`article.active`、`#marker`、`#beat-dots`、`#group-label`、
  `#checklist-panel`、`#checklist .ck-row`（含 `data-beat-index/data-bar/data-beat/
  data-time/data-kind/data-seek/data-missed`）、`#checklist-count`、`#checklist-toggle`。
- 全局 API `window.__rehearsal`：`getState() / getRecords() / getVisible() / getOps() /
  getBlocks() / getFrames() / getStats() / dump()`，以及动作 `toggle() / setPeriod(p) /
  seekBar(bar) / setEdition(e) / openChecklist()` 和阻塞注入
  `armBlock({offsetMs, durationMs})` + `waitBlock()`。
  其中 `armBlock` 以“第 16 小节末拍结束（全局拍 64 拍首）”为基准，按 `offsetMs = −80/+80`
  安排一次 420 ms 的纯忙等主线程阻塞，并在 `ops/blocks` 中记录浏览器实测区间。
- `frames` 是每次 React 提交后 `useLayoutEffect` 记录的“实际呈现帧”：时刻、拍号、版本、
  高亮小节 DOM、`#status` 的 data 属性与该小节真实渲染音高，用于逐帧核对。

---

## 3. 反复段核对区（本次新增）

代码位于 `src/review.ts`（框架无关的 `ReviewStore` 单例与演奏顺序/驻留统计）与
`src/ReviewZone.tsx`（核对区组件）。它修复了随题旧台（附件 scene 1）的三处缺陷。

### 3.1 演奏顺序与“按次独立”的标记

- 100 个演奏位置在 `REVIEW_VISITS` 中按实际顺序固定：第 1–8 小节（第 1 遍，slot 0–7）→
  第 5–8 小节（第 2 遍，slot 8–11）→ 第 9–96 小节（slot 12–99）。两次演奏引用同一小节的
  真实音符，但是两个互相独立的演奏位置。
- 重练标记主键是 `` `${小节号}:${遍次}` ``（如第一遍第 5 小节 `5:1`、第二遍第 5 小节 `5:2`），
  存入 `localStorage`（键 `rehearsal:review-marks:v1`），浏览器重开后仍在。
  旧台按小节 id 只存一份，导致两遍第 5 小节的卡一起亮，本版不会再发生。

### 3.2 键盘落点：同步结算、rAF 合帧、Enter 永不错位

- 监听挂在核对区容器上，进入后用 roving tabindex 把**真实键盘焦点**放到当前谱卡
  （`tabIndex=0` 的卡即落点，其余 `-1`）；旧台监听挂 `window`、焦点始终留在入口按钮的问题已消除。
- 每次 `keydown` 在事件里**同步**更新逻辑落点 `reviewStore.slot` 并写一条 `ReviewOp`
  （含 `from/to/bar/pass/wall`，Enter 还记 `markedAfter`），React 渲染经
  `requestAnimationFrame` 合帧，一帧内多个键只提交一次：画面可以跳过中间落点，
  但落点与标记一条不丢。因此连续按键后按 Enter，标记落在“此前已收到的全部方向/跳转键”
  所确定的那一格，而不是画面当前停住的旧格。
- 键位：←/→ 沿演奏顺序逐格；PageUp/PageDown 跳 16 个位置；Home/End 到首/尾；
  越界一律收束在首尾（不会离开 0..99）；Enter 在当前演奏位置加/取消标记。

### 3.3 谱卡虚拟化：驻留 ≤ 24、新装 ≤ 36

- 每张卡显示真实音符（几何与主谱台一致）、纸谱小节号、遍次与该次演奏的标记；
  可见窗口为落点**前后各两张**（半径 2），靠近首尾时有几张显示几张（首项只显示 0..2 三张）。
- 调和用 LRU 驻留池（容量 `REVIEW_POOL_CAP = 16`）：当前窗口的卡保证驻留，
  离开窗口的卡先隐藏保留（`hidden` 但仍在页面中，照计驻留量），池满再淘汰最久未用者；
  淘汰后再次进入窗口按“新装”计数。实测题目完整按键脚本下：
  **驻留峰值 16（≤24）、首次完整出画后累计新装 34（≤36，限额 36 留 2 张余量）**。
- 驻留调和以 store 版本号为闸门、在渲染期幂等执行，父组件无关重渲染不会重复计数；
  验收脚本另用独立 `MutationObserver` 统计 DOM 实际装入/移除/驻留峰值，与产品侧统计逐项对账。

### 3.4 无障碍一致性

- 每张卡是 `button`，`aria-label` 为 `纸谱第 X 小节，第 N 遍，已标记重练/未标记`，
  当前落点带 `aria-current` 与 `data-current/data-bar/data-pass/data-marked`；
  验收用 Playwright 原生无障碍断言（`toHaveRole/toHaveAccessibleName/toBeFocused`）确认
  **浏览器无障碍树名称、实际焦点谱卡、store 落点指向同一次演奏**，折返与末尾回退时一起改变。

### 3.5 页面验收钩子

全局 API `window.__review`：`slot() / version() / visit(s) / window(s) / marks() /
isMarked(s) / ops() / stats() / resetMarks() / resetStats() / flush()`；
`stats()` 返回 `{ mounts, peakResident, currentResident, mountLog }`。
DOM 锚点：`#review-open / #review-close / #review-zone[data-open] / #review-cursor
[data-slot/data-bar/data-pass/data-marked/data-version] / #review-cards .rv-card
[data-slot/data-bar/data-pass/data-current/data-marked][hidden]`。

---

## 4. 自动化验证（本题验收方式）

### 4.1 排练时钟全时序验收（基线）

`scripts/verify.mjs` 是零业务依赖的 Playwright 验收脚本（优先用项目内 `playwright`，
找不到时回退到任务镜像预装的 `/opt/node-22/lib/node_modules/playwright` 与
`~/.cache/ms-playwright/chromium-1255`）。它以 **800×680 视口 + CDP `CPUThrottlingRate=4`**
启动 Chromium，完整执行题目规定的时序并做独立参考时序器比对：

```bash
npm run build          # 先构建发布版
npm run verify         # 默认 http://127.0.0.1:4173/ ；不可达时脚本自动拉起 vite preview 并在结束后关闭
# 也可指定已运行的站点：APP_URL=http://127.0.0.1:4173/ npm run verify
```

脚本覆盖 4 个场景、共 76 项断言，全部通过时退出码 0，并写出：

- `verification/report.json`：每项断言、浏览器记录的 ops/records/frames/blocks/stats
  指标与独立参考时序比对结果；
- `verification/artifacts/*.png`：两种阻塞恢复瞬间、两段终态（切 B+定位 70+160+暂停）、
  28 拍窗口、B 谱第 70 小节的截图；
- `verification/verify-run-*.log`：历次运行控制台日志。

场景与题目脚本一一对应：

1. **main-before / main-after（各跑一遍完整主时序）**：第 16 小节 @240 起拍 →
   约 650 ms 暂停 → 约 320 ms 恢复 → 约 160 ms 改 400 →
   分别在第 16 小节末拍按排练时间应结束前约 80 ms / 后约 80 ms 注入 420 ms 阻塞
   → 恢复后立即打开核对单并核对谱组（第 2 组 17–32）、拍点、核对单 120 ms 可达性
   → 演奏中切 B → 定位 70 → 约 140 ms 改 160 → 约 610 ms 暂停 → 完整记录核对。
2. **window28**：从第 16 小节首拍持续到第 28 个拍首（第 22 小节第 4 拍）即暂停，
   核对最近 24 拍恰为 `#5 第17小节第1拍 +960 ms` … `#28 第22小节第4拍 +6480 ms`，
   相邻间隔 240 ms、序号连续。
3. **static-scores**：A/B 两版 × 6 个谱组（1–16/17–32/…/81–96）共 192 个小节的
   DOM 音符与 JSON 谱源逐音一致；专项确认 B 第 1 小节首音 `9`、第 70 小节首音 `0`。

### 最近一次实测结果（本容器内真实执行）

连续多次 `npm run verify` 均为 **76/76 通过、退出码 0**
（见 `verification/verify-run-final2.log`、`verify-run-final3.log` 与
`verification/report-canonical.json`、`report.json`）。代表性指标（4× CPU 降速）：

| 指标 | 阻塞在末拍结束前 80ms | 阻塞在末拍结束后 80ms | 判据 |
| --- | --- | --- | --- |
| 阻塞起点相对排定结束的误差 | ≤ 0.3 ms | ≤ 2.2 ms（多次运行 ≤1 ms） | 实际区间以浏览器记录为准 |
| 实测阻塞时长 | 420.1 ms | 420.0 ms | 420 ms |
| 解除后首个正确拍点帧延迟 | 10.2–19.3 ms | 6.0–7.1 ms | ≤ 120 ms |
| 核对单出现解除时最新一拍 | 13.8–22.9 ms | 6.4–7.1 ms | ≤ 120 ms |
| 平稳段高亮相对拍首偏差 | 所有平稳拍均未提前高亮；最小延迟约 +4.9 ms，最大延后 +43.9 ms | 最小延迟约 +5.8 ms，最大延后 +18.2 ms | 提前 ≤20 / 延后 ≤100 ms |
| 拍首时间 vs 独立参考时序器 | 最大误差 **0 ms** | 最大误差 **0 ms** | ≤ 20 ms |
| 回调执行 / 预算 `2N+8`（主场景 N=11） | 跟拍链 9、页面全部定时/RAF 增量 10 / 30 | 9 / 10 / 30 | ≤ 2N+8 |
| 28 拍窗口（N=28） | — | 跟拍链 27、全部增量 27 / 预算 64 | ≤ 2N+8 |

两个阻塞变体中，恢复时引擎/画面均直接指向**阻塞解除瞬间实际正在演奏的拍**
（前阻塞变体为第 17 小节第 1 拍，后阻塞变体为第 17 小节第 2 拍，随实际操作时刻变化，
脚本用独立时序器按浏览器记录的 op/block 时间逐次推算），恢复后没有任何帧回补更早的拍；
`漏画` 标签正确落在阻塞区间内开始的拍首行上。主时序终态截图显示：B 谱第 70 小节首音
为更正后的 `0`，定位行 `#7 第70小节·第1拍 +1909ms 主动定位` 保留在完整清单中，
其前 6 条定位前记录（含起点与漏画行）全部保留，定位越过的 17–69 小节无任何补录。

复现实验脚本本身也可作为交班后的回归入口；在没有预装 Playwright 浏览器的机器上：

```bash
npm ci                      # 会安装 devDependencies 中的 playwright@1.65.1
npx playwright install chromium
npm run build && npm run verify
# 若只想用系统 Chromium，可在 scripts/verify.mjs 的 launch 中指定 executablePath，
# 或设置 PLAYWRIGHT_BROWSERS_PATH 指向已有 ms-playwright 缓存。
```

### 4.2 反复段核对区双节奏验收（本次新增）

`scripts/verify-review.mjs` 用同样的 **800×680 + 4× CPU 降速** Chromium，从空白标记开始，
把题目固定按键脚本（4×右键 Enter → 4×右键 Enter → Home 4×右键 Enter → Home 12×右键 →
3×PageDown → PageUp PageDown → Home → End 左键 Enter → Home，共 52 键、4 次 Enter）
以两种节奏各真实跑一遍，并额外做一次 4ms 极限连发压力场景：

```bash
npm run build && npm run verify-review
```

- **paced（等画面更新再操作）**：每个 CDP 真实按键后等逻辑落点、DOM 当前卡、焦点与提交版本
  全部稳定再按下一键，逐键核对每次 Enter 当场的小节/遍次/标记/音符。
- **burst（每隔 20ms 送一次真实按键）**：52 个 CDP 按键以约 20ms 间隔顺序发出、不等画面，
  最后统一等待；与 paced 走完全相同的落点路径与 Enter 归属。
- **stress-4ms（压力/合帧）**：先用真实 CDP 按键以 4ms 连发 20 个右键验证快速真实输入下
  落点精确；再在页面内**同一同步任务**派发 10 个 keydown——任务未结束 rAF 无法执行，
  因而确定性地只产生一次渲染，直接验证“逻辑落点即时前进 10 格、画面只合帧渲染一次、
  合帧后 Enter 与 End 长跳后 Enter 仍标记在正确演奏位置”。

核对内容：逐键落点（含越界收束、PageDown 三连 12→28→44→60、折返 60→44→60、
末尾 End→左键→Enter 落 95:1）、4 次 Enter 归属依次为
`5:1 标记 → 5:2 标记 → 5:1 取消 → 95:1 标记`、无障碍名称/焦点/落点三方一致、
120ms 出画时限、驻留 ≤24 与新装 ≤36（独立 MutationObserver 与 store 双路对账）、
以及**同 profile 重开新页面后只剩 `5:2` 与 `95:1` 两个标记**。报告写入
`verification/report-review.json`，终态截图在 `verification/artifacts/review-{paced,burst}-final.png`。

### 最近一次实测结果（本容器内真实执行）

- 时钟基线 `npm run verify`：**76/76 通过、退出码 0**（`verification/report.json`）。
- 核对区 `npm run verify-review`：**86/86 通过、退出码 0**（`verification/report-review.json`）。
  代表性实测指标（4× CPU 降速；连续 5 轮复跑无抖动）：

| 指标 | paced | burst（20ms） | 判据 |
| --- | --- | --- | --- |
| 驻留谱卡峰值（含隐藏保留） | 16 | 16 | ≤ 24 |
| 首次完整出画后累计新装 | 34 | 34 | ≤ 36 |
| 最后按键到正确出画延迟 | 10.0 ms | 12.5 ms | ≤ 120 ms |
| 52 键落点路径与 4 次 Enter 归属 | 与参考器逐键一致 | 与 paced 完全相同 | 两节奏必须一致 |
| 重开后标记 | 仅 `5:2`、`95:1` | 仅 `5:2`、`95:1` | 两遍第 5 小节独立 |
| 压力合帧（同步 10 键 / 真实 4ms×20） | — | 10 键只渲染 1 次、落点前进 10 格；20 键落点全对 | 跳帧不丢键 |

---

## 5. 目录结构

```
.
├── Dockerfile              # 一键镜像（node 构建 + nginx 静态托管）
├── docker-compose.yml      # docker compose up --build → :8080
├── docker/nginx.conf       # 静态站点配置（相对 base / gzip / 缓存 / 回退）
├── index.html
├── package.json / package-lock.json
├── tsconfig.json / vite.config.ts
├── public/scores/A-frozen.json, B-frozen.json   # 题目谱源（原样复制）
├── src/
│   ├── main.tsx            # 挂载 + 安装 window.__rehearsal / window.__review
│   ├── App.tsx             # 控制台、谱组、拍点、核对单、反复段核对区、逐帧记录
│   ├── engine.ts           # 排练时钟/线段时序/记录/调度链/阻塞注入钩子
│   ├── review.ts           # 核对区演奏顺序/落点/标记持久化/LRU 驻留统计/验收 API
│   ├── ReviewZone.tsx      # 核对区：roving 焦点、rAF 合帧、虚拟化谱卡、无障碍名称
│   ├── style.css           # 谱面几何与全部 UI 样式
│   └── vite-env.d.ts
├── scripts/
│   ├── verify.mjs          # 76 项断言的排练时钟全时序验收
│   └── verify-review.mjs   # 86 项断言的核对区双节奏 + 压力合帧验收
├── dist/                   # 已构建发布版（npm run build 可重建）
└── verification/           # report.json、report-review.json、report-canonical.json、截图
```

## 6. 交班重建清单

1. 拿到本包后在根目录执行 `npm ci`（Node ≥ 20；本任务镜像为 Node 22.14）。
2. `npm run build` 重建 `dist/`；可用 `npm run preview` 本地核验，或
   `docker compose up --build -d` 一键发布到 `http://localhost:8080`，
   也可把 `dist/` 原样上传任意静态站点（支持子路径）。
3. 回归验收（需 Chromium；任务镜像已自带 Playwright 与浏览器缓存，脚本会自动回退全局安装）：
   - `npm run verify`：看 `verification/report.json` 中 `failedChecks === 0`（76 项）；
   - `npm run verify-review`：看 `verification/report-review.json` 中 `failedChecks === 0`（86 项）。
   两套都为 0 即达标。无测试账号/登录，纯前端静态应用。
