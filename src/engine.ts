/**
 * RehearsalEngine —— 排练谱台的唯一时序真相源。
 *
 * 设计要点（对应题目验收语义）：
 * 1. 不用 setInterval 按回调次数 +1 推进。位置由 performance.now() 与“时间线段”
 *    解析计算：每一段记录 { wall0, pos0, period }，表示在浏览器单调时钟 wall0
 *    时刻，连续拍位置为 pos0（单位：拍，整数部分即当前拍序号），之后每 period
 *    毫秒走过一拍。
 * 2. 浏览器主线程被投影卡顿阻塞几百毫秒时，定时器回调虽然迟到，但恢复后的第一次
 *    sync 会按排练时间一次性算出所有已经越过的拍首，全部写入核对单，并直接把画面
 *    跳到“出画时实际正在演奏的拍”，绝不逐拍补放。
 * 3. 改速只重建当前线段的周期，连续位置 pos 保持不变 => 当前拍已走过的比例保留。
 * 4. 暂停在操作时刻结算位置并冻结；恢复时从冻结位置开新线段，暂停墙钟时间不计入。
 * 5. 主动定位（seek）把位置跳到所选小节第一拍（全局拍序号 (bar-1)*4），单独打
 *    kind='seek' 标记；定位之前的记录全部保留，定位越过的小节不产生任何记录。
 * 6. 跟拍调度只有一条自链 setTimeout（任意时刻至多一个待发回调），每次触发结算
 *    到下一个拍首；回调数与实际拍首次数同阶，满足回调预算。
 */

export type EditionId = 'A' | 'B';

/** 谱面小节元组：[小节号, 表情标记索引, 音高序列（0..11）]。 */
export type Bar = [number, number, number[]];

export const BARS_PER_EDITION = 96;
export const BEATS_PER_BAR = 4;
export const GROUP_SIZE = 16;
/** 全局拍序号范围 0..383（第 96 小节第 4 拍）。 */
export const LAST_BEAT = BARS_PER_EDITION * BEATS_PER_BAR - 1;
export const MAX_CHECKLIST = 24;
export const PERIODS = [240, 400, 160] as const;
export type PeriodMs = (typeof PERIODS)[number];

export type RecordKind = 'start' | 'advance' | 'seek';

export interface BeatRecord {
  /** 全局拍序号（从谱面第 1 小节第 1 拍的 0 开始）。 */
  beat: number;
  /** 小节号 1..96。 */
  bar: number;
  /** 小节内拍号 1..4。 */
  beatInBar: number;
  /** 该拍首在浏览器单调时钟上的“排定时刻”（performance.now() 同域）。 */
  startAbs: number;
  /** 拍首相对本次演奏起点（首次开始）的墙钟毫秒；暂停时长也包含在该坐标内。 */
  t: number;
  kind: RecordKind;
  /** seek 序号（仅 kind='seek'）。 */
  seekSeq?: number;
  /** 该拍首是否落在某次主线程阻塞区间内（即画面漏画的拍）。 */
  missed?: boolean;
}

export type OpType =
  | 'start'
  | 'idle-seek'
  | 'pause'
  | 'resume'
  | 'period'
  | 'seek'
  | 'edition'
  | 'checklist-open'
  | 'block-arm'
  | 'block-start'
  | 'block-end';

export interface OpEvent {
  seq: number;
  type: OpType;
  /** performance.now() 单调毫秒。 */
  wall: number;
  /** 相对本次起点的毫秒；起点之前的事件为 null。 */
  rel: number | null;
  detail?: Record<string, unknown>;
}

export interface BlockInterval {
  startAbs: number;
  endAbs: number | null;
  durationMs: number;
  actualDurationMs?: number;
}

export interface FrameEvent {
  /** React 提交后 useLayoutEffect 记录的 DOM 呈现时刻。 */
  wall: number;
  beat: number;
  bar: number;
  beatInBar: number;
  edition: EditionId;
  activeBarDom: number | null;
  /** 同一提交中 #status 实际渲染的 data-* 属性（验收锚点）。 */
  statusBeat: string | null;
  statusBar: string | null;
  statusBeatInBar: string | null;
  /** 当前高亮小节 DOM 中实际渲染出的音高序列（与谱源核对用）。 */
  pitches: number[];
}

