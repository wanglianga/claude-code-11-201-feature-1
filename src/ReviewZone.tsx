import {
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  REVIEW_POOL_CAP,
  REVIEW_TOTAL,
  REVIEW_VISITS,
  reviewRange,
  reviewStats,
  reviewStore,
  reviewWindow,
  isReviewKey,
  resetReviewStats,
  type ReviewKeyName,
} from './review';
import type { Bar } from './engine';

const expressionLabels = ['连奏', '轻收', '保持', '点奏'];

/**
 * LRU 驻留池调和（在渲染期执行，以 version 为闸门保证幂等；React 双调用同 version 不会重复计数）。
 * 先触碰当前窗口（前后各两张）保证它们驻留，再按最久未使用淘汰，容量 16。
 * 返回按 slot 排序的驻留列表：相对次序不变，React 只做插入/移除而不移动节点，
 * 与“实际新装入页面”的装卡口径一致；隐藏保留的卡仍在页面中，照计驻留量。
 */
function useResidentPool(slot: number, version: number, active: boolean): number[] {
  const poolRef = useRef<number[]>([]);
  const lastVersionRef = useRef(-1);
  const lastActiveRef = useRef(false);

  // 离开核对区：清空驻留池（下次进入重新建池、重新计装卡）。
  if (!active && lastActiveRef.current) {
    lastActiveRef.current = false;
    lastVersionRef.current = version;
    poolRef.current = [];
    reviewStats.currentResident = 0;
  }
  // 重新进入：强制下一语句按当前窗口建池。
  if (active && !lastActiveRef.current) {
    lastActiveRef.current = true;
    lastVersionRef.current = -1;
  }
  if (active && lastVersionRef.current !== version) {
    lastVersionRef.current = version;
    const [from, to] = reviewWindow(slot);
    const next = [...poolRef.current];
    for (const s of reviewRange(from, to)) {
      const idx = next.indexOf(s);
      if (idx >= 0) {
        next.splice(idx, 1);
      } else {
        reviewStats.mounts += 1;
        reviewStats.mountLog.push(s);
      }
      next.push(s);
    }
    while (next.length > REVIEW_POOL_CAP) next.shift();
    poolRef.current = next;
    reviewStats.currentResident = next.length;
    reviewStats.peakResident = Math.max(reviewStats.peakResident, next.length);
  }
  // Hook 必须无条件调用，不能在分支里提前 return。
  return useMemo(
    () => (active ? [...poolRef.current].sort((a, b) => a - b) : []),
    [active, version, slot],
  );
}

interface ReviewCardProps {
  slot: number;
  bar: Bar;
  pass: number;
  current: boolean;
  marked: boolean;
  hidden: boolean;
}

/** 单张演奏位置谱卡：真实音符（几何与主谱台一致）+ 纸谱编号 + 遍次 + 该次演奏的标记。 */
const ReviewCard = memo(function ReviewCard({
  slot,
  bar,
  pass,
  current,
  marked,
  hidden,
}: ReviewCardProps) {
  const [barNo, labelIndex, pitches] = bar;
  const markText = marked ? '已标记重练' : '未标记';
  return (
    <button
      type="button"
      className="rv-card"
      data-slot={slot}
      data-bar={barNo}
      data-pass={pass}
      data-marked={marked ? 'true' : 'false'}
      data-current={current ? 'true' : 'false'}
      aria-current={current ? 'true' : undefined}
      aria-label={`纸谱第 ${barNo} 小节，第 ${pass} 遍，${markText}`}
      tabIndex={current ? 0 : -1}
      hidden={hidden}
      onClick={() => reviewStore.selectSlot(slot)}
    >
      <b className="rv-head">
        第 {barNo} 小节 · 第 {pass} 遍
      </b>
      <span className="rv-expr">{expressionLabels[labelIndex]}</span>
      <span className="staff" aria-hidden="true">
        {pitches.map((pitch, index) => (
          <i
            className="note"
            data-pitch={pitch}
            data-note-index={index}
            key={index}
            style={{ left: 7 + 8 * index, top: 44 - 3 * pitch }}
          />
        ))}
      </span>
      <span className={`rv-mark${marked ? ' on' : ''}`} data-on={marked ? 'true' : 'false'}>
        {marked ? '需重练' : '未标记'}
      </span>
    </button>
  );
});

interface ReviewZoneProps {
  score: Bar[] | undefined;
}

