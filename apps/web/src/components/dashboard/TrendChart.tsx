import React, { useEffect, useMemo, useRef, useState } from 'react';
import { formatMoney } from '../../utils/cartMath.js';
import { formatCompactMoney, formatCount, formatMonth, formatPercent, formatRange, formatShortDate } from '../../utils/reportFormat.js';
import { Granularity, SalesTrendPoint } from '../../utils/reportsApi.js';

/**
 * Net sales and gross profit over time, drawn as two lines on one money axis.
 * Hand-built SVG (the app has no chart library). Colours are the first two
 * slots of the validated categorical palette; orange sits under 3:1 on white,
 * so both lines carry an end label and the page offers a table view.
 */

const SERIES = [
  { key: 'netSales', label: 'Net sales', color: '#257de0' },
  { key: 'grossProfit', label: 'Gross profit', color: '#f47230' }
] as const;

const HEIGHT = 300;
const MARGIN = { top: 16, right: 92, bottom: 28, left: 64 };
const GRID = '#e2e8f0';
const AXIS_TEXT = '#64748b';

export function periodLabel(point: SalesTrendPoint, granularity: Granularity): string {
  if (granularity === 'month') return formatMonth(point.periodStart, true);
  if (granularity === 'week') return formatRange({ from: point.periodStart, to: point.periodEnd });
  return formatRange({ from: point.periodStart, to: point.periodStart });
}

function tickLabel(point: SalesTrendPoint, granularity: Granularity): string {
  return granularity === 'month' ? formatMonth(point.periodStart) : formatShortDate(point.periodStart);
}

/** Round axis ticks covering [min, max]. */
export function niceTicks(min: number, max: number, count = 4): number[] {
  if (max === min) max = min + 1;
  const rough = (max - min) / count;
  const pow = Math.pow(10, Math.floor(Math.log10(rough)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= rough) ?? 10 * pow;
  const start = Math.floor(min / step) * step;
  const end = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= end + step / 2; v += step) ticks.push(Number(v.toFixed(6)));
  return ticks;
}

