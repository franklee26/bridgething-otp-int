import type { ConnectionInfo, O2History, Telemetry } from '../types/obd';
import {
  celsiusToFahrenheit,
  clamp,
  formatFixed,
  formatInt,
  formatSignedFixed,
} from '../utils/format';
import { TachometerArc } from './TachometerArc';

interface CockpitViewProps {
  daemonConnected: boolean;
  connection: ConnectionInfo;
  telemetry: Telemetry;
  o2History: O2History;
  nightMode: boolean;
}

export function CockpitView({
  daemonConnected,
  connection,
  telemetry,
  o2History,
  nightMode,
}: CockpitViewProps) {
  const {
    rpm,
    speedMph,
    engineLoadPct,
    intakeTempC,
    throttlePct,
    coolantTempC,
    voltageV,
    voltageSource,
    o2B1S1V,
    o2B1S2V,
    stftB1Pct,
    ltftB1Pct,
    lambda,
    fuelSystemStatus,
  } = telemetry;

  // RPM state tag
  let rpmTagText = 'CLOSED LOOP';
  let rpmTagClass = 'status-tag tag-cyan';
  if ((!daemonConnected || connection.status !== 'connected') && rpm === null) {
    rpmTagText = daemonConnected ? connection.status.toUpperCase() : 'OFFLINE';
    rpmTagClass = 'status-tag tag-muted';
  } else if (rpm !== null && rpm >= 6800) {
    rpmTagText = 'REDLINE';
    rpmTagClass = 'status-tag tag-crit';
  } else if (rpm !== null && rpm >= 6000) {
    rpmTagText = 'SHIFT WARN';
    rpmTagClass = 'status-tag tag-warn';
  } else if (fuelSystemStatus) {
    rpmTagText = fuelSystemStatus.toUpperCase();
    rpmTagClass = /OPEN/i.test(fuelSystemStatus)
      ? 'status-tag tag-warn'
      : 'status-tag tag-cyan';
  }

  const effectiveLambda =
    lambda !== null
      ? lambda
      : stftB1Pct !== null
        ? 1 - stftB1Pct / 200
        : null;
  const throttleScale =
    throttlePct !== null ? clamp(throttlePct / 100, 0, 1) : 0;

  // Coolant temp state
  const coolantF = celsiusToFahrenheit(coolantTempC);
  const coolantPipLeft =
    coolantTempC !== null
      ? clamp(((coolantTempC - 40) / 80) * 100, 2, 98)
      : null;
  let coolantTagText = 'NO DATA';
  let coolantTagClass = 'status-tag tag-muted';
  let coolantColor = 'var(--ink-primary)';
  if (coolantTempC !== null) {
    if (coolantTempC >= 106) {
      coolantTagText = 'OVERHEAT';
      coolantTagClass = 'status-tag tag-crit';
      coolantColor = '#ef4444';
    } else if (coolantTempC < 70) {
      coolantTagText = 'WARMUP';
      coolantTagClass = 'status-tag tag-cyan';
    } else {
      coolantTagText = 'OPERATING';
      coolantTagClass = 'status-tag tag-ok';
    }
  }

  // Voltage state
  const voltPipLeft =
    voltageV !== null ? clamp(((voltageV - 11.0) / 4.5) * 100, 2, 98) : null;
  let voltTagText = 'NO DATA';
  let voltTagClass = 'status-tag tag-muted';
  let voltColor = 'var(--ink-primary)';
  if (voltageV !== null) {
    if (voltageV < 12.2) {
      voltTagText = 'LOW BATT';
      voltTagClass = 'status-tag tag-crit';
      voltColor = '#ef4444';
    } else if (voltageV > 14.9) {
      voltTagText = 'OVERCHG';
      voltTagClass = 'status-tag tag-warn';
      voltColor = '#f59e0b';
    } else {
      voltTagText = 'ALT OK';
      voltTagClass = 'status-tag tag-ok';
    }
  }

  // O2 sparkline points
  const sparkSlice = o2History.b1s1.slice(-36);
  const sparkPoints =
    sparkSlice.length >= 2
      ? sparkSlice
          .map((v, i) => {
            const x = (i / (sparkSlice.length - 1)) * 138 + 2;
            const y = 40 - clamp(v, 0, 1) * 34;
            return `${x.toFixed(1)},${y.toFixed(1)}`;
          })
          .join(' ')
      : '';

  const stftTagClass =
    stftB1Pct === null
      ? 'status-tag tag-muted'
      : Math.abs(stftB1Pct) > 10
        ? 'status-tag tag-warn'
        : 'status-tag tag-cyan';

  return (
    <div className="view-cockpit">
      {/* Left Hero: Tachometer Arc */}
      <div className="card tach-card">
        <div className="card-header">
          <span className="card-label">Engine Speed · Mode 01</span>
          <span className={rpmTagClass}>{rpmTagText}</span>
        </div>

        <div className="tach-stage">
          <TachometerArc rpm={rpm} nightMode={nightMode} />

          <div className="tach-substats">
            <div className="substat">
              <div className="substat-val">
                <span>{formatInt(speedMph)}</span>
                <span className="substat-unit">MPH</span>
              </div>
              <div className="substat-lbl">Vehicle Speed</div>
            </div>
            <div className="substat">
              <div className="substat-val">
                <span>{formatInt(engineLoadPct)}</span>
                <span className="substat-unit">%</span>
              </div>
              <div className="substat-lbl">Calc Load</div>
            </div>
            <div className="substat">
              <div className="substat-val">
                <span>{formatInt(intakeTempC)}</span>
                <span className="substat-unit">°C</span>
              </div>
              <div className="substat-lbl">Intake Air</div>
            </div>
          </div>
        </div>

        <div className="throttle-strip">
          <div className="throttle-meta">
            <span>THROTTLE POS (0x11)</span>
            <span className="mono-num">
              {throttlePct !== null ? `${formatFixed(throttlePct, 1)}%` : '—'} · λ{' '}
              {formatFixed(effectiveLambda, 2)}
            </span>
          </div>
          <div className="bar-track">
            <div
              className="bar-fill"
              style={{ transform: `scaleX(${throttleScale.toFixed(4)})` }}
            />
          </div>
        </div>
      </div>

      {/* Right Stack: Coolant, Voltage, O2 */}
      <div className="cockpit-rail">
        <div className="card metric-card">
          <div className="card-header">
            <span className="card-label">Coolant Temp</span>
            <span className={coolantTagClass}>{coolantTagText}</span>
          </div>
          <div className="metric-main">
            <div>
              <span className="metric-big" style={{ color: coolantColor }}>
                {formatInt(coolantTempC)}
              </span>
              <span className="metric-unit">°C</span>
            </div>
            <span className="metric-aux">
              {coolantF !== null ? `${coolantF} °F` : '— °F'}
            </span>
          </div>
          <div>
            <div className="range-bar">
              <div className="range-zone-temp" />
              {coolantPipLeft !== null && (
                <div
                  className="range-pip"
                  style={{ left: `${coolantPipLeft.toFixed(1)}%` }}
                />
              )}
            </div>
            <div className="range-ticks">
              <span>40°C</span>
              <span>90°C NOM</span>
              <span>120°C</span>
            </div>
          </div>
        </div>

        <div className="card metric-card">
          <div className="card-header">
            <span className="card-label">Battery / ECU</span>
            <span className={voltTagClass}>{voltTagText}</span>
          </div>
          <div className="metric-main">
            <div>
              <span className="metric-big" style={{ color: voltColor }}>
                {formatFixed(voltageV, 1)}
              </span>
              <span className="metric-unit">V</span>
            </div>
            <span className="metric-aux">
              {voltageSource ?? 'PID 0x42 / ATRV'}
            </span>
          </div>
          <div>
            <div className="range-bar">
              <div className="range-zone-volt" />
              {voltPipLeft !== null && (
                <div
                  className="range-pip"
                  style={{ left: `${voltPipLeft.toFixed(1)}%` }}
                />
              )}
            </div>
            <div className="range-ticks">
              <span>11.0V</span>
              <span>14.2V CHG</span>
              <span>15.5V</span>
            </div>
          </div>
        </div>

        <div className="card metric-card o2-card">
          <div className="card-header">
            <span className="card-label">O2 Bank 1 · S1</span>
            <span className={stftTagClass}>
              {stftB1Pct !== null
                ? `STFT ${formatSignedFixed(stftB1Pct, 1)}%`
                : 'STFT —'}
            </span>
          </div>
          <div className="o2-row">
            <div>
              <span className="o2-val-sm">{formatFixed(o2B1S1V, 2)}</span>
              <span className="metric-unit">V</span>
            </div>
            <div className="o2-spark">
              <svg width="142" height="44" viewBox="0 0 142 44" aria-hidden="true">
                <line
                  x1="0"
                  y1="22"
                  x2="142"
                  y2="22"
                  stroke="#253247"
                  strokeDasharray="3 3"
                  strokeWidth="1"
                />
                {sparkPoints && (
                  <polyline
                    fill="none"
                    stroke={nightMode ? '#e06c3a' : '#00d8ff'}
                    strokeWidth="2"
                    strokeLinejoin="round"
                    points={sparkPoints}
                  />
                )}
              </svg>
            </div>
          </div>
          <div className="o2-foot">
            <span>
              LTFT{' '}
              <strong className="mono-num" style={{ color: 'var(--ink-primary)' }}>
                {ltftB1Pct !== null ? `${formatSignedFixed(ltftB1Pct, 1)}%` : '—'}
              </strong>
            </span>
            <span>
              B1S2{' '}
              <strong className="mono-num" style={{ color: 'var(--emerald)' }}>
                {o2B1S2V !== null ? `${formatFixed(o2B1S2V, 2)}V` : '—'}
              </strong>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
