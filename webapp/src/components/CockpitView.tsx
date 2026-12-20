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
    coolantTempC,
    voltageV,
    o2B1S1V,
    stftB1Pct,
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

  // Coolant temp state (US Imperial °F only; range 104°F..248°F, HOT >= 223°F, WARMUP < 158°F)
  const coolantF = celsiusToFahrenheit(coolantTempC);
  const coolantFRound = coolantF !== null ? Math.round(coolantF) : null;
  const coolantPipLeft =
    coolantF !== null
      ? clamp(((coolantF - 104) / (248 - 104)) * 100, 3, 97)
      : null;
  let coolantTagText = 'NO DATA';
  let coolantTagClass = 'status-tag tag-muted';
  let coolantColor = 'var(--ink-primary)';
  if (coolantFRound !== null) {
    if (coolantFRound >= 223) {
      coolantTagText = 'HOT';
      coolantTagClass = 'status-tag tag-crit';
      coolantColor = '#ef4444';
    } else if (coolantFRound < 158) {
      coolantTagText = 'WARMUP';
      coolantTagClass = 'status-tag tag-cyan';
    } else {
      coolantTagText = 'OK';
      coolantTagClass = 'status-tag tag-ok';
    }
  }

  // Battery voltage state (11.0V..15.5V)
  const voltPipLeft =
    voltageV !== null ? clamp(((voltageV - 11.0) / 4.5) * 100, 3, 97) : null;
  let voltTagText = 'NO DATA';
  let voltTagClass = 'status-tag tag-muted';
  let voltColor = 'var(--ink-primary)';
  if (voltageV !== null) {
    if (voltageV < 12.2) {
      voltTagText = 'LOW';
      voltTagClass = 'status-tag tag-crit';
      voltColor = '#ef4444';
    } else if (voltageV > 14.9) {
      voltTagText = 'HIGH';
      voltTagClass = 'status-tag tag-warn';
      voltColor = '#f59e0b';
    } else {
      voltTagText = 'ALT OK';
      voltTagClass = 'status-tag tag-ok';
    }
  }

  // O2 sparkline points (150x52)
  const sparkSlice = o2History.b1s1.slice(-36);
  const sparkPoints =
    sparkSlice.length >= 2
      ? sparkSlice
          .map((v, i) => {
            const x = (i / (sparkSlice.length - 1)) * 144 + 3;
            const y = 46 - clamp(v, 0, 1) * 40;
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
      {/* Left Hero: Dominant 230° Tachometer */}
      <div className="card tach-card">
        <span className="card-label tach-corner-left">RPM</span>
        <span className={`${rpmTagClass} tach-corner-right`}>{rpmTagText}</span>

        <div className="tach-stage">
          <TachometerArc rpm={rpm} nightMode={nightMode} />
        </div>

        <div className="tach-substats">
          <div className="substat">
            <span className="substat-lbl">SPEED</span>
            <div className="substat-val">
              <span>{formatInt(speedMph)}</span>
              <span className="substat-unit">MPH</span>
            </div>
          </div>
          <div className="substat">
            <span className="substat-lbl">LOAD</span>
            <div className="substat-val">
              <span>{formatInt(engineLoadPct)}</span>
              <span className="substat-unit">%</span>
            </div>
          </div>
        </div>
      </div>

      {/* Right Stack: Coolant (°F), Battery (V), O2 B1·S1 */}
      <div className="cockpit-rail">
        <div className="card metric-card">
          <div className="card-header">
            <span className="card-label">COOLANT</span>
            <span className={coolantTagClass}>{coolantTagText}</span>
          </div>
          <div className="metric-main">
            <div>
              <span className="metric-big" style={{ color: coolantColor }}>
                {formatInt(coolantF)}
              </span>
              <span className="metric-unit">°F</span>
            </div>
          </div>
          <div className="range-bar">
            <div className="range-zone-temp" />
            {coolantPipLeft !== null && (
              <div
                className="range-pip"
                style={{ left: `${coolantPipLeft.toFixed(1)}%` }}
              />
            )}
          </div>
        </div>

        <div className="card metric-card">
          <div className="card-header">
            <span className="card-label">BATTERY</span>
            <span className={voltTagClass}>{voltTagText}</span>
          </div>
          <div className="metric-main">
            <div>
              <span className="metric-big" style={{ color: voltColor }}>
                {formatFixed(voltageV, 1)}
              </span>
              <span className="metric-unit">V</span>
            </div>
          </div>
          <div className="range-bar">
            <div className="range-zone-volt" />
            {voltPipLeft !== null && (
              <div
                className="range-pip"
                style={{ left: `${voltPipLeft.toFixed(1)}%` }}
              />
            )}
          </div>
        </div>

        <div className="card metric-card">
          <div className="card-header">
            <span className="card-label">O2 B1·S1</span>
            <span className={stftTagClass}>
              {stftB1Pct !== null
                ? `STFT ${formatSignedFixed(stftB1Pct, 1)}%`
                : 'STFT —'}
            </span>
          </div>
          <div className="o2-row">
            <div>
              <span className="o2-val-sm">{formatFixed(o2B1S1V, 2)}</span>
              <span className="o2-unit">V</span>
            </div>
            <div className="o2-spark">
              <svg width="150" height="52" viewBox="0 0 150 52" aria-hidden="true">
                <line
                  x1="0"
                  y1="26"
                  x2="150"
                  y2="26"
                  stroke="#283850"
                  strokeDasharray="4 4"
                  strokeWidth="1.2"
                />
                {sparkPoints && (
                  <polyline
                    fill="none"
                    stroke={nightMode ? '#e06c3a' : '#00d8ff'}
                    strokeWidth="2.8"
                    strokeLinejoin="round"
                    points={sparkPoints}
                  />
                )}
              </svg>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
