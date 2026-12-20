import { memo, useLayoutEffect, useRef } from 'react';
import type { TelemetryStore } from '../services/telemetryStore';
import { clamp, formatRpm } from '../utils/format';

const CX = 221;
const CY = 180;
const R = 152;
const START_DEG = -205;
const SWEEP_DEG = 230;
const MAX_RPM = 8000;

function polar(cx: number, cy: number, r: number, deg: number) {
  const rad = (deg * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function arcPath(cx: number, cy: number, r: number, a0: number, a1: number): string {
  const p0 = polar(cx, cy, r, a0);
  const p1 = polar(cx, cy, r, a1);
  const large = Math.abs(a1 - a0) > 180 ? 1 : 0;
  return `M ${p0.x.toFixed(2)} ${p0.y.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
}

const FULL_ARC_D = arcPath(CX, CY, R, START_DEG, START_DEG + SWEEP_DEG);
const AMBER_BAND_D = arcPath(
  CX,
  CY,
  R + 18,
  START_DEG + (6000 / MAX_RPM) * SWEEP_DEG,
  START_DEG + (6800 / MAX_RPM) * SWEEP_DEG,
);
const RED_BAND_D = arcPath(
  CX,
  CY,
  R + 18,
  START_DEG + (6800 / MAX_RPM) * SWEEP_DEG,
  START_DEG + SWEEP_DEG,
);

interface TickSpec {
  key: number;
  x1: string;
  y1: string;
  x2: string;
  y2: string;
  stroke: string;
  strokeWidth: string;
  label?: { x: string; y: string; fill: string; text: string };
}

const TICKS: readonly TickSpec[] = Array.from({ length: 17 }, (_, i) => {
  const frac = i / 16;
  const deg = START_DEG + frac * SWEEP_DEG;
  const major = i % 2 === 0;
  const inner = polar(CX, CY, major ? R - 14 : R - 10, deg);
  const outer = polar(CX, CY, R + 12, deg);
  const rpmVal = (i / 2) * 1000;
  const lp = major ? polar(CX, CY, R - 27, deg) : null;

  return {
    key: i,
    x1: inner.x.toFixed(1),
    y1: inner.y.toFixed(1),
    x2: outer.x.toFixed(1),
    y2: outer.y.toFixed(1),
    stroke:
      rpmVal >= 6800
        ? '#ef4444'
        : rpmVal >= 6000
          ? '#f59e0b'
          : major
            ? '#64748b'
            : '#2a374c',
    strokeWidth: major ? '2.4' : '1.4',
    label:
      major && lp
        ? {
            x: lp.x.toFixed(1),
            y: (lp.y + 5.5).toFixed(1),
            fill:
              rpmVal >= 6800
                ? '#f87171'
                : rpmVal >= 6000
                  ? '#fbbf24'
                  : '#94a3b8',
            text: String(i / 2),
          }
        : undefined,
  };
});

const StaticTachTrackAndBands = memo(function StaticTachTrackAndBands() {
  return (
    <>
      <defs>
        <linearGradient id="rpmCyanGrad" x1="0%" y1="100%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#0284c7" />
          <stop offset="65%" stopColor="#00d8ff" />
          <stop offset="100%" stopColor="#67e8f9" />
        </linearGradient>
      </defs>
      <path
        d={FULL_ARC_D}
        fill="none"
        stroke="#182334"
        strokeWidth="25"
        strokeLinecap="butt"
      />
      <path
        d={AMBER_BAND_D}
        fill="none"
        stroke="#f59e0b"
        strokeWidth="7"
        opacity="0.92"
      />
      <path
        d={RED_BAND_D}
        fill="none"
        stroke="#ef4444"
        strokeWidth="7"
        opacity="0.98"
      />
    </>
  );
});

const StaticTachTicks = memo(function StaticTachTicks() {
  return (
    <g>
      {TICKS.map((t) => (
        <g key={t.key}>
          <line
            x1={t.x1}
            y1={t.y1}
            x2={t.x2}
            y2={t.y2}
            stroke={t.stroke}
            strokeWidth={t.strokeWidth}
          />
          {t.label && (
            <text
              x={t.label.x}
              y={t.label.y}
              textAnchor="middle"
              fill={t.label.fill}
              fontFamily="SF Mono, JetBrains Mono, Menlo, monospace"
              fontSize="16"
              fontWeight="700"
            >
              {t.label.text}
            </text>
          )}
        </g>
      ))}
    </g>
  );
});

interface TachometerArcProps {
  telemetryStore: TelemetryStore;
  nightMode: boolean;
}

export const TachometerArc = memo(function TachometerArc({
  telemetryStore,
  nightMode,
}: TachometerArcProps) {
  const activeRef = useRef<SVGPathElement | null>(null);
  const capRef = useRef<SVGCircleElement | null>(null);
  const rpmValRef = useRef<HTMLDivElement | null>(null);
  const arcLenRef = useRef<number>(0);

  useLayoutEffect(() => {
    const active = activeRef.current;
    if (!active) return;
    if (arcLenRef.current === 0) {
      const len = active.getTotalLength();
      arcLenRef.current = len;
      active.style.strokeDasharray = `${len}`;
    }

    let lastOffset = '';
    let lastStroke = '';
    let lastCapX = '';
    let lastCapY = '';
    let lastCapOpacity = '';
    let lastRpmText = '';
    let lastRpmClass = '';

    const sync = () => {
      const rpm = telemetryStore.telemetry.rpm;
      const validRpm = rpm !== null && Number.isFinite(rpm);
      const frac = validRpm ? clamp(rpm / MAX_RPM, 0, 1) : 0;
      const len = arcLenRef.current;

      const offset = (len * (1 - frac)).toFixed(1);
      if (offset !== lastOffset) {
        lastOffset = offset;
        active.style.strokeDashoffset = offset;
      }

      const stroke =
        validRpm && rpm >= 6800
          ? '#ef4444'
          : validRpm && rpm >= 6000
            ? '#f59e0b'
            : nightMode
              ? '#e06c3a'
              : 'url(#rpmCyanGrad)';
      if (stroke !== lastStroke) {
        lastStroke = stroke;
        active.setAttribute('stroke', stroke);
      }

      const cap = capRef.current;
      if (cap) {
        if (validRpm) {
          const pt = polar(CX, CY, R, START_DEG + frac * SWEEP_DEG);
          const cx = pt.x.toFixed(1);
          const cy = pt.y.toFixed(1);
          if (cx !== lastCapX) {
            lastCapX = cx;
            cap.setAttribute('cx', cx);
          }
          if (cy !== lastCapY) {
            lastCapY = cy;
            cap.setAttribute('cy', cy);
          }
          if (lastCapOpacity !== '1') {
            lastCapOpacity = '1';
            cap.setAttribute('opacity', '1');
          }
        } else if (lastCapOpacity !== '0') {
          lastCapOpacity = '0';
          cap.setAttribute('opacity', '0');
        }
      }

      const rpmEl = rpmValRef.current;
      if (rpmEl) {
        const rpmText = formatRpm(rpm);
        if (rpmText !== lastRpmText) {
          lastRpmText = rpmText;
          rpmEl.textContent = rpmText;
        }
        const rpmClass =
          validRpm && rpm >= 6800
            ? 'rpm-value redline'
            : validRpm && rpm >= 6000
              ? 'rpm-value shift'
              : 'rpm-value';
        if (rpmClass !== lastRpmClass) {
          lastRpmClass = rpmClass;
          rpmEl.className = rpmClass;
        }
      }
    };

    sync();
    return telemetryStore.subscribe(sync);
  }, [telemetryStore, nightMode]);

  return (
    <>
      <svg className="tach-svg" viewBox="0 0 442 274" aria-label="RPM Tachometer">
        <StaticTachTrackAndBands />
        <path
          ref={activeRef}
          d={FULL_ARC_D}
          fill="none"
          strokeWidth="25"
          strokeLinecap="butt"
        />
        <StaticTachTicks />
        <circle ref={capRef} r="6" fill="#ffffff" opacity="0" />
      </svg>

      <div className="tach-center">
        <div ref={rpmValRef} className="rpm-value" />
        <div className="rpm-unit">RPM</div>
      </div>
    </>
  );
});
