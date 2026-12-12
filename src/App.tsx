import { memo, useEffect, useLayoutEffect, useReducer, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  engine,
  MAX_CHECKLIST,
  PERIODS,
  type BeatRecord,
  type Bar,
  type EditionId,
} from './engine';
import { ReviewZone } from './ReviewZone';

const labels = ['连奏', '轻收', '保持', '点奏'];
const TARGET_BARS = Array.from({ length: 96 }, (_, i) => i + 1);

const assetBase = import.meta.env.BASE_URL;
const scoreUrl = (edition: EditionId) => `${assetBase}scores/${edition}-frozen.json`;

/** 让引擎每次提交都同步触发一次 React 渲染并提交 DOM（保证拍点高亮延迟最小）。 */
function useEngineVersion(): number {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() =>
    engine.subscribe(() => {
      flushSync(() => force());
    }),
  []);
  return engine.version;
}

interface ScoreRowProps {
  bar: Bar;
  active: boolean;
  beatInBar: number;
}

/** 单个小节谱面：音符几何严格沿用复现附件（left=7+8×index，top=44−3×pitch）。 */
const ScoreRow = memo(function ScoreRow({ bar, active, beatInBar }: ScoreRowProps) {
  const [barNo, labelIndex, pitches] = bar;
  return (
    <article
      data-bar={barNo}
      className={active ? 'active' : ''}
      data-active={active ? 'true' : 'false'}
      data-current-beat={active ? beatInBar : undefined}
    >
      <b className="bar-title">
        {barNo} / {labels[labelIndex]}
      </b>
      <div className="staff" aria-label={`第 ${barNo} 小节音符`}>
        {pitches.map((pitch, index) => (
          <i
            className="note"
            data-pitch={pitch}
            data-note-index={index}
            key={index}
            style={{ left: 7 + 8 * index, top: 44 - 3 * pitch }}
          />
        ))}
        {active && (
          <span
            id="marker"
            data-beat-slot={beatInBar - 1}
            aria-hidden="true"
            style={{ left: `${(beatInBar - 1) * 26.75}px` }}
          />
        )}
      </div>
      <div className="beat-cells" aria-hidden="true">
        {[1, 2, 3, 4].map((b) => (
          <i
            key={b}
            className={active && b === beatInBar ? 'beat-cell on' : 'beat-cell'}
            data-beat-slot={b - 1}
            data-on={active && b === beatInBar ? 'true' : 'false'}
          />
        ))}
      </div>
    </article>
  );
});

function ChecklistRow({ rec, seq }: { rec: BeatRecord; seq: number }) {
  const classes = ['ck-row'];
  if (rec.kind === 'seek') classes.push('is-seek');
  if (rec.missed) classes.push('is-missed');
  return (
    <li
      className={classes.join(' ')}
      data-seq={seq}
      data-beat-index={rec.beat}
      data-bar={rec.bar}
      data-beat={rec.beatInBar}
      data-time={rec.t}
      data-kind={rec.kind}
      data-seek={rec.kind === 'seek' ? '1' : '0'}
      data-missed={rec.missed ? '1' : '0'}
    >
      <span className="ck-seq">#{seq}</span>
      <span className="ck-loc">
        第 {rec.bar} 小节 · 第 {rec.beatInBar} 拍
      </span>
      <span className="ck-time">+{Math.round(rec.t)} ms</span>
      {rec.kind === 'start' && <span className="ck-tag tag-start">起点</span>}
      {rec.kind === 'seek' && <span className="ck-tag tag-seek">主动定位</span>}
      {rec.missed && <span className="ck-tag tag-missed">漏画</span>}
    </li>
  );
}

