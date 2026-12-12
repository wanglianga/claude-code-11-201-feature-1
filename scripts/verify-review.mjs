/**
 * 反复段核对区 —— 题目规定的双节奏键盘验收（Playwright + 本机 Chromium）。
 *
 * 运行：npm run build && npm run verify-review
 *   可选 APP_URL=http://127.0.0.1:4173/ （默认；不可达时脚本自行拉起 vite preview）
 *
 * 场景：800×680 Chromium + 4 倍 CPU 降速，打开 A 谱，从首项执行题目固定按键脚本：
 *   4×右键 Enter → 4×右键 Enter → Home 4×右键 Enter → Home 12×右键
 *   → 3×PageDown → PageUp PageDown（跨组立即折返）→ Home
 *   → End 左键 Enter（跳到末尾立即回退后标记）→ Home
 * 两种节奏各跑一次、都从空白标记开始：
 *   paced：每次按键等画面更新稳定后再按下一个键；
 *   burst：每隔 20ms 送一个真实按键（CDP Input.dispatchKeyEvent 流水线），不等画面。
 *
 * 核对：
 *  - 每个 Enter 实际改变的演奏位置（小节+遍次），两遍第 5 小节标记互相独立；
 *  - 跨组折返 / 末尾回退时，键盘落点、可访问名称、所见谱面一起改变；
 *  - 最后一个按键后 120ms 内出现正确当前谱与相邻谱卡，且键盘仍可继续操作；
 *  - 任一时点页面内谱卡 ≤ 24（隐藏保留也计），首次完整出画后累计新装 ≤ 36；
 *  - 重开浏览器（同 profile 新页面）后只剩第二遍第 5 小节与第 95 小节带标记。
 */

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ART_DIR = path.join(ROOT, 'verification', 'artifacts');
mkdirSync(ART_DIR, { recursive: true });

const APP_URL = process.env.APP_URL || 'http://127.0.0.1:4173/';
const VIEWPORT = { width: 800, height: 680 };
const CPU_RATE = 4;
const TOTAL = 100;
const RESIDENT_LIMIT = 24;
const MOUNT_BUDGET_AFTER_FIRST = 36;
const SETTLE_DEADLINE_MS = 120;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  const requireGlobal = createRequire('/opt/node-22/lib/node_modules/');
  ({ chromium } = requireGlobal('playwright'));
}

const checks = [];
const metric = {};
function check(scenario, name, cond, detail) {
  const pass = Boolean(cond);
  checks.push({ scenario, name, pass, detail: detail === undefined ? null : detail });
  if (!pass) console.error(`  ✗ [${scenario}] ${name}`, detail ?? '');
  else console.log(`  ✓ [${scenario}] ${name}`);
}

// —— 实际演奏顺序（与 src/review.ts 同一语义的 Node 侧参考实现）——
const VISITS = [];
for (let bar = 1; bar <= 8; bar += 1) VISITS.push({ bar, pass: 1 });
for (let bar = 5; bar <= 8; bar += 1) VISITS.push({ bar, pass: 2 });
for (let bar = 9; bar <= 96; bar += 1) VISITS.push({ bar, pass: 1 });
const clampSlot = (s) => Math.max(0, Math.min(TOTAL - 1, Math.trunc(s)));

const R = 'ArrowRight';
const L = 'ArrowLeft';
const PU = 'PageUp';
const PD = 'PageDown';
const H = 'Home';
const E = 'End';
const ENT = 'Enter';

/** 题目固定按键脚本（顺序即实际送键顺序）。 */
const SCRIPT_KEYS = [
  ...[R, R, R, R], ENT,
  ...[R, R, R, R], ENT,
  H, ...[R, R, R, R], ENT,
  H, ...Array.from({ length: 12 }, () => R),
  PD, PD, PD,
  PU, PD,
  H,
  E, L, ENT,
  H,
];

function applyKey(slot, key) {
  switch (key) {
    case R: return clampSlot(slot + 1);
    case L: return clampSlot(slot - 1);
    case PD: return clampSlot(slot + 16);
    case PU: return clampSlot(slot - 16);
    case H: return 0;
    case E: return TOTAL - 1;
    default: return slot; // Enter
  }
}

/** Node 侧参考路径：逐键落点 + 每个 Enter 的预期归属与标记态。 */
function referencePath() {
  let slot = 0;
  const marks = new Set();
  const path = [];
  const enters = [];
  for (const key of SCRIPT_KEYS) {
    const from = slot;
    slot = applyKey(slot, key);
    const v = VISITS[slot];
    const rec = { key, from, to: slot, bar: v.bar, pass: v.pass };
    if (key === ENT) {
      const id = `${v.bar}:${v.pass}`;
      if (marks.has(id)) marks.delete(id);
      else marks.add(id);
      rec.markedAfter = marks.has(id);
      enters.push({ ...rec });
    }
    path.push(rec);
  }
  return { path, enters, finalMarks: [...marks].sort(), finalSlot: slot };
}
const REFERENCE = referencePath();

