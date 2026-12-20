import type { O2History, Telemetry } from '../types/obd';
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
  telemetry: Telemetry;
  o2History: O2History;
  focusedPid: number;
  onFocusPid: (index: number) => void;
  nightMode: boolean;
}

function getTrimBarStyle(val: number | null) {
  if (val === null || !Number.isFinite(val)) {
    return { left: '50%', width: '0%', background: 'var(--cyan)' };
  }
  const pct = clamp((Math.abs(val) / 25) * 50, 0, 50);
  return {
    left: val >= 0 ? '50%' : `${(50 - pct).toFixed(2)}%`,
    width: `${pct.toFixed(2)}%`,
    background: Math.abs(val) > 10 ? '#f59e0b' : 'var(--cyan)',
  };
}

export function SensorsView({
  telemetry,
  o2History,
  focusedPid,
  onFocusPid,
  nightMode,
}: SensorsViewProps) {
  const { stftB1Pct, ltftB1Pct, o2B1S1V, o2B1S2V } = telemetry;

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

  const pids = [
    {
      key: 'maf',
      name: 'MAF',
      val: formatFixed(gsToLbMin(telemetry.mafGs), 2),
      unit: 'lb/min',
      deg: false,
    },
    {
      key: 'intake',
      name: 'INTAKE',
      val: formatInt(celsiusToFahrenheit(telemetry.intakeTempC)),
      unit: '°F',
      deg: false,
    },
    {
      key: 'timing',
      name: 'TIMING',
      val: formatSignedFixed(telemetry.timingAdvanceDeg, 1),
      unit: '°',
      deg: true,
    },
    {
      key: 'map',
      name: 'MAP',
      val: formatFixed(kpaToPsi(telemetry.mapKpa), 1),
      unit: 'psi',
      deg: false,
    },
    {
      key: 'throttle',
      name: 'THROTTLE',
      val: formatFixed(telemetry.throttlePct, 1),
      unit: '%',
      deg: false,
    },
    {
      key: 'load',
      name: 'LOAD',
      val: formatFixed(telemetry.engineLoadPct, 1),
      unit: '%',
      deg: false,
    },
  ];

  const safeFocus = ((focusedPid % pids.length) + pids.length) % pids.length;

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
                B1S1{' '}
                <strong className="mono-num">
                  {o2B1S1V !== null ? `${formatFixed(o2B1S1V, 2)}V` : '—'}
                </strong>
              </span>
              <span className="leg-item">
                <span
                  className="leg-swatch"
                  style={{ background: 'var(--emerald)' }}
                />
                B1S2{' '}
                <strong className="mono-num">
                  {o2B1S2V !== null ? `${formatFixed(o2B1S2V, 2)}V` : '—'}
                </strong>
              </span>
            </div>
          </div>
          <O2Oscilloscope o2History={o2History} nightMode={nightMode} />
        </div>

        <div className="card trims-card">
          <div className="card-header">
            <span className="card-label">FUEL TRIMS</span>
            <span className={trimTagClass}>{trimTagText}</span>
          </div>

          <div className="trim-block">
            <div className="trim-head">
              <span className="trim-lbl">STFT B1</span>
              <strong className="trim-num">
                {stftB1Pct !== null
                  ? `${formatSignedFixed(stftB1Pct, 1)}%`
                  : '—'}
              </strong>
            </div>
            <div className="trim-track">
              <div className="trim-center-line" />
              <div className="trim-fill" style={getTrimBarStyle(stftB1Pct)} />
            </div>
          </div>

          <div className="trim-block">
            <div className="trim-head">
              <span className="trim-lbl">LTFT B1</span>
              <strong className="trim-num">
                {ltftB1Pct !== null
                  ? `${formatSignedFixed(ltftB1Pct, 1)}%`
                  : '—'}
              </strong>
            </div>
            <div className="trim-track">
              <div className="trim-center-line" />
              <div className="trim-fill" style={getTrimBarStyle(ltftB1Pct)} />
            </div>
          </div>
        </div>
      </div>

      <div className="pid-grid">
        {pids.map((p, idx) => (
          <button
            key={p.key}
            type="button"
            className={`pid-tile${idx === safeFocus ? ' focused' : ''}`}
            onClick={() => onFocusPid(idx)}
          >
            <span className="pid-name">{p.name}</span>
            <div className="pid-val">
              {p.val}
              <span className={p.deg ? 'pid-unit-deg' : 'pid-unit'}>
                {p.unit}
              </span>
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}