export interface EngineStats {
  /** 为跟拍链主动注册的 setTimeout 次数。 */
  chainRegistered: number;
  /** 跟拍链回调实际执行次数。 */
  chainExecuted: number;
  /** 因换代/被取代而未执行的链回调代数。 */
  chainSuperseded: number;
  /** 阻塞注入定时器注册次数（验收工具用，不属于跟拍链）。 */
  blockTimersRegistered: number;
  /** sync/advance 结算次数。 */
  syncCalls: number;
}

export interface StateView {
  sessionStarted: boolean;
  running: boolean;
  ended: boolean;
  beat: number;
  bar: number;
  beatInBar: number;
  /** 当前拍内已走过比例 [0,1)。 */
  frac: number;
  period: number;
  edition: EditionId;
  targetBar: number;
  originAbs: number | null;
  recordCount: number;
  visibleCount: number;
  version: number;
}

export interface BlockPlan {
  offsetMs: number;
  durationMs: number;
  armWall: number;
  /** 第 16 小节末拍（全局拍 63）结束、即全局拍 64 拍首的排定时刻。 */
  targetEndAbs: number;
  plannedStartAbs: number;
  delayMs: number;
}

interface Segment {
  wall0: number;
  pos0: number;
  period: number;
}

const EPS = 1e-7;

export function beatToBar(beat: number): { bar: number; beatInBar: number } {
  const b = Math.max(0, Math.min(LAST_BEAT, Math.floor(beat)));
  return { bar: Math.floor(b / BEATS_PER_BAR) + 1, beatInBar: (b % BEATS_PER_BAR) + 1 };
}

export class RehearsalEngine {
  version = 0;

  private listeners = new Set<() => void>();

  // —— 会话与位置状态 ——
  private sessionStarted = false;
  private running = false;
  private ended = false;
  private period: PeriodMs = 240;
  private edition: EditionId = 'A';
  private targetBar = 16;
  /** 未开始时定位下拉所选小节对应的待起拍位置。 */
  private pendingBeat = (16 - 1) * BEATS_PER_BAR;
  private originAbs: number | null = null;

  /** 当前时间线段（仅 running 时存在）。 */
  private seg: Segment | null = null;
  /** 暂停时冻结的连续拍位置。 */
  private frozenPos = this.pendingBeat;
  /** 已产生拍首记录的最大全局拍序号。 */
  private lastEmittedBeat = this.pendingBeat;
  /** 当前对外显示的整数拍（idle/暂停时也有确定值）。 */
  private displayBeat = this.pendingBeat;
  private displayFrac = 0;

  // —— 记录 ——
  private records: BeatRecord[] = [];
  private ops: OpEvent[] = [];
  private blocks: BlockInterval[] = [];
  private frames: FrameEvent[] = [];
  private seekSeq = 0;
  private opSeq = 0;

  // —— 跟拍调度链 ——
  private chainTimer: ReturnType<typeof setTimeout> | null = null;
  private chainGen = 0;
  readonly stats: EngineStats = {
    chainRegistered: 0,
    chainExecuted: 0,
    chainSuperseded: 0,
    blockTimersRegistered: 0,
    syncCalls: 0,
  };

  // —— 阻塞注入（验收钩子）——
  private blockTimer: ReturnType<typeof setTimeout> | null = null;
  private blockDoneResolve: ((b: BlockInterval) => void) | null = null;
  private blockDonePromise: Promise<BlockInterval> | null = null;
  /** 最近一次阻塞结果：允许阻塞结束后才到达的 waitBlock() 仍拿到区间记录。 */
  private lastBlockResult: BlockInterval | null = null;

  // ============ 订阅 ============
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private notify(): void {
    this.version += 1;
    this.listeners.forEach((fn) => fn());
  }

  // ============ 日志 ============
  private pushOp(type: OpType, wall: number, detail?: Record<string, unknown>): OpEvent {
    const op: OpEvent = {
      seq: ++this.opSeq,
      type,
      wall,
      rel: this.originAbs !== null ? wall - this.originAbs : null,
      detail,
    };
    this.ops.push(op);
    return op;
  }

  private addRecord(beat: number, startAbs: number, kind: RecordKind, seekSeq?: number): BeatRecord {
    const { bar, beatInBar } = beatToBar(beat);
    const rec: BeatRecord = {
      beat,
      bar,
      beatInBar,
      startAbs,
      t: this.originAbs !== null ? startAbs - this.originAbs : 0,
      kind,
      seekSeq,
    };
    this.records.push(rec);
    return rec;
  }