export default function App() {
  useEngineVersion();
  const state = engine.getState();

  const [editions, setEditions] = useState<Partial<Record<EditionId, Bar[]>>>({});
  const [loadError, setLoadError] = useState('');
  const [targetBar, setTargetBar] = useState(16);
  const [checklistOpen, setChecklistOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    Promise.all(
      (['A', 'B'] as EditionId[]).map(async (edition) => {
        const res = await fetch(scoreUrl(edition));
        if (!res.ok) throw new Error(`${edition} 谱源 HTTP ${res.status}`);
        return [edition, (await res.json()) as Bar[]] as const;
      }),
    )
      .then((entries) => {
        if (cancelled) return;
        setEditions(Object.fromEntries(entries) as Partial<Record<EditionId, Bar[]>>);
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : '谱源不可用');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 每次提交都留下一帧“实际呈现”记录：时刻 + 当前高亮小节真实渲染的音高。
  useLayoutEffect(() => {
    const activeEl = document.querySelector<HTMLElement>('#score article.active');
    const statusEl = document.getElementById('status');
    const pitches = activeEl
      ? Array.from(activeEl.querySelectorAll<HTMLElement>('.note')).map((n) => Number(n.dataset.pitch))
      : [];
    engine.recordFrame({
      beat: state.beat,
      bar: state.bar,
      beatInBar: state.beatInBar,
      edition: state.edition,
      activeBarDom: activeEl ? Number(activeEl.dataset.bar) : null,
      statusBeat: statusEl?.dataset.beat ?? null,
      statusBar: statusEl?.dataset.bar ?? null,
      statusBeatInBar: statusEl?.dataset.beatInBar ?? null,
      pitches,
    });
  });

  const score = editions[state.edition];
  const groupIndex = Math.floor((state.bar - 1) / 16);
  const groupStart = groupIndex * 16 + 1;
  const groupEnd = Math.min(96, groupStart + 15);
  const rows = (score ?? []).slice(groupIndex * 16, groupIndex * 16 + 16);
  const ready = rows.length === 16 ? state.edition : '';

  const visible = engine.getVisibleRecords();
  const totalRecords = engine.getRecords().length;

  const transportLabel = !state.sessionStarted
    ? '开始'
    : state.running
      ? '暂停'
      : state.ended
        ? '已结束'
        : '继续';
  const statusText = !state.sessionStarted
    ? `第 ${state.bar} 小节 / 第 ${state.beatInBar} 拍 待开始`
    : `第 ${state.bar} 小节 / 第 ${state.beatInBar} 拍 ${state.running ? '演奏中' : '已暂停'}`;

  return (
    <main data-ready={ready} data-edition={state.edition}>
      <h1>乐团排练谱台</h1>

      <nav aria-label="排练控制">
        <button
          id="transport"
          type="button"
          disabled={!score}
          onClick={() => engine.toggleTransport()}
          data-running={state.running ? 'true' : 'false'}
        >
          {transportLabel}
        </button>

        <label className="ctl">
          每拍
          <select
            id="period"
            value={String(state.period)}
            onChange={(e) => engine.setPeriod(Number(e.target.value))}
            aria-label="每拍时长（毫秒）"
          >
            {PERIODS.map((p) => (
              <option key={p} value={p}>
                {p} 毫秒
              </option>
            ))}
          </select>
        </label>

        <label className="ctl">
          起始/定位小节
          <select
            id="target"
            value={targetBar}
            onChange={(e) => setTargetBar(Number(e.target.value))}
            aria-label="选择定位小节"
          >
            {TARGET_BARS.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <button id="seek" type="button" disabled={!score} onClick={() => engine.seekToBar(targetBar)}>
          定位
        </button>

        <label className="ctl">
          谱版
          <select
            id="edition"
            value={state.edition}
            onChange={(e) => engine.setEdition(e.target.value as EditionId)}
            aria-label="选择谱版"
          >
            <option value="A">A 谱</option>
            <option value="B">B 谱（更正第 1、70 小节首音）</option>
          </select>
        </label>

        <button
          id="checklist-toggle"
          type="button"
          aria-expanded={checklistOpen}
          onClick={() => {
            engine.openChecklist();
            setChecklistOpen((v) => !v);
          }}
        >
          核对单（{visible.length}）
        </button>
      </nav>

      <div className="status-row">
        <output
          id="status"
          aria-live="polite"
          data-beat={state.beat}
          data-bar={state.bar}
          data-beat-in-bar={state.beatInBar}
          data-playing={state.running ? 'true' : 'false'}
          data-period={state.period}
          data-edition={state.edition}
        >
          {statusText}
        </output>
        <div id="beat-dots" aria-hidden="true">
          {[1, 2, 3, 4].map((b) => (
            <span
              key={b}
              className={state.beatInBar === b ? 'beat-dot on' : 'beat-dot'}
              data-beat-slot={b - 1}
              data-on={state.beatInBar === b ? 'true' : 'false'}
            />
          ))}
        </div>
        <span id="group-label" data-group={groupIndex + 1}>
          第 {groupIndex + 1} 组（小节 {groupStart}–{groupEnd}）
        </span>
      </div>

      {loadError && <p className="error">谱源不可用：{loadError}</p>}

      <div id="score" aria-label="当前谱组（每组 16 小节）">
        {rows.map((bar) => (
          <ScoreRow
            key={bar[0]}
            bar={bar}
            active={bar[0] === state.bar}
            beatInBar={state.beatInBar}
          />
        ))}
      </div>

      <ReviewZone score={editions.A} />

      <section
        id="checklist-panel"
        className="checklist-panel"
        hidden={!checklistOpen}
        aria-label={`最近 ${MAX_CHECKLIST} 拍核对单`}
      >
        <header className="checklist-head">
          <h2>最近 {MAX_CHECKLIST} 拍核对单</h2>
          <span id="checklist-count" data-total={totalRecords}>
            显示 {visible.length} 条 / 共 {totalRecords} 条（不足 {MAX_CHECKLIST} 拍显示实际条数）
          </span>
          <button id="checklist-close" type="button" onClick={() => setChecklistOpen(false)}>
            收起
          </button>
        </header>
        <ol id="checklist">
          {visible.map((rec, i) => (
            <ChecklistRow
              key={`${rec.startAbs.toFixed(3)}-${rec.beat}-${rec.kind}-${i}`}
              rec={rec}
              seq={totalRecords - visible.length + i + 1}
            />
          ))}
        </ol>
      </section>

      <p className="foot-hint">
        时钟按浏览器单调时间推进：改速保留当前拍内比例，暂停冻结拍内位置；主线程漏画期间经过的拍照常计入，恢复后直接指向当前演奏拍，不补放已过拍。
      </p>
    </main>
  );
}
