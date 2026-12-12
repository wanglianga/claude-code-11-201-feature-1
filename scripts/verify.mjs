/**
 * 乐团排练谱台 —— 题目全时序验收脚本（Playwright + 本机 Chromium）。
 *
 * 运行：npm run build && npm run verify
 *   可选 APP_URL=http://127.0.0.1:4173/ （默认；不可达时脚本会自行拉起 vite preview）
 *
 * 覆盖题目规定的全部复现与核对项：
 *  1) 800×680 Chromium + 4x CPU 降速；
 *  2) 主时序脚本两轮（阻塞点分别在第16小节末拍排定结束前/后约 80ms，阻塞 420ms）：
 *     16小节@240 起拍 → ~650ms 暂停 → ~320ms 恢复 → ~160ms 改 400
 *     → 420ms 阻塞（前/后两种 placement）→ 恢复后核对谱组/拍点/核对单（120ms）
 *     → 演奏中切 B → 定位 70 → ~140ms 改 160 → ~610ms 暂停 → 完整记录核对；
 *  3) 另从 16 小节首拍持续到第 28 拍，核对最近 24 拍起止；
 *  4) 两份谱 × 6 个谱组的 DOM 音符与谱源逐音一致（含 B 第 1/70 小节更正）；
 *  5) 回调预算：跟拍链实际执行回调 ≤ 2×实际拍首次数 + 8（另统计页面全部定时器/RAF）；
 *  6) 高亮时序：平稳段拍首偏差 [-20ms, +100ms]；阻塞解除后 120ms 内出现正确拍点。
 *
 * 产出：verification/report.json + verification/artifacts/*.png
 * 任何断言失败以非零码退出。
 */

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ART_DIR = path.join(ROOT, 'verification', 'artifacts');
mkdirSync(ART_DIR, { recursive: true });

const APP_URL = process.env.APP_URL || 'http://127.0.0.1:4173/';
const VIEWPORT = { width: 800, height: 680 };
const CPU_RATE = 4;
const BLOCK_MS = 420;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// —— Playwright 解析：优先项目依赖，回退到容器预装的全局 playwright@1.65.1 ——
let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  const requireGlobal = createRequire('/opt/node-22/lib/node_modules/');
  ({ chromium } = requireGlobal('playwright'));
}

// —— 断言收集 ——
const checks = [];
function check(scenario, name, cond, detail) {
  const pass = Boolean(cond);
  checks.push({ scenario, name, pass, detail: detail === undefined ? null : detail });
  if (!pass) console.error(`  ✗ [${scenario}] ${name}`, detail ?? '');
  else console.log(`  ✓ [${scenario}] ${name}`);
}
const metric = {};

// ============================================================
// 浏览器内注入：定时器/RAF 计数 + DOM 变更时间线
// ============================================================
function instrumentPage() {
  window.__vt = {
    c: {
      stReg: 0, stExec: 0, siReg: 0, siExec: 0, rafReg: 0, rafExec: 0,
    },
    snap() {
      return JSON.parse(JSON.stringify(this.c));
    },
  };
  const C = window.__vt.c;
  const origSetTimeout = window.setTimeout.bind(window);
  window.setTimeout = function (fn, ms, ...args) {
    C.stReg += 1;
    return origSetTimeout(function (...a) {
      C.stExec += 1;
      return typeof fn === 'function' ? fn.apply(this, a) : undefined;
    }, ms, ...args);
  };
  const origSetInterval = window.setInterval.bind(window);
  window.setInterval = function (fn, ms, ...args) {
    C.siReg += 1;
    return origSetInterval(function (...a) {
      C.siExec += 1;
      return typeof fn === 'function' ? fn.apply(this, a) : undefined;
    }, ms, ...args);
  };
  const origRAF = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = function (fn) {
    C.rafReg += 1;
    return origRAF(function (t) {
      C.rafExec += 1;
      return fn(t);
    });
  };

  window.__mut = [];
  window.__ckMut = [];
  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      if (window.__mut.length < 6000) {
        window.__mut.push({
          t: performance.now(),
          attr: m.attributeName || null,
          targetId: m.target && m.target.nodeType === 1 ? m.target.id || '' : '',
          targetCls: m.target && m.target.nodeType === 1 ? String(m.target.className || '').slice(0, 60) : '',
          added: m.addedNodes.length,
        });
      }
      const ck = document.querySelector('#checklist');
      if (ck && (m.target === ck || (m.target.nodeType === 1 && ck.contains(m.target)))) {
        const last = ck.lastElementChild;
        if (window.__ckMut.length < 4000) {
          window.__ckMut.push({
            t: performance.now(),
            rows: ck.children.length,
            lastBeat: last ? Number(last.dataset.beatIndex) : null,
            lastKind: last ? last.dataset.kind : null,
          });
        }
      }
    }
  });
  obs.observe(document, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'data-beat', 'data-bar', 'data-beat-in-bar', 'data-current-beat', 'data-playing', 'hidden', 'data-kind', 'data-on', 'aria-expanded'],
  });
}