  /** 依据已记录的阻塞区间，给记录补 missed 标记（dump 时调用）。 */
  private annotateMissed(): void {
    for (const r of this.records) {
      r.missed = this.blocks.some(
        (b) => b.endAbs !== null && r.startAbs >= b.startAbs - EPS && r.startAbs <= b.endAbs + EPS,
      );
    }
  }

  // ============ 时间结算 ============
  /**
   * 按当前线段把时钟推进到 now：
   *  - 解析出连续位置 pos；
   *  - 把越过的每个整数拍首按线段公式计算“排定时刻”并记录（可能一次补多条）；
   *  - 用 now 重建线段锚点。
   */
  private advance(now: number): void {
    this.stats.syncCalls += 1;
    if (!this.running || !this.seg) return;
    const { wall0, pos0, period } = this.seg;
    const pos = pos0 + (now - wall0) / period;

    const maxK = Math.min(LAST_BEAT, Math.floor(pos + EPS));
    let k = this.lastEmittedBeat + 1;
    while (k <= maxK) {
      const startAbs = wall0 + (k - pos0) * period;
      this.addRecord(k, startAbs, 'advance');
      k += 1;
    }
    if (maxK > this.lastEmittedBeat) this.lastEmittedBeat = maxK;

    this.seg = { wall0: now, pos0: pos, period };
    this.displayBeat = Math.max(0, Math.min(LAST_BEAT, Math.floor(pos + EPS)));
    this.displayFrac = pos - this.displayBeat;

    if (pos >= LAST_BEAT + 1 - EPS) {
      this.running = false;
      this.ended = true;
      this.frozenPos = LAST_BEAT + 1;
      this.clearChain();
    }
  }

  /** 结算到 now 并刷新对外显示（供动作与回调使用）。 */
  sync(now: number = performance.now()): void {
    this.advance(now);
  }

  // ============ 跟拍链调度 ============
  private clearChain(): void {
    this.chainGen += 1;
    if (this.chainTimer !== null) {
      clearTimeout(this.chainTimer);
      this.chainTimer = null;
    }
  }

  /**
   * 安排下一个拍首回调。回调目标取“下一个尚未记录的拍首”的排定墙钟时刻，
   * 并加一个很小的唤醒保护（GUARD_MS）：setTimeout 调度存在亚毫秒~数毫秒抖动，
   * 加保护后回调必然在拍首之后结算，画面不会提前于拍首；实际高亮延迟只有保护量
   * 加一次轻量 React 提交（4x CPU 降速下也远小于 100ms 上界）。
   * 晚到的回调（如主线程阻塞后）由 advance 一次性追平所有越过的拍。
   */
  private static readonly CHAIN_GUARD_MS = 6;

  private scheduleChain(): void {
    this.clearChain();
    if (!this.running || !this.seg) return;
    const nextK = this.lastEmittedBeat + 1;
    if (nextK > LAST_BEAT) {
      this.running = false;
      this.ended = true;
      return;
    }
    const { wall0, pos0, period } = this.seg;
    const boundaryAbs = wall0 + (nextK - pos0) * period;
    const delay = Math.max(
      0,
      boundaryAbs - performance.now() + RehearsalEngine.CHAIN_GUARD_MS,
    );
    const gen = this.chainGen;
    this.stats.chainRegistered += 1;
    this.chainTimer = setTimeout(() => {
      this.chainTimer = null;
      if (gen !== this.chainGen) {
        this.stats.chainSuperseded += 1;
        return;
      }
      this.stats.chainExecuted += 1;
      this.advance(performance.now());
      // advance 可能已结束演奏；否则为下一拍重新挂链。
      if (this.running) this.scheduleChain();
      this.notify();
    }, delay);
  }

  // ============ 对外动作 ============
  /** 传输键：未开始 => 从所选小节第一拍起拍；演奏中 => 暂停；暂停 => 恢复。 */
  toggleTransport(): void {
    const now = performance.now();
    if (!this.sessionStarted) {
      this.startSession(now);
      return;
    }
    if (this.running) this.pause(now);
    else if (!this.ended) this.resume(now);
  }

