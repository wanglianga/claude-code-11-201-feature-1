/**
 * 反复段核对区 —— 演奏顺序、键盘落点与重练标记的唯一真相源。
 *
 * 与旧台（附件 scene 1）的三点本质区别：
 * 1. 重练标记按“纸谱小节号 + 遍次”独立存储：第 5 小节的两遍演奏各有各的标记，
 *    不再像旧台那样按小节 id 存一份、两张卡一起亮。
 * 2. 键盘落点（slot）在 keydown 事件里同步更新，与 React 何时完成渲染无关；
 *    连续按键导致画面落后时，Enter 仍按此前已收到的全部方向/跳转键确定落点。
 * 3. 渲染只保留当前落点前后各两张的窗口，配合 LRU 驻留池限制在页面中的谱卡量，
 *    绝不一上来就把 100 张卡全部放进 DOM。
 *
 * 渲染通知按 rAF 合并：一帧内无论收到多少个键，只触发一次 React 提交，
 * 画面可以跳过中间落点，但逻辑落点与标记一条都不会丢。
 */

export const REVIEW_TOTAL = 100;
/** 落点前后各展示两张，靠近首尾时有几张显示几张。 */
export const REVIEW_WINDOW_RADIUS = 2;
/** LRU 驻留池容量：任一时点页面内（含隐藏保留）的谱卡上限，严格小于题设 24。 */
export const REVIEW_POOL_CAP = 16;

export interface ReviewVisit {
  /** 实际演奏顺序下标 0..99。 */
  slot: number;
  /** 纸谱小节号 1..96。 */
  bar: number;
  /** 遍次：1 = 第一遍，2 = 反复段第二遍。 */
  pass: number;
}

/** 实际演奏顺序：第 1–8 小节（第一遍）→ 第 5–8 小节（第二遍）→ 第 9–96 小节。 */
function buildVisits(): ReviewVisit[] {
  const visits: ReviewVisit[] = [];
  const push = (bar: number, pass: number): void => {
    visits.push({ slot: visits.length, bar, pass });
  };
  for (let bar = 1; bar <= 8; bar += 1) push(bar, 1);
  for (let bar = 5; bar <= 8; bar += 1) push(bar, 2);
  for (let bar = 9; bar <= 96; bar += 1) push(bar, 1);
  return visits;
}

export const REVIEW_VISITS: readonly ReviewVisit[] = buildVisits();

const clampSlot = (slot: number): number =>
  Math.max(0, Math.min(REVIEW_TOTAL - 1, Math.trunc(slot)));

export function reviewVisit(slot: number): ReviewVisit {
  return REVIEW_VISITS[clampSlot(slot)];
}

/** 当前落点的可见窗口 [起, 止]（含端点），靠近首尾自动收窄。 */
export function reviewWindow(slot: number): [number, number] {
  const s = clampSlot(slot);
  return [Math.max(0, s - REVIEW_WINDOW_RADIUS), Math.min(REVIEW_TOTAL - 1, s + REVIEW_WINDOW_RADIUS)];
}

export function reviewRange(from: number, to: number): number[] {
  const out: number[] = [];
  for (let s = from; s <= to; s += 1) out.push(s);
  return out;
}

/** 标记主键：同一小节的不同遍次是两个互相独立的键。 */
export const reviewMarkKey = (bar: number, pass: number): string => `${bar}:${pass}`;

const STORAGE_KEY = 'rehearsal:review-marks:v1';

function loadMarks(): Set<string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((x): x is string => typeof x === 'string'));
  } catch {
    return new Set();
  }
}

export type ReviewKeyName =
  | 'ArrowLeft'
  | 'ArrowRight'
  | 'PageUp'
  | 'PageDown'
  | 'Home'
  | 'End'
  | 'Enter';

const REVIEW_KEYS: readonly ReviewKeyName[] = [
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  'Enter',
];

export function isReviewKey(key: string): key is ReviewKeyName {
  return (REVIEW_KEYS as readonly string[]).includes(key);
}

export interface ReviewOp {
  seq: number;
  /** keydown 在页面单调时钟上的时刻（performance.now() 同域）。 */
  wall: number;
  type: ReviewKeyName;
  /** 按键前落点。 */
  from: number;
  /** 按键后落点（Enter 不移动，from === to）。 */
  to: number;
  bar: number;
  pass: number;
  /** 仅 Enter：动作完成后该次演奏是否带标记。 */
  markedAfter?: boolean;
}

export interface ReviewStats {
  /** 累计新装入页面的谱卡数（移除后装回照样计数）。 */
  mounts: number;
  /** 历史峰值驻留量（隐藏保留的也计）。 */
  peakResident: number;
  /** 当前驻留量。 */
  currentResident: number;
  /** 每次装卡的落点序号，供验收逐条核对。 */
  mountLog: number[];
}