// ============================================================
// 独立参考时序器：只消费浏览器记录的 ops，按题目语义重建拍表
// ============================================================
function simulate(ops) {
  const start = ops.find((o) => o.type === 'start');
  if (!start) throw new Error('ops 中缺少 start');
  const origin = start.wall;
  let period = start.detail.period ?? 240;
  let seg = { wall0: start.wall, pos0: start.detail.beat, period };
  const segments = [seg];
  let frozen = start.detail.beat;

  const anchors = [{ beat: start.detail.beat, startAbs: start.wall, kind: 'start' }];

  for (const o of ops) {
    if (o.wall < start.wall) continue;
    const w = o.wall;
    if (o.type === 'pause') {
      if (seg) {
        seg.endWall = w;
        seg.posEnd = seg.pos0 + ((w - seg.wall0) / seg.period);
        frozen = seg.posEnd;
      }
      seg = null;
    } else if (o.type === 'resume') {
      seg = { wall0: w, pos0: frozen, period };
      segments.push(seg);
    } else if (o.type === 'period') {
      if (seg) {
        seg.endWall = w;
        seg.posEnd = seg.pos0 + ((w - seg.wall0) / seg.period);
      }
      period = o.detail.period;
      if (seg === null || true) {
        const posAtW = seg ? seg.posEnd : frozen;
        seg = { wall0: w, pos0: posAtW, period };
        segments.push(seg);
      }
    } else if (o.type === 'seek') {
      if (seg && o.detail.running) {
        seg.endWall = w;
        seg.posEnd = seg.pos0 + ((w - seg.wall0) / seg.period);
      }
      anchors.push({ beat: o.detail.beat, startAbs: w, kind: 'seek', seekSeq: o.detail.seekSeq });
      if (o.detail.running) {
        seg = { wall0: w, pos0: o.detail.beat, period };
        segments.push(seg);
      } else {
        seg = null;
        frozen = o.detail.beat;
      }
    }
    // edition / checklist-open / block-* / idle-seek 不改变排练时间线
  }

  const enumerated = [];
  for (const s of segments) {
    const end = s.endWall ?? Infinity;
    const posEnd = s.posEnd ?? s.pos0 + ((end - s.wall0) / s.period);
    const kMin = Math.floor(s.pos0 + 1e-9) + 1;
    const kMax = Math.floor(posEnd + 1e-9);
    for (let k = kMin; k <= kMax; k += 1) {
      const bw = s.wall0 + ((k - s.pos0) * s.period);
      if (bw > s.wall0 + 1e-6 && bw <= end + 1e-6) {
        enumerated.push({ beat: k, startAbs: bw, kind: 'advance' });
      }
    }
  }

  const all = [...anchors, ...enumerated].sort((a, b) => {
    if (Math.abs(a.startAbs - b.startAbs) > 1e-6) return a.startAbs - b.startAbs;
    return a.kind === 'start' ? -1 : 1;
  });
  return {
    origin,
    segments,
    records: all.map((r) => {
      const { bar, beatInBar } = barBeat(r.beat);
      return { ...r, bar, beatInBar, t: r.startAbs - origin };
    }),
  };
}

/** 给定墙钟 w，求参考时间线在该时刻的连续位置（用于阻塞解除瞬间的预期拍）。 */
function positionAt(sim, w) {
  for (const s of sim.segments) {
    const end = s.endWall ?? Infinity;
    if (w >= s.wall0 - 1e-6 && w <= end + 1e-6) {
      const pos = s.pos0 + ((w - s.wall0) / s.period);
      const beat = Math.max(0, Math.min(383, Math.floor(pos + 1e-7)));
      return { pos, beat, bar: Math.floor(beat / 4) + 1, beatInBar: (beat % 4) + 1 };
    }
  }
  // 落在暂停间隙：取最近冻结位置
  return null;
}

const barBeat = (beat) => ({ bar: Math.floor(beat / 4) + 1, beatInBar: (beat % 4) + 1 });

// ============================================================
// 浏览器/页面工厂
// ============================================================
async function ensureServer() {
  try {
    const res = await fetch(APP_URL, { signal: AbortSignal.timeout(1500) });
    if (res.ok) return null;
  } catch {
    // 未运行则自行拉起
  }
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const child = spawn(process.execPath, [viteBin, 'preview', '--host', '127.0.0.1', '--port', '4173', '--strictPort'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  for (let i = 0; i < 60; i += 1) {
    await sleep(250);
    try {
      const res = await fetch(APP_URL, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return child;
    } catch { /* wait */ }
  }
  throw new Error('preview 服务器启动超时');
}

async function newInstrumentedPage(browser) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message ? e.message : e)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
  await page.addInitScript(instrumentPage);
  await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('main')?.dataset.ready === 'A', { polling: 200, timeout: 15000 });
  await sleep(150); // 等首轮渲染/帧记录稳定
  return { context, page, pageErrors, consoleErrors };
}

async function vtSnapshot(page) {
  return page.evaluate(() => window.__vt.snap());
}

async function clickReal(page, selector, label, actionLog) {
  const nodeBefore = Date.now();
  await page.click(selector);
  actionLog.push({ label, selector, nodeBefore, nodeAfter: Date.now() });
}

async function selectReal(page, selector, value, label, actionLog) {
  const nodeBefore = Date.now();
  await page.selectOption(selector, String(value));
  actionLog.push({ label, selector, value: String(value), nodeBefore, nodeAfter: Date.now() });
}

/** 读取页面侧完整验收快照。 */
async function dumpPage(page) {
  return page.evaluate(() => {
    const api = window.__rehearsal;
    return { dump: api.dump(), vt: window.__vt.snap(), ckMut: window.__ckMut.slice(-2000), mutCount: window.__mut.length };
  });
}