/**
 * 反复段核对区。
 * 键盘监听挂在核对区容器上、焦点在区内谱卡间 roving：进入后真实焦点离开入口按钮；
 * 落点由 reviewStore 在 keydown 同步结算，渲染经 rAF 合帧只追最终落点，
 * 画面可以跳过中间落点，但 Enter 永远按已收到的全部按键落到正确演奏位置。
 */
function ReviewZoneImpl({ score }: ReviewZoneProps) {
  const version = useSyncExternalStore(reviewStore.subscribe, reviewStore.getSnapshot);
  const [open, setOpen] = useState(false);
  const slot = reviewStore.slot;
  const scoreReady = Boolean(score && score.length >= 96);
  const active = open && scoreReady;
  const resident = useResidentPool(slot, version, active);
  const [from, to] = reviewWindow(slot);
  const listRef = useRef<HTMLDivElement>(null);
  const openBtnRef = useRef<HTMLButtonElement>(null);
  const wasOpenRef = useRef(false);

  const markedSet = useMemo(() => {
    void version; // 标记变化同样推高 version
    const set = new Set<number>();
    for (const s of resident) if (reviewStore.isMarked(s)) set.add(s);
    return set;
  }, [resident, version]);

  // 进入核对区或落点变化后，把真实键盘焦点放到当前演奏位置的谱卡上；
  // 退出核对时把焦点还给入口按钮（首次加载不抢焦点）。
  useLayoutEffect(() => {
    if (!active) {
      if (wasOpenRef.current) openBtnRef.current?.focus();
      wasOpenRef.current = open;
      return;
    }
    wasOpenRef.current = open;
    const el = listRef.current?.querySelector<HTMLElement>(
      `[data-slot="${slot}"]:not([hidden])`,
    );
    el?.focus();
  }, [active, open, slot, version]);

  const currentVisit = REVIEW_VISITS[slot];
  const currentMarked = reviewStore.isMarked(slot);

  return (
    <section
      id="review-zone"
      className="review-zone"
      aria-label="反复段核对区"
      data-open={active ? 'true' : 'false'}
      onKeyDown={(e) => {
        if (!active || !isReviewKey(e.key)) return;
        e.preventDefault();
        reviewStore.handleKey(e.key as ReviewKeyName);
      }}
    >
      <header className="rv-head-bar">
        <h2>反复段核对（1–8 · 5–8 第二遍 · 9–96）</h2>
        {!active && (
          <button
            ref={openBtnRef}
            id="review-open"
            type="button"
            disabled={!scoreReady}
            onClick={() => {
              resetReviewStats(); // 以“进入核对区、第一次完整出画”为装卡统计起点
              setOpen(true);
            }}
          >
            进入核对区
          </button>
        )}
        {active && (
          <button
            id="review-close"
            type="button"
            onClick={() => setOpen(false)}
          >
            退出核对
          </button>
        )}
      </header>

      {!active ? (
        <p className="rv-pending">
          进入后用左右键逐个移动，PageUp/PageDown 沿实际演奏顺序跳 16 个位置，Home/End
          到首尾（越界停在首尾），Enter 在当前演奏位置加/取消重练标记。
        </p>
      ) : (
        <>
          <output
            id="review-cursor"
            className="rv-cursor"
            data-slot={slot}
            data-version={version}
            data-bar={currentVisit.bar}
            data-pass={currentVisit.pass}
            data-marked={currentMarked ? 'true' : 'false'}
            aria-live="off"
          >
            第 {slot + 1} / {REVIEW_TOTAL} 项 · 纸谱第 {currentVisit.bar} 小节 · 第{' '}
            {currentVisit.pass} 遍 · {currentMarked ? '已标记重练' : '未标记'}
          </output>
          <div
            ref={listRef}
            id="review-cards"
            className="rv-cards"
            role="group"
            aria-label="当前演奏位置前后各两次演奏的谱卡"
          >
            {resident.map((s) => {
              const v = REVIEW_VISITS[s];
              const bar = score?.[v.bar - 1];
              if (!bar) return null;
              return (
                <ReviewCard
                  key={s}
                  slot={s}
                  bar={bar}
                  pass={v.pass}
                  current={s === slot}
                  marked={markedSet.has(s)}
                  hidden={s < from || s > to}
                />
              );
            })}
          </div>
          <p className="rv-hint">
            共 {REVIEW_TOTAL} 个演奏位置；重练标记按“小节 + 遍次”各自独立，浏览器重开后仍保留。
          </p>
        </>
      )}
    </section>
  );
}

export const ReviewZone = memo(ReviewZoneImpl);
