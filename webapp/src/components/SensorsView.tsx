import { memo, useLayoutEffect, useRef } from 'react';
import type { TelemetryStore } from '../services/telemetryStore';
import {
  celsiusToFahrenheit,
  clamp,
  formatFixed,
  formatInt,
  formatSignedFixed,
  gsToLbMin,
  kpaToPsi,
} from '../utils/format';
import { O2Oscilloscope } from './O2Oscilloscope';

interface SensorsViewProps {
  telemetryStore: TelemetryStore;
  focusedPid: number;
  onFocusPid: (index: number) => void;
  nightMode: boolean;
}

const PID_SPECS = [
  { key: 'maf', name: 'MAF', unit: 'lb/min', deg: false },
  { key: 'intake', name: 'INTAKE', unit: '°F', deg: false },
  { key: 'timing', name: 'TIMING', unit: '°', deg: true },
  { key: 'map', name: 'MAP', unit: 'psi', deg: false },
  { key: 'throttle', name: 'THROTTLE', unit: '%', deg: false },
  { key: 'load', name: 'LOAD', unit: '%', deg: false },
] as const;

function setText(el: Element | null, text: string): void {
  if (el && el.textContent !== text) {
    el.textContent = text;
  }
}

function setClass(el: Element | null, cls: string): void {
  if (el && el.className !== cls) {
    el.className = cls;
  }
}