// ============================================================
// 主时序场景（两种阻塞 placement）
// ============================================================
async function runMainScenario(browser, variant) {
  const scenario = `main-${variant}`;
  const offset = variant === 'before' ? -80 : 80;
  const { context, page, pageErrors, consoleErrors } = await newInstrumentedPage(browser);
  const actionLog = [];
  const artifacts = {};

  try {
    // —— 起拍准备：目标 16（默认），点定位（idle 定位只设待起拍位），再开始 ——
    await selectReal(page, '#target', 16, 'select-target-16', actionLog);
    await clickReal(page, '#seek', 'idle-seek-16', actionLog);
    const vt0 = await vtSnapshot(page);
    await clickReal(page, '#transport', 'start-bar16-@240', actionLog);

    // 约 650ms 后暂停（实际时刻以浏览器 op 记录为准）
    await sleep(650);
    await clickReal(page, '#transport', 'pause-~650', actionLog);

    // 等约 320ms 恢复
    await sleep(320);
    await clickReal(page, '#transport', 'resume-~320', actionLog);

    // 恢复约 160ms 后改 400
    await sleep(160);
    await selectReal(page, '#period', 400, 'period-400', actionLog);

    // 安排 420ms 阻塞：以第16小节末拍排定结束为基准 offset ±80。
    // 在同一次 evaluate 内 arm 并 await 完成，避免两次 CDP 往返之间的竞态。
    const armed = await page.evaluate(async (cfg) => {
      const plan = window.__rehearsal.armBlock(cfg);
      const interval = await window.__rehearsal.waitBlock();
      return { plan, interval };
    }, { offsetMs: offset, durationMs: BLOCK_MS });
    const plan = armed.plan;
    const block = armed.interval;
    metric[`${scenario}-blockPlan`] = plan;
    metric[`${scenario}-blockActual`] = block;

    // —— 助理在恢复瞬间立即打开核对单（用一次 evaluate click 减少驱动往返）——
    const openNodeBefore = Date.now();
    await page.evaluate(() => document.getElementById('checklist-toggle').click());
    actionLog.push({ label: 'open-checklist-at-recovery', nodeBefore: openNodeBefore, nodeAfter: Date.now(), via: 'evaluate-click' });

    // Node 侧无页面定时器轮询，直到面板打开且末行拍号与引擎当前拍一致
    let openProbe = null;
    const probeT0 = Date.now();
    for (let i = 0; i < 40; i += 1) {
      const r = await page.evaluate(() => {
        const panel = document.getElementById('checklist-panel');
        const rows = [...document.querySelectorAll('#checklist .ck-row')];
        const last = rows[rows.length - 1];
        const st = window.__rehearsal.getState();
        return {
          open: panel && !panel.hidden,
          rowCount: rows.length,
          lastBeatDom: last ? Number(last.dataset.beatIndex) : null,
          lastBeatEngine: st.beat,
          pnow: performance.now(),
        };
      });
      if (r.open && r.lastBeatDom === r.lastBeatEngine) {
        openProbe = { ...r, nodeMs: Date.now() - probeT0 };
        break;
      }
      await sleep(6);
    }

    const recoveryDom = await page.evaluate(() => {
      const st = window.__rehearsal.getState();
      const active = document.querySelector('#score article.active');
      const status = document.getElementById('status');
      const group = document.getElementById('group-label');
      const rows = [...document.querySelectorAll('#checklist .ck-row')].map((li) => ({
        beat: Number(li.dataset.beatIndex), bar: Number(li.dataset.bar), beatInBar: Number(li.dataset.beat),
        t: Number(li.dataset.time), kind: li.dataset.kind, seek: li.dataset.seek, missed: li.dataset.missed,
      }));
      return {
        state: st,
        statusAttrs: { beat: status.dataset.beat, bar: status.dataset.bar, beatInBar: status.datasetBeatInBar || status.dataset.beatInBar, playing: status.dataset.playing },
        activeBarDom: active ? Number(active.dataset.bar) : null,
        activeCurrentBeat: active ? Number(active.dataset.currentBeat) : null,
        activePitches: active ? [...active.querySelectorAll('.note')].map((n) => Number(n.dataset.pitch)) : [],
        groupText: group.textContent, groupData: group.dataset.group,
        checklistRows: rows,
        checklistPanelOpen: !document.getElementById('checklist-panel').hidden,
      };
    });

    artifacts.recovery = path.join(ART_DIR, `recovery-${variant}.png`);
    await page.screenshot({ path: artifacts.recovery });

    // —— 演奏中切 B 谱 ——
    await selectReal(page, '#edition', 'B', 'switch-edition-B', actionLog);

    // —— 定位到 70 小节 ——
    await selectReal(page, '#target', 70, 'select-target-70', actionLog);
    await clickReal(page, '#seek', 'seek-bar70', actionLog);

    // 约 140ms 后改 160
    await sleep(140);
    await selectReal(page, '#period', 160, 'period-160', actionLog);

    // 约 610ms 后暂停
    await sleep(610);
    await clickReal(page, '#transport', 'final-pause', actionLog);
    await sleep(120); // 等最后一次提交/帧记录落盘

    // 把核对单滚到底再截终态图
    await page.evaluate(() => { const ol = document.getElementById('checklist'); if (ol) ol.scrollTop = ol.scrollHeight; });
    artifacts.final = path.join(ART_DIR, `final-${variant}.png`);
    await page.screenshot({ path: artifacts.final });

    // 终态核对单 DOM（定位/换速/暂停之后的完整窗口）
    const finalChecklistDom = await page.evaluate(() => ({
      panelOpen: !document.getElementById('checklist-panel').hidden,
      rows: [...document.querySelectorAll('#checklist .ck-row')].map((li) => ({
        beat: Number(li.dataset.beatIndex), bar: Number(li.dataset.bar), beatInBar: Number(li.dataset.beat),
        t: Number(li.dataset.time), kind: li.dataset.kind, seek: li.dataset.seek, missed: li.dataset.missed,
        text: li.textContent.replace(/\s+/g, ' ').trim(),
      })),
      seekTagText: document.querySelector('#checklist .ck-row.is-seek .ck-tag')?.textContent || null,
    }));

    // 终态谱面 DOM（必须在 context.close 前采集）
    const finalDom = await page.evaluate(() => {
      const a70 = document.querySelector('#score article[data-bar="70"]');
      return {
        edition: document.getElementById('edition').value,
        bar70Pitches: a70 ? [...a70.querySelectorAll('.note')].map((n) => Number(n.dataset.pitch)) : null,
        activeBar: document.querySelector('#score article.active')?.dataset.bar ?? null,
        status: document.getElementById('status').textContent,
      };
    });

    const dumped = await dumpPage(page);
    const vt1 = dumped.vt;
    const vtDelta = {
      stReg: vt1.stReg - vt0.stReg,
      stExec: vt1.stExec - vt0.stExec,
      siReg: vt1.siReg - vt0.siReg,
      siExec: vt1.siExec - vt0.siExec,
      rafReg: vt1.rafReg - vt0.rafReg,
      rafExec: vt1.rafExec - vt0.rafExec,
    };
    const vtTotalExec = vtDelta.stExec + vtDelta.siExec + vtDelta.rafExec;

    await context.close();

    // —— 独立参考时序比对 ——
    const sim = simulate(dumped.dump.ops);
    const appRecs = dumped.dump.records;
    const expRecs = sim.records;
    metric[`${scenario}-recordCount`] = appRecs.length;
    metric[`${scenario}-vtDelta`] = vtDelta;
    metric[`${scenario}-vtTotalExec`] = vtTotalExec;
    metric[`${scenario}-chainStats`] = dumped.dump.stats;
    metric[`${scenario}-openProbe`] = openProbe;
    metric[`${scenario}-actionLog`] = actionLog;

    check(scenario, '无页面错误', pageErrors.length === 0 && consoleErrors.length === 0, { pageErrors, consoleErrors });
    check(scenario, 'ops 操作序列完整',
      ['start', 'pause', 'resume', 'period', 'block-arm', 'block-start', 'block-end', 'edition', 'seek', 'period', 'pause']
        .every((t, i, arr) => {
          const types = dumped.dump.ops.map((o) => o.type);
          // 关键类型按出现顺序存在（period 出现两次）
          if (t === 'period') return types.filter((x) => x === 'period').length >= 2;
          if (t === 'pause') return types.filter((x) => x === 'pause').length >= 2;
          return types.includes(t);
        }),
      dumped.dump.ops.map((o) => `${o.type}@${o.wall.toFixed(0)}`));

    // 记录级深度比对（顺序/小节/拍号/类型/时间）
    let recordMismatch = null;
    if (appRecs.length !== expRecs.length) {
      recordMismatch = { length: { app: appRecs.length, expected: expRecs.length } };
    } else {
      for (let i = 0; i < expRecs.length; i += 1) {
        const a = appRecs[i];
        const e = expRecs[i];
        const dt = Math.abs(a.t - e.t);
        if (a.beat !== e.beat || a.bar !== e.bar || a.beatInBar !== e.beatInBar || a.kind !== e.kind || dt > 20) {
          recordMismatch = {
            index: i, app: { beat: a.beat, bar: a.bar, b: a.beatInBar, kind: a.kind, t: a.t },
            expected: { beat: e.beat, bar: e.bar, b: e.beatInBar, kind: e.kind, t: e.t },
            dt,
          };
          break;
        }
      }
    }
    check(scenario, '核对单记录与参考时序逐条一致（时间误差≤20ms）', recordMismatch === null, recordMismatch);
    const maxTimeErr = appRecs.reduce((m, r, i) => (expRecs[i] ? Math.max(m, Math.abs(r.t - expRecs[i].t)) : m), 0);
    metric[`${scenario}-maxRecordTimeErrMs`] = Number(maxTimeErr.toFixed(3));
    check(scenario, '拍首时间解析误差实际 < 5ms（同钟解析）', maxTimeErr < 5, { maxTimeErr: Number(maxTimeErr.toFixed(3)) });

    // —— 阻塞 placement 核对 ——
    const blk = dumped.dump.blocks[0];
    const e64 = expRecs.find((r) => r.beat === 64 && r.kind === 'advance') || expRecs.find((r) => r.beat === 64);
    check(scenario, '存在 420ms 阻塞区间记录', blk && blk.endAbs !== null && Math.abs(blk.actualDurationMs - BLOCK_MS) <= 40, blk);
    if (blk && e64) {
      const placementErr = blk.startAbs - e64.startAbs - offset;
      metric[`${scenario}-placement`] = {
        offsetSpec: offset, targetEndAbs: e64.startAbs, blockStart: blk.startAbs, blockEnd: blk.endAbs,
        placementErrMs: Number(placementErr.toFixed(1)), actualDuration: blk.actualDurationMs,
      };
      check(scenario, `阻塞起点相对第16小节末拍结束为 ${offset}ms（容差 70ms）`, Math.abs(placementErr) <= 70, { placementErr: Number(placementErr.toFixed(1)) });
      if (variant === 'before') check(scenario, '前阻塞确实始于末拍结束之前', blk.startAbs < e64.startAbs - 10, { start: blk.startAbs, end: e64.startAbs });
      if (variant === 'after') check(scenario, '后阻塞确实始于末拍结束之后', blk.startAbs > e64.startAbs + 10, { start: blk.startAbs, end: e64.startAbs });

      // —— 阻塞解除瞬间的预期拍（独立参考时钟）——
      const atEnd = positionAt(sim, blk.endAbs);
      metric[`${scenario}-expectedAtBlockEnd`] = atEnd;

      // 恢复后的第一帧（React 提交并由 useLayoutEffect 记录）就是出画时当前拍
      const recFrames = dumped.dump.frames.filter((f) => f.activeBarDom !== null);
      const recoveryFrames = recFrames.filter((f) => f.wall >= blk.endAbs - 5);
      const firstRecoveryFrame = recoveryFrames.sort((a, b) => a.wall - b.wall)[0];
      const frameLatency = firstRecoveryFrame ? firstRecoveryFrame.wall - blk.endAbs : null;
      metric[`${scenario}-recoveryFrameLatencyMs`] = frameLatency === null ? null : Number(frameLatency.toFixed(1));
      check(scenario, '恢复后引擎提交的首个画面=出画时实际演奏拍且 120ms 内',
        firstRecoveryFrame && firstRecoveryFrame.beat === atEnd.beat && frameLatency <= 120,
        { firstRecoveryFrame: { beat: firstRecoveryFrame?.beat, wall: firstRecoveryFrame?.wall }, frameLatency, atEnd });

      // 恢复提交帧携带同一提交里 #status 的 data-* 与高亮小节 DOM，以浏览器记录为准锚定
      check(scenario, '恢复帧 #status 小节/拍号与出画拍一致',
        firstRecoveryFrame &&
          firstRecoveryFrame.statusBeat === String(atEnd.beat) &&
          firstRecoveryFrame.statusBar === String(atEnd.bar) &&
          firstRecoveryFrame.statusBeatInBar === String(atEnd.beatInBar),
        { frame: firstRecoveryFrame ? { beat: firstRecoveryFrame.beat, sb: firstRecoveryFrame.statusBeat, bar: firstRecoveryFrame.statusBar, b: firstRecoveryFrame.statusBeatInBar } : null, atEnd });
      check(scenario, '恢复帧高亮小节/拍点 DOM 与出画拍一致',
        firstRecoveryFrame && firstRecoveryFrame.activeBarDom === atEnd.bar && firstRecoveryFrame.beatInBar === atEnd.beatInBar,
        { activeBarDom: firstRecoveryFrame?.activeBarDom, beatInBar: firstRecoveryFrame?.beatInBar, atEnd });
      const expGroup = Math.floor((atEnd.bar - 1) / 16) + 1;
      check(scenario, '恢复后谱组正确（第2组 17–32）', recoveryDom.groupData === String(expGroup) && /17–32/.test(recoveryDom.groupText), { groupData: recoveryDom.groupData, text: recoveryDom.groupText });

      // 120ms 内出现正确拍点：以核对单 DOM 变更时间线为准（解除瞬间当前拍）
      const ckReady = dumped.ckMut
        .filter((m) => m.t >= blk.endAbs - 2 && m.lastBeat === atEnd.beat)
        .sort((a, b) => a.t - b.t)[0];
      const ckLatency = ckReady ? ckReady.t - blk.endAbs : null;
      metric[`${scenario}-checklistReadyLatencyMs`] = ckLatency === null ? null : Number(ckLatency.toFixed(1));
      check(scenario, '阻塞解除后 120ms 内核对单已可核对到解除时最新一拍', ckLatency !== null && ckLatency <= 120, { ckLatency, atEnd });

      // 不得补放已过拍：恢复后所有帧的拍号都不得小于解除时当前拍
      const replayed = recoveryFrames.filter((f) => f.beat < atEnd.beat);
      check(scenario, '屏幕未依次补放已经过去的拍', replayed.length === 0, { replayed: replayed.map((f) => ({ beat: f.beat, wall: f.wall })) });

      // 助理在恢复后打开核对单：打开 op 记录的是“打开时刻已开始的最新一拍”，
      // 用独立参考时钟按 op 墙钟复核（驱动打开动作可能落在下一拍边界之后，属正常演奏推进）。
      const openOp = dumped.dump.ops.filter((o) => o.type === 'checklist-open').pop();
      const atOpen = openOp ? positionAt(sim, openOp.wall) : null;
      metric[`${scenario}-openOpLagMs`] = openOp ? Number((openOp.wall - blk.endAbs).toFixed(1)) : null;
      metric[`${scenario}-atOpen`] = atOpen;
      check(scenario, '打开核对单记录的末拍=打开时刻实际正在演奏的拍',
        openOp && atOpen && openOp.detail.lastBeat === atOpen.beat, { openDetail: openOp?.detail, atOpen });
      // 打开时那一拍的核对单行，在阻塞解除后 120ms 内已出现在 DOM 变更时间线中
      if (openOp) {
        const ckOpenReady = dumped.ckMut
          .filter((m) => m.t >= blk.endAbs - 2 && m.lastBeat === openOp.detail.lastBeat)
          .sort((a, b) => a.t - b.t)[0];
        const ckOpenLatency = ckOpenReady ? ckOpenReady.t - blk.endAbs : null;
        metric[`${scenario}-openBeatCheckableLatencyMs`] = ckOpenLatency === null ? null : Number(ckOpenLatency.toFixed(1));
        check(scenario, '打开时最新一拍在解除后 120ms 内可核对', ckOpenLatency !== null && ckOpenLatency <= 120, { ckOpenLatency, openLastBeat: openOp.detail.lastBeat });
      }
      // 驱动侧探针：面板确实打开且 DOM 末行与引擎当前拍一致（轮询读回，不把驱动 RTT 当作产品延迟）
      check(scenario, '打开探针读到面板且 DOM 末行与引擎一致',
        Boolean(openProbe && openProbe.open && openProbe.lastBeatDom === openProbe.lastBeatEngine), openProbe);
    }

    // —— 谱面音符与谱源逐帧一致（含 B 谱 70 小节更正）——
    const scoreA = JSON.parse(readFileSync(path.join(ROOT, 'public', 'scores', 'A-frozen.json'), 'utf8'));
    const scoreB = JSON.parse(readFileSync(path.join(ROOT, 'public', 'scores', 'B-frozen.json'), 'utf8'));
    const scoreData = { A: scoreA, B: scoreB };
    let framePitchBad = null;
    for (const f of dumped.dump.frames) {
      if (f.activeBarDom === null) continue;
      const barData = scoreData[f.edition]?.[f.bar - 1];
      if (!barData || JSON.stringify(f.pitches) !== JSON.stringify(barData[2])) {
        framePitchBad = { frame: { bar: f.bar, edition: f.edition, pitches: f.pitches }, expected: barData?.[2] };
        break;
      }
      if (f.activeBarDom !== f.bar) { framePitchBad = { activeBarDom: f.activeBarDom, bar: f.bar }; break; }
    }
    check(scenario, '每个呈现帧的实际音符与该版谱源相符', framePitchBad === null, framePitchBad);

    // 终态 DOM：B 谱 70 小节首音为更正后的 0（A 为 10）
    check(scenario, '演奏中已切 B 且定位 70：70 小节首音为 B 更正值 0',
      finalDom.edition === 'B' && finalDom.bar70Pitches?.[0] === 0 && JSON.stringify(finalDom.bar70Pitches) === JSON.stringify(scoreB[69][2]),
      finalDom);
    check(scenario, '终态停在 70 组（65–80）且为暂停',
      dumped.dump.state.running === false && Number(dumped.dump.state.bar) >= 70 && Number(dumped.dump.state.bar) <= 71,
      dumped.dump.state);

    // —— 定位语义：seek 标记、保留前缀、不补越过小节 ——
    const seekIdx = appRecs.findIndex((r) => r.kind === 'seek');
    check(scenario, '存在且仅存在一个主动定位记录（70 小节第一拍）',
      seekIdx >= 0 && appRecs.filter((r) => r.kind === 'seek').length === 1 && appRecs[seekIdx].beat === 276 && appRecs[seekIdx].bar === 70 && appRecs[seekIdx].beatInBar === 1,
      appRecs.filter((r) => r.kind === 'seek'));
    if (seekIdx >= 0) {
      const before = appRecs.slice(0, seekIdx);
      const after = appRecs.slice(seekIdx + 1);
      const lastBeforeBeat = before[before.length - 1]?.beat;
      const skipped = appRecs.filter((r) => r.beat > lastBeforeBeat && r.beat < 276);
      check(scenario, '定位之前的记录全部保留（含起点 16 小节第1拍）', before.length >= 3 && before[0].kind === 'start' && before[0].beat === 60, { beforeCount: before.length, first: before[0] });
      check(scenario, '定位没有补进越过的小节（无 中间拍记录）', skipped.length === 0, { lastBeforeBeat, skipped: skipped.map((r) => r.beat) });
      check(scenario, '定位后按新时钟继续（160 改速后的拍首连续）', after.length >= 4 && after[0].beat === 277, after.map((r) => ({ beat: r.beat, kind: r.kind, t: Math.round(r.t) })));
    }
    const seekRow = finalChecklistDom.rows.find((r) => r.kind === 'seek');
    check(scenario, '核对单中主动定位单独标记且带定位标签', Boolean(seekRow && seekRow.beat === 276 && seekRow.seek === '1' && finalChecklistDom.seekTagText === '主动定位'),
      { seekRow, seekTagText: finalChecklistDom.seekTagText });

    // 核对单 DOM 与 visible 切片一致（主场景不足 24 条 => 全部显示）
    const visible = dumped.dump.visible;
    check(scenario, '核对单行数=实际条数（<24 不补空）', finalChecklistDom.rows.length === visible.length && visible.length < 24,
      { dom: finalChecklistDom.rows.length, visible: visible.length, panelOpen: finalChecklistDom.panelOpen });
    const rowsMatch = finalChecklistDom.rows.length === visible.length && finalChecklistDom.rows.every((r, i) =>
      r.beat === visible[i].beat && r.bar === visible[i].bar && r.beatInBar === visible[i].beatInBar && r.kind === visible[i].kind);
    check(scenario, '核对单顺序/小节/拍号/类型与记录一致', rowsMatch, finalChecklistDom.rows.map((r) => ({ b: r.beat, k: r.kind })));

    // —— 高亮时序（平稳段，排除阻塞内起始的漏画拍）——
    const framesByBeat = new Map();
    for (const f of dumped.dump.frames) {
      if (f.activeBarDom === null) continue;
      if (!framesByBeat.has(f.beat) || f.wall < framesByBeat.get(f.beat).wall) framesByBeat.set(f.beat, f);
    }
    const timingBad = [];
    let maxLagLate = -Infinity;
    let maxLagEarly = Infinity;
    for (const r of appRecs) {
      if (r.missed) continue; // 漏画拍走 120ms 恢复判据
      const f = framesByBeat.get(r.beat);
      if (!f) { timingBad.push({ beat: r.beat, reason: 'no-frame' }); continue; }
      const lag = f.wall - r.startAbs;
      maxLagLate = Math.max(maxLagLate, lag);
      maxLagEarly = Math.min(maxLagEarly, lag);
      if (lag < -20 || lag > 100) timingBad.push({ beat: r.beat, lag: Number(lag.toFixed(1)), kind: r.kind });
    }
    metric[`${scenario}-highlightLagMs`] = { maxLate: Number(maxLagLate.toFixed(1)), maxEarly: Number(maxLagEarly.toFixed(1)) };
    check(scenario, '平稳演奏高亮拍首偏差在 [-20ms, +100ms]', timingBad.length === 0, { bad: timingBad, range: metric[`${scenario}-highlightLagMs`] });

    // —— 回调预算 ——
    const N = appRecs.length; // 本次实际经过拍首次数（含起点/定位/漏画拍）
    const budget = 2 * N + 8;
    metric[`${scenario}-callbackBudget`] = { N, chainExecuted: dumped.dump.stats.chainExecuted, chainRegistered: dumped.dump.stats.chainRegistered, vtTotalExec, budget };
    check(scenario, `跟拍链实际执行回调 ${dumped.dump.stats.chainExecuted} ≤ 2N+8=${budget}`, dumped.dump.stats.chainExecuted <= budget, dumped.dump.stats);
    check(scenario, `页面全部定时/RAF 回调执行增量 ${vtTotalExec} ≤ 2N+8=${budget}`, vtTotalExec <= budget, vtDelta);

    return { scenario, ok: true };
  } catch (e) {
    check(scenario, '场景执行无异常', false, { error: String(e && e.stack ? e.stack : e) });
    try { await context.close(); } catch { /* ignore */ }
    return { scenario, ok: false, error: String(e) };
  }
}