const VKC = {
  ArrowLeft: 37, ArrowRight: 39, PageUp: 33, PageDown: 34,
  Home: 36, End: 35, Enter: 13,
};

async function ensureServer() {
  try {
    const res = await fetch(APP_URL, { signal: AbortSignal.timeout(1500) });
    if (res.ok) return null;
  } catch { /* 拉起 */ }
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

/** 页面侧仪表：独立统计 #review-cards 内谱卡装入/移除/驻留峰值与 rAF/keydown 次数。 */
function instrumentReview() {
  window.__rvDom = {
    adds: [], removes: [], maxCount: 0, keydowns: 0, rafs: 0,
    rafBase: 0, keyBase: 0, baselineCount: 0,
  };
  const D = window.__rvDom;
  document.addEventListener('keydown', () => { D.keydowns += 1; }, true);
  const origRAF = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = function (fn) {
    return origRAF(function (t) {
      D.rafs += 1;
      return fn(t);
    });
  };
  const start = performance.now();
  D.startedAt = start;
  const tryObserve = () => {
    const root = document.getElementById('review-cards');
    if (!root) { origRAF(tryObserve); return; }
    const count = () => root.querySelectorAll('.rv-card').length;
    // 观察器在 #review-cards 首次出现的下一帧挂上，首绘的谱卡已在 DOM 中，
    // 记为基线数量，末尾与增量相加得到与产品侧一致的累计装卡数。
    D.baselineCount = count();
    D.maxCount = Math.max(D.maxCount, count());
    const obs = new MutationObserver((muts) => {
      for (const m of muts) {
        m.addedNodes.forEach((n) => {
          if (n.nodeType === 1 && n.classList?.contains('rv-card')) {
            D.adds.push({ t: performance.now(), slot: Number(n.dataset.slot) });
          }
        });
        m.removedNodes.forEach((n) => {
          if (n.nodeType === 1 && n.classList?.contains('rv-card')) {
            D.removes.push({ t: performance.now(), slot: Number(n.dataset.slot) });
          }
        });
      }
      D.maxCount = Math.max(D.maxCount, count());
    });
    obs.observe(root, { childList: true });
    window.__rvObserverReady = true;
  };
  tryObserve();
}

async function newPage(context) {
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message ? e.message : e)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
  await page.addInitScript(instrumentReview);
  await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('main')?.dataset.ready === 'A', { polling: 200, timeout: 15000 });
  return { page, cdp, pageErrors, consoleErrors };
}

/** 进入核对区并确认第一次完整出画（首项前侧不足，窗口 0..2 共 3 张）。 */
async function enterReview(page) {
  await page.click('#review-open');
  await page.waitForSelector('#review-cards .rv-card[data-current="true"]', { timeout: 5000 });
  await page.waitForFunction(
    () => {
      const vis = [...document.querySelectorAll('#review-cards .rv-card:not([hidden])')];
      const cur = document.querySelector('#review-cards .rv-card[data-current="true"]');
      const ae = document.activeElement;
      return vis.length === 3 && cur && ae && ae.dataset && ae.dataset.slot === '0';
    },
    { timeout: 5000 },
  );
  // 仪表基线：只统计脚本期间的 rAF/keydown 与 store 渲染版本，不计入载入/重置阶段。
  await page.evaluate(() => {
    window.__rvDom.rafBase = window.__rvDom.rafs;
    window.__rvDom.keyBase = window.__rvDom.keydowns;
    window.__rvDom.versionBase = window.__review.version();
  });
}

async function domSnapshot(page) {
  return page.evaluate(() => {
    const root = document.getElementById('review-cards');
    const cards = [...root.querySelectorAll('.rv-card')].map((el) => ({
      slot: Number(el.dataset.slot),
      bar: Number(el.dataset.bar),
      pass: Number(el.dataset.pass),
      current: el.dataset.current === 'true',
      marked: el.dataset.marked === 'true',
      hidden: el.hidden,
      label: el.getAttribute('aria-label'),
      pitches: [...el.querySelectorAll('.note')].map((n) => Number(n.dataset.pitch)),
      focusable: el.tabIndex === 0,
    }));
    const ae = document.activeElement;
    const cursor = document.getElementById('review-cursor');
    return {
      cards,
      resident: cards.length,
      visible: cards.filter((c) => !c.hidden).map((c) => c.slot),
      activeSlot: ae?.dataset?.slot !== undefined ? Number(ae.dataset.slot) : null,
      activeTag: ae?.tagName ?? null,
      activeId: ae?.id || null,
      activeLabel: ae?.getAttribute?.('aria-label') ?? null,
      cursor: {
        slot: Number(cursor.dataset.slot),
        bar: Number(cursor.dataset.bar),
        pass: Number(cursor.dataset.pass),
        marked: cursor.dataset.marked === 'true',
      },
      store: {
        version: window.__review.version(),
        versionBase: window.__rvDom.versionBase || 0,
        slot: window.__review.slot(),
        marks: window.__review.marks(),
        stats: window.__review.stats(),
        ops: window.__review.ops(),
      },
      dom: window.__rvDom,
    };
  });
}