  /** 首次开始：以当前目标小节第一拍为本次起点，产生 start 记录（t=0）。 */
  private startSession(now: number): void {
    const beat = this.pendingBeat;
    this.sessionStarted = true;
    this.originAbs = now;
    this.records = [];
    this.ops = [];
    this.blocks = [];
    this.frames = [];
    this.seekSeq = 0;
    this.opSeq = 0;
    this.ended = false;
    this.period = this.period; // 保留下拉中选定的拍长（默认 240）

    this.lastEmittedBeat = beat;
    this.displayBeat = beat;
    this.displayFrac = 0;
    this.frozenPos = beat;
    this.addRecord(beat, now, 'start');
    this.pushOp('start', now, {
      bar: beatToBar(beat).bar,
      beat,
      beatInBar: 1,
      period: this.period,
      targetBar: this.targetBar,
    });

    this.running = true;
    this.seg = { wall0: now, pos0: beat, period: this.period };
    this.scheduleChain();
    this.notify();
  }

  private pause(now: number): void {
    if (!this.running) return;
    this.advance(now); // 先结算到点击时刻（可能恰好越过拍首）
    this.running = false;
    this.frozenPos = this.seg ? this.seg.pos0 : this.displayBeat;
    this.seg = null;
    this.clearChain();
    this.pushOp('pause', now, {
      beat: this.displayBeat,
      bar: this.barOf(this.displayBeat),
      beatInBar: this.beatInBarOf(this.displayBeat),
      frac: this.displayFrac,
      frozenPos: this.frozenPos,
      period: this.period,
    });
    this.notify();
  }

  private resume(now: number): void {
    if (this.running || this.ended) return;
    this.running = true;
    this.seg = { wall0: now, pos0: this.frozenPos, period: this.period };
    this.pushOp('resume', now, {
      beat: this.displayBeat,
      frac: this.displayFrac,
      period: this.period,
    });
    this.scheduleChain();
    this.notify();
  }

  /** 改拍长：保留当前拍已走过的比例（连续 pos 不变，只换线段周期）。 */
  setPeriod(p: number): void {
    if (!PERIODS.includes(p as PeriodMs)) return;
    const now = performance.now();
    const changed = this.period !== p;
    this.period = p as PeriodMs;
    this.pushOp('period', now, { period: p, changed });
    if (this.running && this.seg) {
      this.advance(now); // 用旧周期结算到此刻
      if (this.running && this.seg) {
        // 同一连续位置、同一墙钟锚点，仅替换周期 => 拍内比例原样保留。
        this.seg = { wall0: now, pos0: this.seg.pos0, period: p };
        this.scheduleChain();
      }
    }
    this.notify();
  }

  /**
   * 指挥主动定位到所选小节第一拍。
   * 会话未开始时只设定待起拍位置（不产生核对单记录）；
   * 会话中（无论演奏/暂停）立即从该拍重新起拍并打 seek 标记。
   */
  seekToBar(bar: number): void {
    const clamped = Math.max(1, Math.min(BARS_PER_EDITION, Math.floor(bar)));
    const beat = (clamped - 1) * BEATS_PER_BAR;
    const now = performance.now();
    this.targetBar = clamped;
    this.pendingBeat = beat;

    if (!this.sessionStarted) {
      this.displayBeat = beat;
      this.displayFrac = 0;
      this.frozenPos = beat;
      this.lastEmittedBeat = beat;
      this.pushOp('idle-seek', now, { bar: clamped, beat });
      this.notify();
      return;
    }

    if (this.running) this.advance(now); // 定位前先结清已经经过的拍
    this.seekSeq += 1;
    this.lastEmittedBeat = beat;
    this.displayBeat = beat;
    this.displayFrac = 0;
    this.frozenPos = beat;
    this.addRecord(beat, now, 'seek', this.seekSeq);
    this.pushOp('seek', now, {
      bar: clamped,
      beat,
      seekSeq: this.seekSeq,
      running: this.running,
      period: this.period,
    });

    if (this.running) {
      this.seg = { wall0: now, pos0: beat, period: this.period };
      this.scheduleChain();
    } else {
      this.seg = null;
      this.clearChain();
    }
    this.notify();
  }