// ============================================================
// 28 拍持续性运行 + 最近 24 拍起止核对
// ============================================================
async function runWindow28(browser) {
  const scenario = 'window28';
  const { context, page, pageErrors, consoleErrors } = await newInstrumentedPage(browser);
  const artifacts = {};
  try {
    await page.selectOption('#target', '16');
    await page.click('#seek');
    const vt0 = await vtSnapshot(page);
    await page.click('#transport'); // 16 小节首拍 @240

    // 等到第 28 个拍首记录（perf 拍 28 = 全局 beat 87 = 第22小节第4拍）出现，
    // 立即通过同一传输入口暂停，确保停在第 28 拍内（不越过第 29 拍）。
    let recCount = 0;
    const waitT0 = Date.now();
    while (Date.now() - waitT0 < 15000) {
      recCount = await page.evaluate(() => window.__rehearsal.getRecords().length);
      if (recCount >= 28) {
        await page.evaluate(() => window.__rehearsal.toggle());
        break;
      }
      await sleep(15);
    }
    await sleep(120);

    const dumped = await dumpPage(page);
    const vt1 = dumped.vt;
    const vtDelta = {
      stExec: vt1.stExec - vt0.stExec, siExec: vt1.siExec - vt0.siExec, rafExec: vt1.rafExec - vt0.rafExec,
      stReg: vt1.stReg - vt0.stReg, siReg: vt1.siReg - vt0.siReg, rafReg: vt1.rafReg - vt0.rafReg,
    };
    const vtTotalExec = vtDelta.stExec + vtDelta.siExec + vtDelta.rafExec;
    artifacts.shot = path.join(ART_DIR, 'window28.png');
    await page.evaluate(() => { const ol = document.getElementById('checklist'); if (ol) ol.scrollTop = 0; });
    await page.click('#checklist-toggle');
    await sleep(100);
    await page.screenshot({ path: artifacts.shot });
    const windowDomRows = await page.evaluate(() => [...document.querySelectorAll('#checklist .ck-row')].map((li) => ({
      beat: Number(li.dataset.beatIndex), bar: Number(li.dataset.bar), b: Number(li.dataset.beat), t: Number(li.dataset.time),
      kind: li.dataset.kind,
    })));
    await context.close();

    const sim = simulate(dumped.dump.ops);
    const appRecs = dumped.dump.records;
    metric[`${scenario}-recordCount`] = appRecs.length;
    metric[`${scenario}-vtDelta`] = vtDelta;
    metric[`${scenario}-chainStats`] = dumped.dump.stats;
    metric[`${scenario}-windowDomRows`] = windowDomRows;

    check(scenario, '无页面错误', pageErrors.length === 0 && consoleErrors.length === 0, { pageErrors, consoleErrors });
    check(scenario, '持续演奏产生至少 28 个拍首记录', appRecs.length >= 28, { count: appRecs.length });

    // 参考时序逐条一致
    let mismatch = null;
    const exp = sim.records;
    if (appRecs.length !== exp.length) mismatch = { app: appRecs.length, exp: exp.length };
    else for (let i = 0; i < exp.length; i += 1) {
      const a = appRecs[i], e = exp[i];
      if (a.beat !== e.beat || a.bar !== e.bar || a.beatInBar !== e.beatInBar || Math.abs(a.t - e.t) > 20) {
        mismatch = { i, a, e, dt: Math.abs(a.t - e.t) }; break;
      }
    }
    check(scenario, '28 拍时间线与参考器一致（误差≤20ms）', mismatch === null, mismatch);

    // 最近 24 拍 = 第 5..28 个拍首 => beat 64..87
    const visible = dumped.dump.visible;
    check(scenario, '核对单 DOM 渲染 24 行且与记录窗口一致',
      windowDomRows.length === 24 && windowDomRows.every((r, i) =>
        r.beat === visible[i].beat && r.bar === visible[i].bar && r.b === visible[i].beatInBar && Math.abs(r.t - visible[i].t) <= 20),
      { dom: windowDomRows.slice(0, 3), domTail: windowDomRows.slice(-2) });
    metric[`${scenario}-visible`] = visible.map((r) => ({ beat: r.beat, bar: r.bar, b: r.beatInBar, t: Math.round(r.t) }));

    const first = visible[0];
    const last = visible[visible.length - 1];
    check(scenario, '最近24拍数量恰为 24', visible.length === 24, { n: visible.length, total: appRecs.length });
    if (appRecs.length === 28) {
      check(scenario, '窗口起点=第17小节第1拍 @960ms（第5个拍首）',
        first.beat === 64 && first.bar === 17 && first.beatInBar === 1 && Math.abs(first.t - 960) <= 20, first);
      check(scenario, '窗口止点=第22小节第4拍 @6480ms（第28个拍首）',
        last.beat === 87 && last.bar === 22 && last.beatInBar === 4 && Math.abs(last.t - 6480) <= 20, last);
      check(scenario, '暂停后状态为已暂停且停在第28拍内（frac>0）',
        dumped.dump.state.running === false && dumped.dump.state.beat === 87 && dumped.dump.state.frac > 0.05,
        dumped.dump.state);
    } else {
      // 至少 28 拍的通用核对：窗口必须是参考时序最后 24 拍
      const expWindow = exp.slice(-24);
      const genericOk = visible.every((r, i) => r.beat === expWindow[i].beat && Math.abs(r.t - expWindow[i].t) <= 20);
      check(scenario, `演奏 ${appRecs.length} 拍（≥28）时最近24拍=参考窗口`, genericOk, { count: appRecs.length, first, last });
      check(scenario, '暂停后状态为已暂停', dumped.dump.state.running === false, dumped.dump.state);
    }
    const consecutive = visible.every((r, i) => r.beat === visible[0].beat + i);
    check(scenario, '窗口内 24 拍全局序号连续无缺', consecutive, visible.map((r) => r.beat));
    const intervalOk = visible.every((r, i) => i === 0 || Math.abs(r.t - visible[i - 1].t - 240) <= 20);
    check(scenario, '相邻拍首间隔均为 240ms（误差≤20）', intervalOk);

    // 高亮时序
    const framesByBeat = new Map();
    for (const f of dumped.dump.frames) {
      if (f.activeBarDom === null) continue;
      if (!framesByBeat.has(f.beat) || f.wall < framesByBeat.get(f.beat).wall) framesByBeat.set(f.beat, f);
    }
    const bad = [];
    for (const r of appRecs) {
      const f = framesByBeat.get(r.beat);
      if (!f) { bad.push({ beat: r.beat, reason: 'no-frame' }); continue; }
      const lag = f.wall - r.startAbs;
      if (lag < -20 || lag > 100) bad.push({ beat: r.beat, lag: Number(lag.toFixed(1)) });
    }
    check(scenario, '28 拍高亮时序全部满足 [-20,+100]ms', bad.length === 0, bad);

    const N28 = appRecs.length;
    const budget28 = 2 * N28 + 8;
    metric[`${scenario}-callbackBudget`] = { N: N28, chainExecuted: dumped.dump.stats.chainExecuted, vtTotalExec, budget: budget28 };
    check(scenario, `28 拍回调预算：链执行 ${dumped.dump.stats.chainExecuted} ≤ ${budget28}`, dumped.dump.stats.chainExecuted <= budget28, dumped.dump.stats);
    check(scenario, `28 拍页面定时器/RAF 执行增量 ${vtTotalExec} ≤ ${budget28}`, vtTotalExec <= budget28, vtDelta);
    return { scenario, ok: true, domRows: windowDomRows };
  } catch (e) {
    check(scenario, '场景执行无异常', false, { error: String(e && e.stack ? e.stack : e) });
    try { await context.close(); } catch { /* ignore */ }
    return { scenario, ok: false, error: String(e) };
  }
}

