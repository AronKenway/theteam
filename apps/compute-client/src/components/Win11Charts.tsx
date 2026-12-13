import React from 'react';

export type Win11GraphColor = 'cpu' | 'mem' | 'disk' | 'gpu';

const GRAPH_VARS: Record<Win11GraphColor, { stroke: string; fill: string; grid: string }> = {
  cpu: { stroke: 'var(--tm-cpu-stroke)', fill: 'var(--tm-cpu-fill)', grid: 'var(--tm-cpu-grid)' },
  mem: { stroke: 'var(--tm-mem-stroke)', fill: 'var(--tm-mem-fill)', grid: 'var(--tm-mem-grid)' },
  disk: { stroke: 'var(--tm-disk-stroke)', fill: 'var(--tm-disk-fill)', grid: 'var(--tm-disk-grid)' },
  gpu: { stroke: 'var(--tm-gpu-stroke)', fill: 'var(--tm-gpu-fill)', grid: 'var(--tm-gpu-grid)' },
};

function buildSeriesPaths(
  values: number[],
  maxPoints: number,
  width: number,
  height: number,
): { linePath: string; areaPath: string } {
  const padded = values.slice(-maxPoints);
  if (padded.length === 0) {
    return { linePath: '', areaPath: '' };
  }
  const slotCount = Math.max(2, maxPoints);
  const stepX = width / (slotCount - 1);
  const startIdx = slotCount - padded.length;

  const points = padded.map((raw, i) => {
    const clamped = Math.max(0, Math.min(100, Number.isFinite(raw) ? raw : 0));
    const x = (startIdx + i) * stepX;
    const y = height - (clamped / 100) * height;
    return [x, y] as const;
  });

  if (points.length === 1) {
    const [x, y] = points[0];
    const x0 = Math.max(0, x - stepX);
    return {
      linePath: `M ${x0.toFixed(1)} ${y.toFixed(1)} L ${x.toFixed(1)} ${y.toFixed(1)}`,
      areaPath: `M ${x0.toFixed(1)} ${height} L ${x0.toFixed(1)} ${y.toFixed(1)} L ${x.toFixed(1)} ${y.toFixed(1)} L ${x.toFixed(1)} ${height} Z`,
    };
  }

  const lineParts = points.map(([x, y], i) => `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`);
  const firstX = points[0][0].toFixed(1);
  const lastX = points[points.length - 1][0].toFixed(1);
  const linePath = lineParts.join(' ');
  const areaPath = `${linePath} L ${lastX} ${height} L ${firstX} ${height} Z`;
  return { linePath, areaPath };
}

export const Win11MiniSparkline: React.FC<{
  values: number[];
  color: Win11GraphColor;
  maxPoints?: number;
}> = ({ values, color, maxPoints = 30 }) => {
  const palette = GRAPH_VARS[color];
  const width = 56;
  const height = 34;
  const { linePath, areaPath } = buildSeriesPaths(values, maxPoints, width, height);

  return (
    <div
      className="shrink-0 overflow-hidden bg-[var(--tm-card)]"
      style={{ width, height, border: `1px solid ${palette.stroke}` }}
    >
      <svg viewBox={`0 0 ${width} ${height}`} className="block h-full w-full" preserveAspectRatio="none">
        {areaPath && <path d={areaPath} fill={palette.fill} />}
        {linePath && (
          <path d={linePath} fill="none" stroke={palette.stroke} strokeWidth="1.25" vectorEffect="non-scaling-stroke" />
        )}
      </svg>
    </div>
  );
};