function useWidth(ref: React.RefObject<HTMLDivElement>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => setWidth(entries[0].contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

interface TrendChartProps {
  points: SalesTrendPoint[];
  granularity: Granularity;
}

export const TrendChart: React.FC<TrendChartProps> = ({ points, granularity }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const width = useWidth(containerRef) || 800;
  const [active, setActive] = useState<number | null>(null);

  const values = useMemo(
    () => points.map((p) => ({ netSales: Number(p.netSales), grossProfit: Number(p.grossProfit) })),
    [points]
  );

  const innerW = Math.max(width - MARGIN.left - MARGIN.right, 50);
  const innerH = HEIGHT - MARGIN.top - MARGIN.bottom;
  const all = values.flatMap((v) => [v.netSales, v.grossProfit]);
  const ticks = niceTicks(Math.min(0, ...all), Math.max(0, ...all));
  const yMin = ticks[0];
  const yMax = ticks[ticks.length - 1];
  const x = (i: number) => (points.length === 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const y = (v: number) => innerH - ((v - yMin) / (yMax - yMin)) * innerH;

  const labelEvery = Math.max(1, Math.ceil(points.length / Math.max(2, Math.floor(innerW / 80))));

  const indexAt = (clientX: number, target: SVGRectElement) => {
    const rect = target.getBoundingClientRect();
    const px = clientX - rect.left;
    if (points.length === 1) return 0;
    return Math.max(0, Math.min(points.length - 1, Math.round((px / rect.width) * (points.length - 1))));
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowRight') setActive((a) => Math.min(points.length - 1, (a ?? -1) + 1));
    else if (e.key === 'ArrowLeft') setActive((a) => Math.max(0, (a ?? points.length) - 1));
    else if (e.key === 'Home') setActive(0);
    else if (e.key === 'End') setActive(points.length - 1);
    else if (e.key === 'Escape') setActive(null);
    else return;
    e.preventDefault();
  };

  const last = values.length - 1;
  const endLabels = SERIES.map((s) => ({ ...s, value: values[last]?.[s.key] ?? 0 }));
  // Keep the two end labels from overlapping when the lines finish close together.
  const endY = endLabels.map((l) => y(l.value));
  if (Math.abs(endY[0] - endY[1]) < 26) {
    const mid = (endY[0] + endY[1]) / 2;
    const upper = endY[0] <= endY[1] ? 0 : 1;
    endY[upper] = mid - 13;
    endY[1 - upper] = mid + 13;
  }
  // ...and inside the plot area.
  const overflow = Math.max(...endY) - (innerH - 4);
  if (overflow > 0) endY.forEach((_, i) => (endY[i] -= overflow));
  const underflow = 4 - Math.min(...endY);
  if (underflow > 0) endY.forEach((_, i) => (endY[i] += underflow));

  const activePoint = active !== null ? points[active] : null;
  const tooltipLeft = active !== null ? MARGIN.left + x(active) : 0;
  const flip = tooltipLeft > width - 200;

  return (
    <div ref={containerRef} className="relative">
      <div className="flex items-center gap-4 mb-2 text-[11px] text-slate-600" aria-hidden="true">
        {SERIES.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <span className="inline-block w-4 h-0.5 rounded" style={{ backgroundColor: s.color }} />
            {s.label}
          </span>
        ))}
      </div>
      <svg
        width={width}
        height={HEIGHT}
        role="img"
        aria-label={`Net sales and gross profit by ${granularity}, ${points.length} points. Use the arrow keys to read values.`}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onBlur={() => setActive(null)}
        className="block focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded"
      >
        <g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={0} x2={innerW} y1={y(t)} y2={y(t)} stroke={GRID} strokeWidth={1} />
              <text x={-8} y={y(t)} dy="0.32em" textAnchor="end" fontSize={10} fill={AXIS_TEXT} style={{ fontVariantNumeric: 'tabular-nums' }}>
                {formatCompactMoney(t)}
              </text>
            </g>
          ))}
          {yMin < 0 && <line x1={0} x2={innerW} y1={y(0)} y2={y(0)} stroke="#94a3b8" strokeWidth={1} />}

          {points.map((p, i) =>
            (i % labelEvery === 0 && points.length - 1 - i >= Math.ceil(labelEvery * 0.6)) || i === points.length - 1 ? (
              <text key={p.periodStart} x={x(i)} y={innerH + 18} textAnchor="middle" fontSize={10} fill={AXIS_TEXT}>
                {tickLabel(p, granularity)}
              </text>
            ) : null
          )}

          {SERIES.map((s) => (
            <path
              key={s.key}
              d={values.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v[s.key]).toFixed(1)}`).join('')}
              fill="none"
              stroke={s.color}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))}

          {last >= 0 &&
            endLabels.map((l, idx) => (
              <g key={l.key}>
                <circle cx={x(last)} cy={y(l.value)} r={4} fill={l.color} stroke="#fff" strokeWidth={2} />
                <text x={x(last) + 10} y={endY[idx]} dy="0.32em" fontSize={10} fill="#334155" fontWeight={600}>
                  {formatCompactMoney(l.value)}
                </text>
              </g>
            ))}

          {active !== null && (
            <g pointerEvents="none">
              <line x1={x(active)} x2={x(active)} y1={0} y2={innerH} stroke="#94a3b8" strokeWidth={1} />
              {SERIES.map((s) => (
                <circle key={s.key} cx={x(active)} cy={y(values[active][s.key])} r={4} fill={s.color} stroke="#fff" strokeWidth={2} />
              ))}
            </g>
          )}

          <rect
            x={0}
            y={0}
            width={innerW}
            height={innerH}
            fill="transparent"
            onPointerMove={(e) => setActive(indexAt(e.clientX, e.currentTarget))}
            onPointerLeave={() => setActive(null)}
          />
        </g>
      </svg>

      {activePoint && (
        <div
          role="tooltip"
          className="absolute z-10 pointer-events-none bg-white border border-slate-200 shadow-md rounded-lg px-3 py-2 text-[11px] min-w-[170px]"
          style={{
            top: MARGIN.top + 24,
            left: flip ? undefined : tooltipLeft + 12,
            right: flip ? width - tooltipLeft + 12 : undefined
          }}
        >
          <div className="font-semibold text-slate-700 mb-1">{periodLabel(activePoint, granularity)}</div>
          {SERIES.map((s) => (
            <div key={s.key} className="flex items-center justify-between gap-3">
              <span className="inline-flex items-center gap-1.5 text-slate-500">
                <span className="inline-block w-3 h-0.5 rounded" style={{ backgroundColor: s.color }} />
                {s.label}
              </span>
              <span className="font-semibold text-slate-900 tabular-nums">{formatMoney(activePoint[s.key])}</span>
            </div>
          ))}
          <div className="flex justify-between gap-3 text-slate-500 mt-1 pt-1 border-t border-slate-100">
            <span>Margin</span>
            <span className="tabular-nums text-slate-700">{formatPercent(activePoint.marginPercent)}</span>
          </div>
          <div className="flex justify-between gap-3 text-slate-500">
            <span>Bills</span>
            <span className="tabular-nums text-slate-700">{formatCount(activePoint.billCount)}</span>
          </div>
        </div>
      )}
    </div>
  );
};