/** 驻留统计由 ReviewZone 在调和驻留池时写入，验收侧同时用 MutationObserver 独立复核。 */
export const reviewStats: ReviewStats = {
  mounts: 0,
  peakResident: 0,
  currentResident: 0,
  mountLog: [],
};

export function resetReviewStats(): void {
  reviewStats.mounts = 0;
  reviewStats.peakResident = 0;
  reviewStats.currentResident = 0;
  reviewStats.mountLog = [];
}

class ReviewStore {
  /** 逻辑落点：keydown 同步改写，不等待任何渲染。 */
  slot = 0;
  /** 版本号在 rAF 合并提交时递增，供 useSyncExternalStore 触发渲染。 */
  version = 0;
  marks: Set<string> = loadMarks();
  ops: ReviewOp[] = [];
  private seq = 0;
  private listeners = new Set<() => void>();
  private rafId: number | null = null;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = (): number => this.version;

  /** 一帧内的多次按键只安排一次通知，渲染跟不上时中间画面自然被跳过。 */
  private scheduleNotify(): void {
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.version += 1;
      this.listeners.forEach((fn) => fn());
    });
  }

  /** 验收辅助：立即结算挂起的通知（正常交互不需要）。 */
  flushNow(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
      this.version += 1;
      this.listeners.forEach((fn) => fn());
    }
  }

  /** 处理一个真实按键；全部计算同步完成，渲染只负责追上最终落点。 */
  handleKey(name: ReviewKeyName): void {
    const from = this.slot;
    let to = from;
    switch (name) {
      case 'ArrowLeft':
        to = clampSlot(from - 1);
        break;
      case 'ArrowRight':
        to = clampSlot(from + 1);
        break;
      case 'PageUp':
        to = clampSlot(from - 16);
        break;
      case 'PageDown':
        to = clampSlot(from + 16);
        break;
      case 'Home':
        to = 0;
        break;
      case 'End':
        to = REVIEW_TOTAL - 1;
        break;
      case 'Enter':
        to = from;
        break;
    }
    this.slot = to;
    const visit = REVIEW_VISITS[to];
    const op: ReviewOp = {
      seq: ++this.seq,
      wall: performance.now(),
      type: name,
      from,
      to,
      bar: visit.bar,
      pass: visit.pass,
    };
    if (name === 'Enter') {
      const key = reviewMarkKey(visit.bar, visit.pass);
      if (this.marks.has(key)) this.marks.delete(key);
      else this.marks.add(key);
      this.persist();
      op.markedAfter = this.marks.has(key);
    }
    this.ops.push(op);
    this.scheduleNotify();
  }

  isMarked(slot: number): boolean {
    const v = REVIEW_VISITS[clampSlot(slot)];
    return this.marks.has(reviewMarkKey(v.bar, v.pass));
  }

  markKeys(): string[] {
    return [...this.marks].sort();
  }

  /** 鼠标/辅助技术直接点选某张谱卡：落点同步跳过去（不写入键盘操作日志，也不动标记）。 */
  selectSlot(slot: number): void {
    const to = clampSlot(slot);
    if (to === this.slot) return;
    this.slot = to;
    this.scheduleNotify();
  }

  /** 清空标记（验收用来保证每轮都从空白标记开始）。 */
  resetMarks(): void {
    this.marks.clear();
    this.persist();
    this.scheduleNotify();
  }

  private persist(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify([...this.marks]));
    } catch {
      // 隐私模式等场景下落空存储不可用：内存标记仍可完成本轮核对。
    }
  }
}

/** 全局单例：整个页面只有一个核对区状态。 */
export const reviewStore = new ReviewStore();

export interface ReviewApi {
  total: number;
  version: () => number;
  slot: () => number;
  visit: (slot: number) => ReviewVisit;
  window: (slot: number) => [number, number];
  marks: () => string[];
  isMarked: (slot: number) => boolean;
  ops: () => ReviewOp[];
  stats: () => ReviewStats;
  resetMarks: () => void;
  resetStats: () => void;
  flush: () => void;
}

export function installReviewApi(): ReviewApi {
  const api: ReviewApi = {
    total: REVIEW_TOTAL,
    version: () => reviewStore.version,
    slot: () => reviewStore.slot,
    visit: (slot) => ({ ...reviewVisit(slot) }),
    window: (slot) => reviewWindow(slot),
    marks: () => reviewStore.markKeys(),
    isMarked: (slot) => reviewStore.isMarked(slot),
    ops: () => reviewStore.ops.map((o) => ({ ...o })),
    stats: () => ({
      mounts: reviewStats.mounts,
      peakResident: reviewStats.peakResident,
      currentResident: reviewStats.currentResident,
      mountLog: [...reviewStats.mountLog],
    }),
    resetMarks: () => reviewStore.resetMarks(),
    resetStats: () => resetReviewStats(),
    flush: () => reviewStore.flushNow(),
  };
  (globalThis as unknown as { __review?: ReviewApi }).__review = api;
  return api;
}