export const Win11AreaGraph: React.FC<{
  values: number[];
  color: Win11GraphColor;
  height?: number;
  maxPoints?: number;
  gridCols?: number;
  gridRows?: number;
}> = ({ values, color, height = 220, maxPoints = 30, gridCols = 10, gridRows = 4 }) => {
  const palette = GRAPH_VARS[color];
  const viewW = 600;
  const viewH = 200;
  const { linePath, areaPath } = buildSeriesPaths(values, maxPoints, viewW, viewH);

  return (
    <div
      className="relative w-full overflow-hidden bg-[var(--tm-card)]"
      style={{ height, border: `1px solid ${palette.stroke}` }}
    >
      <svg viewBox={`0 0 ${viewW} ${viewH}`} className="block h-full w-full" preserveAspectRatio="none">
        {/* Horizontal Grid Lines */}
        {Array.from({ length: gridRows - 1 }, (_, i) => {
          const y = ((i + 1) / gridRows) * viewH;
          return (
            <line
              key={`h-${i}`}
              x1={0}
              y1={y}
              x2={viewW}
              y2={y}
              stroke={palette.grid}
              strokeWidth="1"
              vectorEffect="non-scaling-stroke"
            />
          );
        })}
        {/* Vertical Grid Lines */}
        {Array.from({ length: gridCols - 1 }, (_, i) => {
          const x = ((i + 1) / gridCols) * viewW;
          return (
            <line
              key={`v-${i}`}
              x1={x}
              y1={0}
              x2={x}
              y2={viewH}
              stroke={palette.grid}
              strokeWidth="1"
              vectorEffect="non-scaling-stroke"
            />
          );
        })}
        {areaPath && <path d={areaPath} fill={palette.fill} />}
        {linePath && (
          <path
            d={linePath}
            fill="none"
            stroke={palette.stroke}
            strokeWidth="1.4"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
    </div>
  );
};

export const Win11PerCoreGrid: React.FC<{
  coreHistories: number[][];
  maxPoints?: number;
}> = ({ coreHistories, maxPoints = 30 }) => {
  const count = coreHistories.length;
  const cols =
    count >= 64 ? 10 : count >= 24 ? 8 : count >= 12 ? 4 : count >= 6 ? 4 : Math.max(1, count);
  const cellHeight = count >= 48 ? 46 : count >= 24 ? 64 : count >= 12 ? 78 : 96;
  const palette = GRAPH_VARS.cpu;

  return (
    <div
      className="grid gap-1.5"
      style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
    >
      {coreHistories.map((series, idx) => {
        const latest = series.length > 0 ? series[series.length - 1] : 0;
        const { linePath, areaPath } = buildSeriesPaths(series, maxPoints, 120, 60);
        return (
          <div
            key={idx}
            title={`逻辑核心 #${idx}：${latest.toFixed(1)}%`}
            className="relative overflow-hidden bg-[var(--tm-card)]"
            style={{
              height: cellHeight,
              border: `1px solid ${palette.stroke}`,
              opacity: 0.96,
            }}
          >
            <svg viewBox="0 0 120 60" className="block h-full w-full" preserveAspectRatio="none">
              <line x1={0} y1={30} x2={120} y2={30} stroke={palette.grid} strokeWidth="0.8" vectorEffect="non-scaling-stroke" />
              <line x1={60} y1={0} x2={60} y2={60} stroke={palette.grid} strokeWidth="0.8" vectorEffect="non-scaling-stroke" />
              {areaPath && <path d={areaPath} fill={palette.fill} />}
              {linePath && (
                <path
                  d={linePath}
                  fill="none"
                  stroke={palette.stroke}
                  strokeWidth="1.2"
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </svg>
            <span className="pointer-events-none absolute left-1 top-0.5 font-mono text-[9px] text-[var(--tm-text-muted)] opacity-75">
              {idx}
            </span>
          </div>
        );
      })}
    </div>
  );
};

export const Win11ProgressBar: React.FC<{
  percent: number;
  color: Win11GraphColor;
  label?: string;
  valueText?: string;
}> = ({ percent, color, label, valueText }) => {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const palette = GRAPH_VARS[color];
  return (
    <div className="space-y-1">
      {(label || valueText) && (
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-[var(--tm-text-secondary)]">{label}</span>
          <span className="font-mono font-medium text-[var(--tm-text)]">{valueText ?? `${clamped}%`}</span>
        </div>
      )}
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--tm-border)]">
        <div
          className="h-full rounded-full transition-all duration-300"
          style={{ width: `${clamped}%`, backgroundColor: palette.stroke }}
        />
      </div>
    </div>
  );
};