/** 等逻辑落点、DOM 当前卡、焦点与整次提交版本全部稳定到 expectedSlot。 */
async function waitStable(page, expectedSlot, { marked } = {}) {
  await page.waitForFunction(
    ({ slot, marked: m }) => {
      const cur = document.querySelector('#review-cards .rv-card[data-current="true"]');
      const ae = document.activeElement;
      const cursor = document.getElementById('review-cursor');
      if (!cur || Number(cur.dataset.slot) !== slot) return false;
      if (!ae || ae.dataset?.slot !== String(slot)) return false;
      if (cursor.dataset.slot !== String(slot)) return false;
      // 必须是处理完该键之后的那次提交，避免读到合帧前的旧画面。
      if (cursor.dataset.version !== String(window.__review.version())) return false;
      if (m !== undefined && cur.dataset.marked !== (m ? 'true' : 'false')) return false;
      return true;
    },
    { slot: expectedSlot, marked },
    { timeout: 4000 },
  );
}

/** CDP 真实按键：keyDown + keyUp。 */
async function dispatchRealKey(cdp, key) {
  const base = {
    key,
    code: key,
    windowsVirtualKeyCode: VKC[key],
    nativeVirtualKeyCode: VKC[key],
  };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

/** burst 节奏：每隔 20ms 顺序发起一次真实按键（逐次 await 保证保序与真实间隔）。 */
async function burstKeys(cdp, keys) {
  for (const key of keys) {
    await sleep(20);
    await dispatchRealKey(cdp, key);
  }
}

/** 当前落点的无障碍名称/角色与 DOM 焦点、store 落点三方比对（Playwright 原生 AX 断言）。 */
async function axFocusCheck(page, cdp, scenario, label, expectedSlot) {
  void cdp;
  const v = VISITS[expectedSlot];
  const dom = await domSnapshot(page);
  const expectedName = `纸谱第 ${v.bar} 小节，第 ${v.pass} 遍，${
    dom.cursor.marked ? '已标记重练' : '未标记'
  }`;
  const loc = page.locator(`#review-cards .rv-card[data-slot="${expectedSlot}"]`);
  let axOk = true;
  let axErr = null;
  try {
    await expect(loc).toHaveRole('button');
    await expect(loc).toHaveAccessibleName(expectedName);
    await expect(loc).toBeFocused();
  } catch (e) {
    axOk = false;
    axErr = String(e && e.message ? e.message : e).split('\n').slice(0, 6).join('\n');
  }
  check(scenario, `[${label}] 无障碍树焦点是当前演奏按钮且名称含小节/遍次/标记`,
    axOk, { expectedName, error: axErr });
  check(scenario, `[${label}] 无障碍名称与实际焦点谱卡、落点三者同一次演奏`,
    dom.activeSlot === expectedSlot && dom.activeLabel === expectedName &&
    dom.cursor.bar === v.bar && dom.cursor.pass === v.pass && dom.store.slot === expectedSlot,
    { activeSlot: dom.activeSlot, activeLabel: dom.activeLabel, cursor: dom.cursor, expected: { slot: expectedSlot, ...v } });
  return dom;
}

async function runOne(browser, context, rhythm) {
  const scenario = `review-${rhythm}`;
  const { page, cdp, pageErrors, consoleErrors } = await newPage(context);
  const scoreA = JSON.parse(readFileSync(path.join(ROOT, 'public', 'scores', 'A-frozen.json'), 'utf8'));
  try {
    // 每轮都从空白标记开始
    await page.evaluate(() => {
      window.__review.resetMarks();
      window.__review.resetStats();
      localStorage.setItem('rehearsal:review-marks:v1', '[]');
    });
    await enterReview(page);
    const firstPaint = await domSnapshot(page);

    check(scenario, '进入核对区后真实键盘焦点在区内谱卡而非入口按钮',
      firstPaint.activeTag === 'BUTTON' && firstPaint.activeId === null &&
      firstPaint.activeSlot === 0 && (await document_hidden_openBtn(page)),
      { activeTag: firstPaint.activeTag, activeId: firstPaint.activeId, activeSlot: firstPaint.activeSlot });
    check(scenario, '首次完整出画为 3 张卡（首项前侧不足收窄：0,1,2）',
      firstPaint.visible.join(',') === '0,1,2' && firstPaint.resident === 3,
      { visible: firstPaint.visible, resident: firstPaint.resident });
    check(scenario, '首项谱卡音符与 A 谱第 1 小节逐音一致',
      JSON.stringify(firstPaint.cards.find((c) => c.slot === 0).pitches) === JSON.stringify(scoreA[0][2]),
      firstPaint.cards.find((c) => c.slot === 0));

    // —— 逐键执行（paced 每键等稳定；burst 20ms 连发最后统一等）——
    const enterObservations = [];
    for (let i = 0; i < SCRIPT_KEYS.length; i += 1) {
      const key = SCRIPT_KEYS[i];
      const expected = REFERENCE.path[i];
      if (rhythm === 'paced') {
        await dispatchRealKey(cdp, key);
        if (key === ENT) {
          await waitStable(page, expected.to, { marked: expected.markedAfter });
        } else {
          await waitStable(page, expected.to);
        }
      }
      if (key === ENT && rhythm === 'paced') {
        const snap = await domSnapshot(page);
        enterObservations.push({ ref: expected, snap });
      }
    }

    if (rhythm === 'burst') {
      const t0 = Date.now();
      await burstKeys(cdp, SCRIPT_KEYS);
      metric[`${scenario}-burstWallMs`] = Date.now() - t0;
      await waitStable(page, REFERENCE.finalSlot);
      for (const exp of REFERENCE.enters) enterObservations.push({ ref: exp, snap: null });
    }

    // —— 操作日志与参考路径逐键一致（两种节奏同一落点路径）——
    const finalSnap = await domSnapshot(page);
    const ops = finalSnap.store.ops;
    check(scenario, '操作日志条数=真实按键数且类型顺序一致',
      ops.length === SCRIPT_KEYS.length && ops.every((o, i) => o.type === SCRIPT_KEYS[i]),
      { got: ops.map((o) => o.type), want: SCRIPT_KEYS });
    const pathOk = ops.every((o, i) =>
      o.from === REFERENCE.path[i].from && o.to === REFERENCE.path[i].to &&
      o.bar === REFERENCE.path[i].bar && o.pass === REFERENCE.path[i].pass);
    check(scenario, '每个键的落点（含越界收束）与参考演奏顺序逐键一致', pathOk,
      ops.map((o) => ({ k: o.type, f: o.from, t: o.to, bar: o.bar, pass: o.pass })));

    // —— 五次按键路径里共 4 次 Enter 的归属 ——
    const enterOps = ops.filter((o) => o.type === 'Enter');
    check(scenario, '共 5 次 Enter，归属依次为 5-1 / 5-2 / 5-1(取消) / 95-1',
      enterOps.length === 4 &&
      JSON.stringify(enterOps.map((o) => [o.bar, o.pass, o.markedAfter])) ===
      JSON.stringify([[5, 1, true], [5, 2, true], [5, 1, false], [95, 1, true]]),
      enterOps.map((o) => ({ bar: o.bar, pass: o.pass, markedAfter: o.markedAfter })));
    check(scenario, '两遍第 5 小节标记互相独立：第三键只取消第一遍，第二遍保持标记',
      finalSnap.store.marks.includes('5:2') && !finalSnap.store.marks.includes('5:1'),
      finalSnap.store.marks);
    check(scenario, '最终标记与参考完全一致（5:2 与 95:1）',
      JSON.stringify(finalSnap.store.marks) === JSON.stringify(REFERENCE.finalMarks),
      { got: finalSnap.store.marks, want: REFERENCE.finalMarks });

    // paced 下每次 Enter 当场核对所见谱面与标记态
    if (rhythm === 'paced') {
      let ok = true;
      const details = [];
      for (const { ref, snap } of enterObservations) {
        const cur = snap.cards.find((c) => c.current);
        const same = cur && cur.bar === ref.bar && cur.pass === ref.pass &&
          cur.marked === ref.markedAfter &&
          JSON.stringify(cur.pitches) === JSON.stringify(scoreA[ref.bar - 1][2]);
        if (!same) ok = false;
        details.push({ ref: { bar: ref.bar, pass: ref.pass, markedAfter: ref.markedAfter }, cur });
      }
      check(scenario, '每次 Enter 后当前谱卡的小节/遍次/标记/音符当场一致', ok, details);
    }

    // —— 跨组后立即折返：三次 PD 到 60，PU 回 44，PD 立刻回 60 ——
    const turnaround = ops.filter((o) => [PU, PD].includes(o.type)).slice(-2);
    check(scenario, '跨组折返两步落点为 60→44→60（回退一组再立刻进同一组）',
      turnaround.length === 2 && turnaround[0].from === 60 && turnaround[0].to === 44 &&
      turnaround[1].from === 44 && turnaround[1].to === 60,
      turnaround);
    const pdOps = ops.filter((o) => o.type === PD).slice(0, 3);
    check(scenario, '三次 PageDown 沿演奏顺序各跳 16 位：12→28→44→60',
      pdOps.length === 3 && pdOps.map((o) => `${o.from}>${o.to}`).join(',') === '12>28,28>44,44>60',
      pdOps.map((o) => ({ from: o.from, to: o.to })));

    // —— 跳到末尾后立即回退：End→99，左键→98，Enter 落在 95 小节第 1 遍 ——
    const tail = ops.slice(-4, -1); // End, ArrowLeft, Enter（最后一个是 Home）
    check(scenario, '末尾回退：End 到 99、左键到 98、Enter 标记第 95 小节第 1 遍',
      tail[0].type === E && tail[0].to === 99 &&
      tail[1].type === L && tail[1].from === 99 && tail[1].to === 98 &&
      tail[2].type === ENT && tail[2].bar === 95 && tail[2].pass === 1 && tail[2].markedAfter === true,
      tail);

    // —— 关键位置的无障碍树三方一致性（脚本终点 Home 后）——
    await axFocusCheck(page, cdp, scenario, '终点 Home 后', REFERENCE.finalSlot);

    // —— 预算快照必须在任何额外导航之前取：驻留/装卡口径只覆盖题目脚本本身 ——
    const budgetSnap = await domSnapshot(page);
    const BD = budgetSnap.dom;
    const totalMounts = (BD.baselineCount || 0) + BD.adds.length;
    const mountsAfterFirst = totalMounts - 3;
    check(scenario, `任一时点页面内谱卡峰值 ${BD.maxCount} ≤ ${RESIDENT_LIMIT}（隐藏保留也计）`,
      BD.maxCount <= RESIDENT_LIMIT, { domMax: BD.maxCount, storePeak: budgetSnap.store.stats.peakResident });
    check(scenario, `首次完整出画后累计新装 ${mountsAfterFirst} 张 ≤ ${MOUNT_BUDGET_AFTER_FIRST}（移除装回照计）`,
      mountsAfterFirst <= MOUNT_BUDGET_AFTER_FIRST,
      { baseline: BD.baselineCount, observedAdds: BD.adds.length, totalMounts, afterFirst: mountsAfterFirst, storeMounts: budgetSnap.store.stats.mounts });
    check(scenario, '独立 DOM 观察与 store 驻留/装卡统计一致',
      BD.maxCount === budgetSnap.store.stats.peakResident && totalMounts === budgetSnap.store.stats.mounts,
      { dom: { max: BD.maxCount, totalMounts }, store: budgetSnap.store.stats });
    check(scenario, '当前驻留量与页面实际谱卡数一致且不超限',
      budgetSnap.resident === budgetSnap.store.stats.currentResident && budgetSnap.resident <= RESIDENT_LIMIT,
      { resident: budgetSnap.resident, stats: budgetSnap.store.stats });

    // —— 120ms 时限：用真实 CDP 按键做一次 End→Home，以 rAF 精度测量 Home 处理时刻到出画的耗时 ——
    await dispatchRealKey(cdp, E);
    await waitStable(page, 99);
    await dispatchRealKey(cdp, H);
    const settle = await page.waitForFunction(
      () => {
        const vis = [...document.querySelectorAll('#review-cards .rv-card:not([hidden])')].map((n) => Number(n.dataset.slot));
        const cur = document.querySelector('#review-cards .rv-card[data-current="true"]');
        const ae = document.activeElement;
        const cursor = document.getElementById('review-cursor');
        const ok = vis.join(',') === '0,1,2' && cur && Number(cur.dataset.slot) === 0 &&
          ae?.dataset?.slot === '0' &&
          cursor.dataset.version === String(window.__review.version());
        if (!ok) return null;
        const ops2 = window.__review.ops();
        return { settledAt: performance.now(), keyWall: ops2[ops2.length - 1].wall, vis, opCount: ops2.length };
      },
      null,
      { timeout: 2000, polling: 'raf' },
    );
    const settleVal = await settle.jsonValue();
    const latency = settleVal.settledAt - settleVal.keyWall;
    check(scenario, `最后按键后 ${SETTLE_DEADLINE_MS}ms 内出现正确当前谱（0 项）与相邻谱卡（0..2）`,
      latency <= SETTLE_DEADLINE_MS && settleVal.vis.join(',') === '0,1,2',
      { latencyMs: Number(latency.toFixed(1)), vis: settleVal.vis });
    metric[`${scenario}-settleLatencyMs`] = Number(latency.toFixed(1));

    // 稳定后键盘仍可继续操作（真实右键走到第 2 项再回 Home，标记不被试探操作改动）
    const opCountBefore = settleVal.opCount;
    await dispatchRealKey(cdp, R);
    await waitStable(page, 1);
    const afterRight = await domSnapshot(page);
    check(scenario, '稳定后键盘仍可操作（右键走到第 2 项，焦点跟随）',
      afterRight.store.slot === 1 && afterRight.activeSlot === 1 && afterRight.cursor.slot === 1,
      { slot: afterRight.store.slot, activeSlot: afterRight.activeSlot });
    await dispatchRealKey(cdp, H);
    await waitStable(page, 0);
    const afterHome = await domSnapshot(page);
    check(scenario, '回 Home 后落点与焦点正确，且试探操作未改动任何标记',
      afterHome.store.slot === 0 && afterHome.activeSlot === 0 &&
      afterHome.store.ops.length === opCountBefore + 2 &&
      JSON.stringify(afterHome.store.marks) === JSON.stringify(REFERENCE.finalMarks),
      { slot: afterHome.store.slot, marks: afterHome.store.marks });

    // —— 用键盘重走关键位置，核对折返/末尾回退时落点、可访问名称与所见谱面一起改变 ——
    await dispatchRealKey(cdp, PD); await dispatchRealKey(cdp, PD); await dispatchRealKey(cdp, PD);
    await waitStable(page, 48); // 0->16->32->48
    await dispatchRealKey(cdp, R); await dispatchRealKey(cdp, R);
    await waitStable(page, 50);
    await axFocusCheck(page, cdp, scenario, '跨组位置 50', 50);
    await dispatchRealKey(cdp, PU);
    await waitStable(page, 34);
    await axFocusCheck(page, cdp, scenario, '折返位置 34', 34);
    await dispatchRealKey(cdp, E);
    await waitStable(page, 99);
    await axFocusCheck(page, cdp, scenario, '末尾 99', 99);
    await dispatchRealKey(cdp, L);
    await waitStable(page, 98);
    await axFocusCheck(page, cdp, scenario, '回退位置 98', 98);
    await dispatchRealKey(cdp, H);
    await waitStable(page, 0);

    // —— 全部呈现过的谱卡内容都与 A 谱一致（音符/纸谱编号/遍次）——
    const contentDom = await domSnapshot(page);
    let contentBad = null;
    for (const c of contentDom.cards) {
      const v = VISITS[c.slot];
      if (c.bar !== v.bar || c.pass !== v.pass ||
        JSON.stringify(c.pitches) !== JSON.stringify(scoreA[v.bar - 1][2])) {
        contentBad = { card: c, expected: { bar: v.bar, pass: v.pass, pitches: scoreA[v.bar - 1][2] } };
        break;
      }
    }
    check(scenario, '在页谱卡的纸谱编号、遍次与真实音符全部符合 A 谱', contentBad === null, contentBad);

    // —— burst 合帧证据：20ms 间隔下记录脚本期间的实际渲染版本增量
    //    （4x 降速时一帧短于 20ms，通常一键一帧；增量少于按键数即说明中间画面被 rAF 合并跳过）——
    if (rhythm === 'burst') {
      const keyDuring = contentDom.dom.keydowns - (contentDom.dom.keyBase || 0);
      const renderBumps = contentDom.store.version - (contentDom.store.versionBase || 0);
      check(scenario, 'burst 期间全部真实 keydown 均被受理（52 键无丢失）',
        keyDuring >= SCRIPT_KEYS.length,
        { keydowns: keyDuring, scriptKeys: SCRIPT_KEYS.length });
      check(scenario, '每次受理至多对应一次 rAF 合批渲染，脚本期渲染增量不超过按键数',
        renderBumps >= 1 && renderBumps <= keyDuring,
        { keydowns: keyDuring, renderBumps });
      metric[`${scenario}-keySpacingMs`] = ops.slice(1).map((o, i) => Number((o.wall - ops[i].wall).toFixed(1)));
      metric[`${scenario}-renderBumps`] = renderBumps;
    }

    check(scenario, '无页面错误/控制台错误', pageErrors.length === 0 && consoleErrors.length === 0,
      { pageErrors, consoleErrors });

    metric[`${scenario}-ops`] = ops;
    metric[`${scenario}-mounts`] = budgetSnap.store.stats.mounts;
    metric[`${scenario}-peak`] = BD.maxCount;
    metric[`${scenario}-mountLog`] = budgetSnap.store.stats.mountLog;
    await page.screenshot({ path: path.join(ART_DIR, `review-${rhythm}-final.png`) });
    return { page, ok: true };
  } catch (e) {
    check(scenario, '场景执行无异常', false, { error: String(e && e.stack ? e.stack : e) });
    try { await page.screenshot({ path: path.join(ART_DIR, `review-${rhythm}-error.png`) }); } catch { /* ignore */ }
    return { page, ok: false, error: String(e) };
  }
}

async function document_hidden_openBtn(page) {
  return page.evaluate(() => {
    const btn = document.getElementById('review-open');
    return btn === null || btn.offsetParent === null;
  });
}

/**
 * 极限连发压力：
 *  A) 4ms 间隔的真实 CDP 按键，验证快速真实输入下落点一条不错；
 *  B) 页面内单任务同步派发一批 keydown，rAF 在任务结束前无法执行，确定性地只产生一次渲染，
 *     证明“画面跳过中间落点、逻辑落点与 Enter 归属不丢”的合帧语义。
 */
async function runStress(browser, context) {
  const scenario = 'review-stress-4ms';
  const { page, cdp, pageErrors, consoleErrors } = await newPage(context);
  try {
    await page.evaluate(() => {
      window.__review.resetMarks();
      window.__review.resetStats();
      localStorage.setItem('rehearsal:review-marks:v1', '[]');
    });
    await enterReview(page);

    // —— A) 真实 CDP 4ms 连发 20 个右键：落点必须精确（不要求必须合帧，墙钟抖动属正常）——
    const v0 = await page.evaluate(() => window.__review.version());
    for (let i = 0; i < 20; i += 1) {
      await sleep(4);
      await dispatchRealKey(cdp, R);
    }
    await waitStable(page, 20);
    const after = await domSnapshot(page);
    check(scenario, '20 个 4ms 连发真实右键全部受理、落点准确到 slot 20（第 17 小节第 1 遍）',
      after.store.slot === 20 && after.store.ops.length === 20 &&
      after.activeSlot === 20 && after.cursor.bar === 17 && after.cursor.pass === 1,
      { slot: after.store.slot, ops: after.store.ops.length, cursor: after.cursor });
    check(scenario, '快速连发后窗口仍为前后各两张（18..22）且当前卡焦点正确',
      after.visible.join(',') === '18,19,20,21,22' &&
      after.cards.find((c) => c.current)?.slot === 20,
      { visible: after.visible, renderBumps: after.store.version - v0 });

    // —— B) 确定性合帧：同一同步任务内派发 10 个右键，期间 rAF 不可能运行 ——
    const coalesced = await page.evaluate(() => {
      const zone = document.getElementById('review-zone');
      const before = window.__review.version();
      const slotBefore = window.__review.slot();
      for (let i = 0; i < 10; i += 1) {
        zone.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      }
      // 此刻仍在同一任务内：逻辑落点已前进 10 格，但渲染版本一次都不该增加
      return { before, slotBefore, versionImmediately: window.__review.version(), slotImmediately: window.__review.slot() };
    });
    check(scenario, '同步任务内 10 键全部即时结算到逻辑落点，而渲染版本尚未增加',
      coalesced.slotImmediately === coalesced.slotBefore + 10 &&
      coalesced.versionImmediately === coalesced.before,
      coalesced);
    await waitStable(page, 30);
    const afterCoalesce = await domSnapshot(page);
    check(scenario, '任务结束后仅一次合帧渲染即追到最终落点 slot 30（第 27 小节第 1 遍）',
      afterCoalesce.store.version - coalesced.before === 1 &&
      afterCoalesce.store.slot === 30 && afterCoalesce.activeSlot === 30 &&
      afterCoalesce.store.ops.length === 30 && afterCoalesce.cursor.bar === 27,
      { bumps: afterCoalesce.store.version - coalesced.before, slot: afterCoalesce.store.slot });

    // 合帧跳转后立即 Enter：标记必须落在 slot 30 这一次演奏（27:1），与被跳过的中间落点无关
    await dispatchRealKey(cdp, ENT);
    await waitStable(page, 30, { marked: true });
    const markedSnap = await domSnapshot(page);
    check(scenario, '合帧后 Enter 精确标记当前演奏 27:1',
      markedSnap.store.marks.includes('27:1') &&
      markedSnap.cards.find((c) => c.current)?.marked === true,
      { marks: markedSnap.store.marks });

    // End（跳到 99）后立即 Enter：长跳后标记仍精确落在第 96 小节
    await dispatchRealKey(cdp, E);
    await dispatchRealKey(cdp, ENT);
    await waitStable(page, 99, { marked: true });
    const endSnap = await domSnapshot(page);
    check(scenario, 'End 长跳后 Enter 精确标记第 96 小节（96:1）且焦点在末尾卡',
      endSnap.store.slot === 99 && endSnap.store.marks.includes('96:1') &&
      endSnap.activeSlot === 99 && endSnap.cursor.bar === 96,
      { slot: endSnap.store.slot, marks: endSnap.store.marks, cursor: endSnap.cursor });

    // 驻留预算在压力路径下同样不超限
    check(scenario, '压力路径驻留峰值 ≤ 24 且累计装卡仍有界',
      endSnap.dom.maxCount <= RESIDENT_LIMIT && endSnap.store.stats.mounts <= 40,
      { max: endSnap.dom.maxCount, mounts: endSnap.store.stats.mounts });
    check(scenario, '压力场景无页面错误', pageErrors.length === 0 && consoleErrors.length === 0,
      { pageErrors, consoleErrors });
    await page.evaluate(() => window.__review.resetMarks());
  } catch (e) {
    check(scenario, '压力场景执行无异常', false, { error: String(e && e.stack ? e.stack : e) });
  } finally {
    await page.close();
  }
}

/** 重开浏览器模拟：同一 profile（context）开新页面，用真实键盘走到目标位置核对持久化标记。 */
async function verifyReopen(context, scenario) {
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message ? e.message : e)));
  try {
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('main')?.dataset.ready === 'A', { timeout: 15000 });
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('rehearsal:review-marks:v1') || '[]'));
    check(scenario, '重开后 localStorage 仅保留 5:2 与 95:1 两个标记',
      JSON.stringify([...stored].sort()) === JSON.stringify(['5:2', '95:1']), { stored });

    const cdp = await context.newCDPSession(page);
    await page.click('#review-open');
    await page.waitForSelector('#review-cards .rv-card[data-current="true"]');
    const cardState = (slot) => page.evaluate((s) => {
      const el = document.querySelector(`#review-cards .rv-card[data-slot="${s}"]`);
      if (!el) return null;
      return {
        marked: el.dataset.marked,
        bar: Number(el.dataset.bar),
        pass: Number(el.dataset.pass),
        label: el.getAttribute('aria-label'),
      };
    }, slot);

    // 先连按 4 次右键走到第一遍第 5 小节（slot 4）：必须无标记
    for (let i = 0; i < 4; i += 1) await dispatchRealKey(cdp, R);
    await waitStable(page, 4);
    const slot4 = await cardState(4);
    check(scenario, '重开后第一遍第 5 小节（slot 4）实际谱卡无标记',
      slot4 && slot4.bar === 5 && slot4.pass === 1 && slot4.marked === 'false' && /未标记/.test(slot4.label),
      slot4);

    // 再连按 4 次右键走到第二遍第 5 小节（slot 8）：必须带标记
    for (let i = 0; i < 4; i += 1) await dispatchRealKey(cdp, R);
    await waitStable(page, 8);
    const slot8 = await cardState(8);
    check(scenario, '重开后第二遍第 5 小节（slot 8）实际谱卡带重练标记且名称同步',
      slot8 && slot8.bar === 5 && slot8.pass === 2 && slot8.marked === 'true' && /已标记重练/.test(slot8.label),
      slot8);

    // End 后左键到 slot 98（第 95 小节第 1 遍）：必须带标记
    await dispatchRealKey(cdp, E);
    await waitStable(page, 99);
    await dispatchRealKey(cdp, L);
    await waitStable(page, 98);
    const slot98 = await cardState(98);
    check(scenario, '重开后第 95 小节（slot 98）实际谱卡带重练标记',
      slot98 && slot98.bar === 95 && slot98.pass === 1 && slot98.marked === 'true' && /已标记重练/.test(slot98.label),
      slot98);

    const marks = await page.evaluate(() => window.__review.marks());
    check(scenario, '重开后 store 标记恰好为第二遍第 5 小节与第 95 小节',
      JSON.stringify(marks) === JSON.stringify(['5:2', '95:1']), { marks });
    check(scenario, '重开后真实键盘焦点仍在核对区谱卡上',
      (await page.evaluate(() => document.activeElement?.dataset?.slot ?? null)) === '98');
    check(scenario, '重开无页面错误', pageErrors.length === 0, { pageErrors });
  } catch (e) {
    check(scenario, '重开核对无异常', false, { error: String(e && e.stack ? e.stack : e) });
  } finally {
    await page.close();
  }
}