  /** 换谱只换谱面版本，不改变任何演奏位置/时钟/记录。 */
  setEdition(e: EditionId): void {
    if (e !== 'A' && e !== 'B') return;
    const now = performance.now();
    this.edition = e;
    this.pushOp('edition', now, { edition: e });
    this.notify();
  }

  /**
   * 助理打开核对单（记录操作时刻与当时最后一条，供 120ms 核对判定）。
   * 打开是一次观察动作：先把排练时钟同步结算到打开瞬间，确保即使跟拍链的保护
   * 回调因主线程繁忙略有迟到，核对单也立即包含“打开时已经开始的最新一拍”。
   */
  openChecklist(): void {
    const now = performance.now();
    this.advance(now);
    const visible = this.getVisibleRecords();
    const last = visible[visible.length - 1];
    this.pushOp('checklist-open', now, {
      rowCount: visible.length,
      lastBeat: last ? last.beat : null,
      lastBar: last ? last.bar : null,
      lastBeatInBar: last ? last.beatInBar : null,
    });
    this.notify();
  }

  recordFrame(f: Omit<FrameEvent, 'wall'>): void {
    this.frames.push({ ...f, wall: performance.now() });
  }

  // ============ 验收钩子：投影卡顿注入 ============
  /**
   * 以“第 16 小节末拍结束时刻（=全局拍 64 拍首）”为基准安排一次 420ms 主线程
   * 阻塞。offsetMs=-80 表示在该结束前约 80ms 开始，+80 表示结束后约 80ms。
   * 阻塞本身是一个纯忙等长任务，不触碰引擎定时器，恢复后由跟拍链迟到回调结算，
   * 与真实“投影电脑无法出画”路径一致。
   */
  armBlock(cfg: { offsetMs: number; durationMs?: number }): BlockPlan {
    const durationMs = cfg.durationMs ?? 420;
    if (!this.running || !this.seg) throw new Error('armBlock 需要在演奏中调用');
    const targetBeat = 64; // 第 16 小节第 4 拍（beat=63）结束 => beat=64 开始
    if (targetBeat <= this.lastEmittedBeat) {
      throw new Error(`目标拍 ${targetBeat} 已越过，无法按第16小节末拍定位阻塞`);
    }
    const { wall0, pos0, period } = this.seg;
    const targetEndAbs = wall0 + (targetBeat - pos0) * period;
    const plannedStartAbs = targetEndAbs + cfg.offsetMs;
    const armWall = performance.now();
    const delayMs = Math.max(0, plannedStartAbs - armWall);

    this.stats.blockTimersRegistered += 1;
    this.lastBlockResult = null;
    this.blockDonePromise = new Promise<BlockInterval>((resolve) => {
      this.blockDoneResolve = resolve;
    });

    const plan: BlockPlan = {
      offsetMs: cfg.offsetMs,
      durationMs,
      armWall,
      targetEndAbs,
      plannedStartAbs,
      delayMs,
    };
    this.pushOp('block-arm', armWall, plan as unknown as Record<string, unknown>);

    this.blockTimer = setTimeout(() => {
      this.blockTimer = null;
      const startAbs = performance.now();
      this.pushOp('block-start', startAbs, { durationMs });
      const interval: BlockInterval = { startAbs, endAbs: null, durationMs };
      this.blocks.push(interval);

      // 纯墙钟忙等：CPU 降速只会让循环迭代变少，退出时刻仍以真实时钟为准。
      const endTarget = startAbs + durationMs;
      // eslint-disable-next-line no-empty
      while (performance.now() < endTarget) {
        /* 阻塞主线程，模拟投影电脑无法更新画面 */
      }
      const endAbs = performance.now();
      interval.endAbs = endAbs;
      interval.actualDurationMs = endAbs - startAbs;
      this.pushOp('block-end', endAbs, {
        startAbs,
        endAbs,
        durationMs,
        actualDurationMs: interval.actualDurationMs,
      });
      this.lastBlockResult = interval;
      this.blockDoneResolve?.(interval);
      this.blockDoneResolve = null;
      // 故意保留 blockDonePromise：迟到的 waitBlock() 仍可 await 到同一结果。
    }, delayMs);

    return plan;
  }

  waitBlock(): Promise<BlockInterval> {
    if (this.blockDonePromise) return this.blockDonePromise;
    if (this.lastBlockResult) return Promise.resolve(this.lastBlockResult);
    return Promise.reject(new Error('没有已安排的阻塞'));
  }

