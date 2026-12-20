import type { O2History, Telemetry } from '../types/obd';
import {
  clamp,
  formatFixed,
  formatInt,
  formatSignedFixed,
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
      trimTagText = 'LEAN DRIFT';
      trimTagClass = 'status-tag tag-warn';
    } else if (s < -10 || l < -10) {
      trimTagText = 'RICH DRIFT';
      trimTagClass = 'status-tag tag-warn';
    } else {
      trimTagText = 'IN SPEC';
      trimTagClass = 'status-tag tag-ok';
    }
  }

  const pids = [
    {
      name: 'MAF Airflow',
      hex: '0x10',
      val: formatFixed(telemetry.mafGs, 1),
      unit: 'g/s',
    },
    {
      name: 'Intake Temp',
      hex: '0x0F',
      val: formatInt(telemetry.intakeTempC),
      unit: '°C',
    },
    {
      name: 'Timing Adv',
      hex: '0x0E',
      val: formatSignedFixed(telemetry.timingAdvanceDeg, 1),
      unit: '°',
    },
    {
      name: 'Manifold MAP',
      hex: '0x0B',
      val: formatInt(telemetry.mapKpa),
      unit: 'kPa',
    },
    {
      name: 'Throttle Pos',
      hex: '0x11',
      val: formatFixed(telemetry.throttlePct, 1),
      unit: '%',
    },
    {
      name: 'Engine Load',
      hex: '0x04',
      val: formatFixed(telemetry.engineLoadPct, 1),
      unit: '%',
    },
    {
      name: 'Vehicle Speed',
      hex: '0x0D',
      val: formatInt(telemetry.speedMph),
      unit: 'MPH',
    },
    {
      name: 'Baro Press',
      hex: '0x33',
      val: formatInt(telemetry.baroKpa),
      unit: 'kPa',
    },
  ];

  return (
    <div className="view-sensors">
      <div className="sensors-top">
        <div className="card scope-card">
          <div className="card-header">
            <span className="card-label">
              O2 Sensor Live Waveform (0.0 – 1.0V)
            </span>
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
            <span className="card-label">Fuel Trims · B1</span>
            <span className={trimTagClass}>{trimTagText}</span>
          </div>

          <div className="trim-block">
            <div className="trim-head">
              <span style={{ color: 'var(--ink-secondary)' }}>STFT (0x06)</span>
              <strong className="mono-num">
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
              <span style={{ color: 'var(--ink-secondary)' }}>LTFT (0x07)</span>
              <strong className="mono-num">
                {ltftB1Pct !== null
                  ? `${formatSignedFixed(ltftB1Pct, 1)}%`
                  : '—'}
              </strong>
            </div>
            <div className="trim-track">
              <div className="trim-center-line" />
              <div className="trim-fill" style={getTrimBarStyle(ltftB1Pct)} />
            </div>
            <div className="trim-scale">
              <span>-25% RICH</span>
              <span>0%</span>
              <span>+25% LEAN</span>
            </div>
          </div>
        </div>
      </div>

      <div className="pid-grid">
        {pids.map((p, idx) => (
          <button
            key={p.hex}
            type="button"
            className={`pid-tile${idx === focusedPid ? ' focused' : ''}`}
            onClick={() => onFocusPid(idx)}
          >
            <div className="pid-tile-top">
              <span className="pid-name">{p.name}</span>
              <span className="pid-hex">{p.hex}</span>
            </div>
            <div className="pid-val">
              {p.val}
              <span className="pid-unit">{p.unit}</span>
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}