export const SensorsView = memo(function SensorsView({
  telemetryStore,
  focusedPid,
  onFocusPid,
  nightMode,
}: SensorsViewProps) {
  const b1s1LegendRef = useRef<HTMLElement | null>(null);
  const b1s2LegendRef = useRef<HTMLElement | null>(null);
  const trimTagRef = useRef<HTMLSpanElement | null>(null);
  const stftValRef = useRef<HTMLElement | null>(null);
  const stftFillRef = useRef<HTMLDivElement | null>(null);
  const ltftValRef = useRef<HTMLElement | null>(null);
  const ltftFillRef = useRef<HTMLDivElement | null>(null);

  const mafRef = useRef<HTMLSpanElement | null>(null);
  const intakeRef = useRef<HTMLSpanElement | null>(null);
  const timingRef = useRef<HTMLSpanElement | null>(null);
  const mapRef = useRef<HTMLSpanElement | null>(null);
  const throttleRef = useRef<HTMLSpanElement | null>(null);
  const loadRef = useRef<HTMLSpanElement | null>(null);

  const pidRefs = [mafRef, intakeRef, timingRef, mapRef, throttleRef, loadRef];

  useLayoutEffect(() => {
    let lastStftTransform = '';
    let lastStftBg = '';
    let lastLtftTransform = '';
    let lastLtftBg = '';

    const applyTrimBar = (
      el: HTMLDivElement | null,
      val: number | null,
      prevTx: string,
      prevBg: string,
    ): [string, string] => {
      if (!el) return [prevTx, prevBg];
      const valid = val !== null && Number.isFinite(val);
      const frac = valid ? clamp(val / 25, -1, 1) : 0;
      const tx = `scaleX(${frac.toFixed(4)})`;
      const bg = valid && Math.abs(val) > 10 ? '#f59e0b' : 'var(--cyan)';
      if (tx !== prevTx) {
        el.style.transform = tx;
      }
      if (bg !== prevBg) {
        el.style.background = bg;
      }
      return [tx, bg];
    };

    const sync = () => {
      const t = telemetryStore.telemetry;
      const { stftB1Pct, ltftB1Pct, o2B1S1V, o2B1S2V } = t;

      // O2 legend values
      setText(
        b1s1LegendRef.current,
        o2B1S1V !== null ? `${formatFixed(o2B1S1V, 2)}V` : '—',
      );
      setText(
        b1s2LegendRef.current,
        o2B1S2V !== null ? `${formatFixed(o2B1S2V, 2)}V` : '—',
      );

      // Fuel trims tag + values + GPU scaleX bars
      let trimTagText = 'NO DATA';
      let trimTagClass = 'status-tag tag-muted';
      if (stftB1Pct !== null || ltftB1Pct !== null) {
        const s = stftB1Pct ?? 0;
        const l = ltftB1Pct ?? 0;
        if (s > 10 || l > 10) {
          trimTagText = 'LEAN';
          trimTagClass = 'status-tag tag-warn';
        } else if (s < -10 || l < -10) {
          trimTagText = 'RICH';
          trimTagClass = 'status-tag tag-warn';
        } else {
          trimTagText = 'OK';
          trimTagClass = 'status-tag tag-ok';
        }
      }
      setText(trimTagRef.current, trimTagText);
      setClass(trimTagRef.current, trimTagClass);

      setText(
        stftValRef.current,
        stftB1Pct !== null ? `${formatSignedFixed(stftB1Pct, 1)}%` : '—',
      );
      [lastStftTransform, lastStftBg] = applyTrimBar(
        stftFillRef.current,
        stftB1Pct,
        lastStftTransform,
        lastStftBg,
      );

      setText(
        ltftValRef.current,
        ltftB1Pct !== null ? `${formatSignedFixed(ltftB1Pct, 1)}%` : '—',
      );
      [lastLtftTransform, lastLtftBg] = applyTrimBar(
        ltftFillRef.current,
        ltftB1Pct,
        lastLtftTransform,
        lastLtftBg,
      );

      // 6 US Imperial PIDs
      setText(mafRef.current, formatFixed(gsToLbMin(t.mafGs), 2));
      setText(
        intakeRef.current,
        formatInt(celsiusToFahrenheit(t.intakeTempC)),
      );
      setText(timingRef.current, formatSignedFixed(t.timingAdvanceDeg, 1));
      setText(mapRef.current, formatFixed(kpaToPsi(t.mapKpa), 1));
      setText(throttleRef.current, formatFixed(t.throttlePct, 1));
      setText(loadRef.current, formatFixed(t.engineLoadPct, 1));
    };

    sync();
    return telemetryStore.subscribe(sync);
  }, [telemetryStore]);

  const safeFocus =
    ((focusedPid % PID_SPECS.length) + PID_SPECS.length) % PID_SPECS.length;

  return (
    <div className="view-sensors">
      <div className="sensors-top">
        <div className="card scope-card">
          <div className="card-header">
            <span className="card-label">O2 LIVE WAVEFORM</span>
            <div className="scope-legend">
              <span className="leg-item">
                <span
                  className="leg-swatch"
                  style={{ background: 'var(--cyan)' }}
                />
                B1S1 <strong ref={b1s1LegendRef} className="mono-num" />
              </span>
              <span className="leg-item">
                <span
                  className="leg-swatch"
                  style={{ background: 'var(--emerald)' }}
                />
                B1S2 <strong ref={b1s2LegendRef} className="mono-num" />
              </span>
            </div>
          </div>
          <O2Oscilloscope telemetryStore={telemetryStore} nightMode={nightMode} />
        </div>

        <div className="card trims-card">
          <div className="card-header">
            <span className="card-label">FUEL TRIMS</span>
            <span ref={trimTagRef} className="status-tag tag-muted" />
          </div>

          <div className="trim-block">
            <div className="trim-head">
              <span className="trim-lbl">STFT B1</span>
              <strong ref={stftValRef} className="trim-num" />
            </div>
            <div className="trim-track">
              <div className="trim-center-line" />
              <div ref={stftFillRef} className="trim-fill" />
            </div>
          </div>

          <div className="trim-block">
            <div className="trim-head">
              <span className="trim-lbl">LTFT B1</span>
              <strong ref={ltftValRef} className="trim-num" />
            </div>
            <div className="trim-track">
              <div className="trim-center-line" />
              <div ref={ltftFillRef} className="trim-fill" />
            </div>
          </div>
        </div>
      </div>

      <div className="pid-grid">
        {PID_SPECS.map((p, idx) => (
          <button
            key={p.key}
            type="button"
            className={`pid-tile${idx === safeFocus ? ' focused' : ''}`}
            onClick={() => onFocusPid(idx)}
          >
            <span className="pid-name">{p.name}</span>
            <div className="pid-val">
              <span ref={pidRefs[idx]} />
              <span className={p.deg ? 'pid-unit-deg' : 'pid-unit'}>
                {p.unit}
              </span>
            </div>
          </button>
        ))}
      </div>
    </div>
  );
});
