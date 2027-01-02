import { useState } from 'react';
import type { TasteModelSummary } from '../shared/personal';

const WIDTH = 560;
const HEIGHT = 168;
const PAD = { top: 12, right: 12, bottom: 24, left: 68 };
const SERIES = [
  { key: 'model', label: '新模型', color: '#257de0' },
  { key: 'legacy', label: '旧算法', color: '#f47230' }
] as const;

const percent = (value: number | null) => value === null ? '待积累' : `${Math.round(value * 100)}%`;

function AccuracyTrend({ history }: { history: TasteModelSummary['evaluation']['history'] }) {
  const [active, setActive] = useState<number | null>(null);
  const plotWidth = WIDTH - PAD.left - PAD.right;
  const plotHeight = HEIGHT - PAD.top - PAD.bottom;
  const x = (index: number) => PAD.left + (index / (history.length - 1)) * plotWidth;
  const y = (value: number) => PAD.top + (1 - value) * plotHeight;
  const point = active === null ? undefined : history[active];

  return (
    <figure className="accuracy-trend">
      <div className="accuracy-trend-head">
        <div className="accuracy-trend-legend">
          {SERIES.map(({ key, label, color }) => (
            <span key={key}>
              <i style={{ background: color }} aria-hidden="true" />
              {label}
            </span>
          ))}
        </div>
        <span className="mono-num" role="status">
          {point ? `第 ${point.count} 条反馈后：新模型 ${percent(point.model)} · 旧算法 ${percent(point.legacy)}` : ''}
        </span>
      </div>
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={`命中率走势，共 ${history.length} 个点，最新：新模型 ${percent(history.at(-1)!.model)}，旧算法 ${percent(history.at(-1)!.legacy)}`}
        onPointerMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          const position = ((event.clientX - box.left) / box.width) * WIDTH;
          const index = Math.round(((position - PAD.left) / plotWidth) * (history.length - 1));
          setActive(Math.max(0, Math.min(history.length - 1, index)));
        }}
        onPointerLeave={() => setActive(null)}
      >
        {[0, 0.5, 1].map((tick) => (
          <g key={tick}>
            <line
              x1={PAD.left} x2={WIDTH - PAD.right} y1={y(tick)} y2={y(tick)}
              stroke="var(--line-subtle)" strokeDasharray={tick === 0.5 ? '4 4' : undefined}
            />
            <text x={PAD.left - 8} y={y(tick) + 4} textAnchor="end">{tick === 0.5 ? '瞎猜 50%' : `${tick * 100}%`}</text>
          </g>
        ))}
        <text x={PAD.left} y={HEIGHT - 6}>第 {history[0]!.count} 条</text>
        <text x={WIDTH - PAD.right} y={HEIGHT - 6} textAnchor="end">第 {history.at(-1)!.count} 条反馈</text>
        {active !== null && (
          <line x1={x(active)} x2={x(active)} y1={PAD.top} y2={HEIGHT - PAD.bottom} stroke="var(--ink-tertiary)" />
        )}
        {[...SERIES].reverse().map(({ key, color }) => (
          <g key={key}>
            <polyline
              fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round"
              points={history.map((entry, index) => `${x(index)},${y(entry[key])}`).join(' ')}
            />
            <circle
              cx={x(active ?? history.length - 1)} cy={y((point ?? history.at(-1)!)[key])} r={4}
              fill={color} stroke="var(--bg-surface)" strokeWidth={2}
            />
          </g>
        ))}
      </svg>
    </figure>
  );
}

export function TasteAccuracyPanel({ model }: { model: TasteModelSummary }) {
  const { evaluation, samples } = model;
  const { welcome, unwelcome, requiredPerSide, history } = evaluation;
  const switched = evaluation.engine === 'model';
  const waiting = welcome < requiredPerSide || unwelcome < requiredPerSide;

  return (
    <div className="od-stack" style={{ '--od-gap': '12px' } as React.CSSProperties}>
      <div className="learning-metrics-grid">
        <div className="learning-metric-box">
          <span className="field-hint">新模型命中率{switched ? '（使用中）' : '（试运行）'}</span>
          <strong className="mono-num">{percent(evaluation.modelAccuracy)}</strong>
        </div>
        <div className="learning-metric-box">
          <span className="field-hint">旧算法命中率{switched ? '' : '（使用中）'}</span>
          <strong className="mono-num">{percent(evaluation.legacyAccuracy)}</strong>
        </div>
        <div className="learning-metric-box">
          <span className="field-hint">新模型学到的专辑</span>
          <strong className="mono-num">{samples.explicit + samples.saved + samples.played + samples.ignored} 张</strong>
          <span className="field-hint">
            你的评价 {samples.explicit + samples.saved} · 网易云听过 {samples.played} · 多次没理会 {samples.ignored}
          </span>
        </div>
      </div>

      {history.length >= 2 && <AccuracyTrend history={history} />}

      <p className="field-hint" style={{ margin: 0 }}>
        命中率：随便拿一张你喜欢的和一张你不喜欢的，算法把喜欢的排在前面的概率，瞎猜是 50%。每条反馈都先记下预测，再拿去学习。
        {switched
          ? '新模型已经稳定更准，现在由它排序；如果不再领先，会自动换回旧算法。'
          : waiting
            ? `两边各满 ${requiredPerSide} 条就开始比较：喜欢或想听 ${welcome}/${requiredPerSide}，不合口味、一般或跳过 ${unwelcome}/${requiredPerSide}。`
            : '反馈已经够比较了，新模型还没有稳定领先，所以继续用旧算法排序。'}
      </p>
    </div>
  );
}