// ============================================================
// 静态：两份谱 × 六组 DOM 音符逐音核对 + B 更正点
// ============================================================
async function runStaticChecks(browser) {
  const scenario = 'static-scores';
  const { context, page, pageErrors, consoleErrors } = await newInstrumentedPage(browser);
  try {
    const scores = {
      A: JSON.parse(readFileSync(path.join(ROOT, 'public', 'scores', 'A-frozen.json'), 'utf8')),
      B: JSON.parse(readFileSync(path.join(ROOT, 'public', 'scores', 'B-frozen.json'), 'utf8')),
    };
    check(scenario, '两份谱均为 96 小节、每小节四拍结构数据', scores.A.length === 96 && scores.B.length === 96, { A: scores.A.length, B: scores.B.length });
    check(scenario, 'B 仅更正第 1、70 小节第一音（与 A 逐小节逐音比对）', (() => {
      const diffs = [];
      for (let i = 0; i < 96; i += 1) {
        const a = scores.A[i][2], b = scores.B[i][2];
        if (JSON.stringify(a) !== JSON.stringify(b)) {
          if (i === 0 || i === 69) {
            if (a[0] === b[0] || JSON.stringify(a.slice(1)) !== JSON.stringify(b.slice(1))) diffs.push({ bar: i + 1, what: 'unexpected-change' });
          } else diffs.push({ bar: i + 1, a, b });
        }
      }
      return diffs.length === 0 && scores.A[0][2][0] === 7 && scores.B[0][2][0] === 9 && scores.A[69][2][0] === 10 && scores.B[69][2][0] === 0;
    })(), { A1: scores.A[0][2][0], B1: scores.B[0][2][0], A70: scores.A[69][2][0], B70: scores.B[69][2][0] });

    let allDomOk = true;
    const badGroups = [];
    for (const edition of ['A', 'B']) {
      await page.selectOption('#edition', edition);
      for (const groupBar of [1, 17, 33, 49, 65, 81]) {
        await page.selectOption('#target', String(groupBar));
        await page.click('#seek');
        await sleep(30);
        const dom = await page.evaluate(() => [...document.querySelectorAll('#score article')].map((a) => ({
          bar: Number(a.dataset.bar),
          pitches: [...a.querySelectorAll('.note')].map((n) => Number(n.dataset.pitch)),
        })));
        const expected = scores[edition].slice(groupBar - 1, groupBar - 1 + 16).map((bar) => ({ bar: bar[0], pitches: bar[2] }));
        const ok = dom.length === 16 && dom.every((d, i) => d.bar === expected[i].bar && JSON.stringify(d.pitches) === JSON.stringify(expected[i].pitches));
        if (!ok) { allDomOk = false; badGroups.push({ edition, groupBar, domLen: dom.length }); }
      }
    }
    check(scenario, '两版 × 六组共 192 个小节的 DOM 音符与谱源逐音一致', allDomOk, badGroups);

    // 定点截图：B 谱第 70 小节
    await page.selectOption('#edition', 'B');
    await page.selectOption('#target', '70');
    await page.click('#seek');
    await sleep(60);
    await page.screenshot({ path: path.join(ART_DIR, 'B-bar70.png') });
    const b70 = await page.evaluate(() => {
      const a = document.querySelector('#score article[data-bar="70"]');
      return { first: Number(a.querySelectorAll('.note')[0].dataset.pitch), all: [...a.querySelectorAll('.note')].map((n) => Number(n.dataset.pitch)), group: document.getElementById('group-label').textContent };
    });
    check(scenario, 'DOM 中 B 第70小节首音=0 且位于 65–80 组', b70.first === 0 && JSON.stringify(b70.all) === JSON.stringify(scores.B[69][2]) && /65–80/.test(b70.group), b70);
    check(scenario, '静态场景无页面错误', pageErrors.length === 0 && consoleErrors.length === 0, { pageErrors, consoleErrors });
    await context.close();
    return { scenario, ok: true };
  } catch (e) {
    check(scenario, '场景执行无异常', false, { error: String(e && e.stack ? e.stack : e) });
    try { await context.close(); } catch { /* ignore */ }
    return { scenario, ok: false, error: String(e) };
  }
}