  // ============ 读取 ============
  private barOf(beat: number): number {
    return beatToBar(beat).bar;
  }
  private beatInBarOf(beat: number): number {
    return beatToBar(beat).beatInBar;
  }

  getState(): StateView {
    let beat = this.displayBeat;
    let frac = this.displayFrac;
    if (this.running && this.seg) {
      const pos = this.seg.pos0 + (performance.now() - this.seg.wall0) / this.seg.period;
      beat = Math.max(0, Math.min(LAST_BEAT, Math.floor(pos + EPS)));
      frac = pos - beat;
    } else if (!this.sessionStarted) {
      beat = this.pendingBeat;
      frac = 0;
    } else if (!this.running) {
      beat = Math.max(0, Math.min(LAST_BEAT, Math.floor(this.frozenPos + EPS)));
      frac = this.frozenPos - beat;
    }
    const { bar, beatInBar } = beatToBar(beat);
    return {
      sessionStarted: this.sessionStarted,
      running: this.running,
      ended: this.ended,
      beat,
      bar,
      beatInBar,
      frac: Math.max(0, Math.min(1, frac)),
      period: this.period,
      edition: this.edition,
      targetBar: this.targetBar,
      originAbs: this.originAbs,
      recordCount: this.records.length,
      visibleCount: Math.min(MAX_CHECKLIST, this.records.length),
      version: this.version,
    };
  }

  getRecords(): BeatRecord[] {
    this.annotateMissed();
    return this.records.map((r) => ({ ...r }));
  }

  getVisibleRecords(): BeatRecord[] {
    this.annotateMissed();
    return this.records.slice(-MAX_CHECKLIST).map((r) => ({ ...r }));
  }

  getOps(): OpEvent[] {
    return this.ops.map((o) => ({ ...o, detail: o.detail ? { ...o.detail } : undefined }));
  }

  getBlocks(): BlockInterval[] {
    return this.blocks.map((b) => ({ ...b }));
  }

  getFrames(): FrameEvent[] {
    return this.frames.map((f) => ({ ...f, pitches: [...f.pitches] }));
  }

  dump() {
    this.annotateMissed();
    return {
      state: this.getState(),
      originAbs: this.originAbs,
      records: this.getRecords(),
      visible: this.getVisibleRecords(),
      ops: this.getOps(),
      blocks: this.getBlocks(),
      frames: this.getFrames(),
      stats: { ...this.stats },
    };
  }
}

/** 全局单例：整个页面只有一个排练时钟。 */
export const engine = new RehearsalEngine();

export interface RehearsalApi {
  engine: RehearsalEngine;
  getState: () => StateView;
  getRecords: () => BeatRecord[];
  getVisible: () => BeatRecord[];
  getOps: () => OpEvent[];
  getBlocks: () => BlockInterval[];
  getFrames: () => FrameEvent[];
  getStats: () => EngineStats;
  dump: () => ReturnType<RehearsalEngine['dump']>;
  toggle: () => void;
  setPeriod: (p: number) => void;
  seekBar: (bar: number) => void;
  setEdition: (e: EditionId) => void;
  openChecklist: () => void;
  armBlock: (cfg: { offsetMs: number; durationMs?: number }) => BlockPlan;
  waitBlock: () => Promise<BlockInterval>;
}

export function installRehearsalApi(): RehearsalApi {
  const api: RehearsalApi = {
    engine,
    getState: () => engine.getState(),
    getRecords: () => engine.getRecords(),
    getVisible: () => engine.getVisibleRecords(),
    getOps: () => engine.getOps(),
    getBlocks: () => engine.getBlocks(),
    getFrames: () => engine.getFrames(),
    getStats: () => ({ ...engine.stats }),
    dump: () => engine.dump(),
    toggle: () => engine.toggleTransport(),
    setPeriod: (p) => engine.setPeriod(p),
    seekBar: (bar) => engine.seekToBar(bar),
    setEdition: (e) => engine.setEdition(e),
    openChecklist: () => engine.openChecklist(),
    armBlock: (cfg) => engine.armBlock(cfg),
    waitBlock: () => engine.waitBlock(),
  };
  (globalThis as unknown as { __rehearsal?: RehearsalApi }).__rehearsal = api;
  return api;
}