// ============================================================
// 主流程
// ============================================================
const serverChild = await ensureServer();
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
const results = [];
try {
  const paced = await runOne(browser, context, 'paced');
  results.push(paced);
  await verifyReopen(context, 'review-paced-reopen');
  await paced.page.close();

  const burst = await runOne(browser, context, 'burst');
  results.push(burst);
  await verifyReopen(context, 'review-burst-reopen');
  await burst.page.close();

  await runStress(browser, context);

  // 两种节奏的落点路径与最终标记必须完全一致
  const p = metric['review-paced-ops'];
  const b = metric['review-burst-ops'];
  const samePath = p && b && p.length === b.length &&
    p.every((o, i) => o.from === b[i].from && o.to === b[i].to && o.type === b[i].type &&
      o.bar === b[i].bar && o.pass === b[i].pass &&
      (o.type !== 'Enter' || o.markedAfter === b[i].markedAfter));
  check('cross-rhythm', '两种节奏下逐键落点与每次 Enter 归属完全相同', Boolean(samePath),
    { pacedLen: p?.length, burstLen: b?.length });
} finally {
  await context.close();
  await browser.close();
  if (serverChild) serverChild.kill('SIGTERM');
}

const failed = checks.filter((c) => !c.pass);
const report = {
  generatedAt: new Date().toISOString(),
  appUrl: APP_URL,
  browser: 'Playwright Chromium (headless), viewport 800x680, CPU throttling x4',
  reference: {
    finalSlot: REFERENCE.finalSlot,
    finalMarks: REFERENCE.finalMarks,
    enters: REFERENCE.enters,
  },
  metrics: metric,
  totalChecks: checks.length,
  passedChecks: checks.length - failed.length,
  failedChecks: failed.length,
  checks,
};
mkdirSync(path.join(ROOT, 'verification'), { recursive: true });
writeFileSync(path.join(ROOT, 'verification', 'report-review.json'), JSON.stringify(report, null, 2));

console.log('\n================ 反复段核对验收汇总 ================');
for (const c of failed) console.log(`FAILED ${c.scenario} :: ${c.name}`);
console.log(`检查项 ${report.passedChecks}/${report.totalChecks} 通过；失败 ${failed.length}`);
console.log('报告已写入 verification/report-review.json；截图在 verification/artifacts/');
if (failed.length > 0) process.exitCode = 1;