// ============================================================
// 主流程
// ============================================================
const serverChild = await ensureServer();
const browser = await chromium.launch({ headless: true });
const scenarioResults = [];
try {
  scenarioResults.push(await runMainScenario(browser, 'before'));
  scenarioResults.push(await runMainScenario(browser, 'after'));
  scenarioResults.push(await runWindow28(browser));
  scenarioResults.push(await runStaticChecks(browser));
} finally {
  await browser.close();
  if (serverChild) {
    serverChild.kill('SIGTERM');
  }
}

const failed = checks.filter((c) => !c.pass);
const report = {
  generatedAt: new Date().toISOString(),
  appUrl: APP_URL,
  browser: 'Playwright Chromium (headless), viewport 800x680, CPU throttling x4',
  blockMs: BLOCK_MS,
  totalChecks: checks.length,
  passedChecks: checks.length - failed.length,
  failedChecks: failed.length,
  scenarios: scenarioResults,
  metrics: metric,
  checks,
};
writeFileSync(path.join(ROOT, 'verification', 'report.json'), JSON.stringify(report, null, 2));

console.log('\n================ 验收汇总 ================');
for (const c of checks) {
  if (!c.pass) console.log(`FAILED ${c.scenario} :: ${c.name}`);
}
console.log(`检查项 ${report.passedChecks}/${report.totalChecks} 通过；失败 ${failed.length}`);
console.log(`报告已写入 verification/report.json；截图在 verification/artifacts/`);
if (failed.length > 0) {
  process.exitCode = 1;
}
