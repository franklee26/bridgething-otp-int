import { memo, useLayoutEffect, useRef } from 'react';
import type { TelemetryStore } from '../services/telemetryStore';
import type { ConnectionInfo } from '../types/obd';
import {
  celsiusToFahrenheit,
  clamp,
  formatFixed,
  formatInt,
} from '../utils/format';
import { TachometerArc } from './TachometerArc';

interface CockpitViewProps {
  daemonConnected: boolean;
  connection: ConnectionInfo;
  telemetryStore: TelemetryStore;
  nightMode: boolean;
}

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

export const CockpitView = memo(function CockpitView({
  daemonConnected,
  connection,
  telemetryStore,
  nightMode,
}: CockpitViewProps) {
  const rpmTagRef = useRef<HTMLSpanElement | null>(null);
  const speedValRef = useRef<HTMLSpanElement | null>(null);
  const loadValRef = useRef<HTMLSpanElement | null>(null);

  const coolantTagRef = useRef<HTMLSpanElement | null>(null);
  const coolantValRef = useRef<HTMLSpanElement | null>(null);
  const coolantPipTrackRef = useRef<HTMLDivElement | null>(null);

  const voltTagRef = useRef<HTMLSpanElement | null>(null);
  const voltValRef = useRef<HTMLSpanElement | null>(null);
  const voltPipTrackRef = useRef<HTMLDivElement | null>(null);

  const transTagRef = useRef<HTMLSpanElement | null>(null);
  const transValRef = useRef<HTMLSpanElement | null>(null);
  const transConvRef = useRef<HTMLSpanElement | null>(null);
  const transPipTrackRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    let lastCoolantColor = '';
    let lastCoolantPipTransform = '';
    let lastCoolantPipOpacity = '';
    let lastVoltColor = '';
    let lastVoltPipTransform = '';
    let lastVoltPipOpacity = '';
    let lastTransColor = '';
    let lastTransPipTransform = '';
    let lastTransPipOpacity = '';

    const sync = () => {
      const {
        rpm,
        speedMph,
        engineLoadPct,
        coolantTempC,
        voltageV,
        transTempC,
        transConverterTempC,
        fuelSystemStatus,
      } = telemetryStore.telemetry;

      // RPM state tag
      let rpmTagText = 'CLOSED LOOP';
      let rpmTagClass = 'status-tag tag-cyan tach-corner-right';
      if (
        (!daemonConnected || connection.status !== 'connected') &&
        rpm === null
      ) {
        rpmTagText = daemonConnected
          ? connection.status.toUpperCase()
          : 'OFFLINE';
        rpmTagClass = 'status-tag tag-muted tach-corner-right';
      } else if (rpm !== null && rpm >= 6800) {
        rpmTagText = 'REDLINE';
        rpmTagClass = 'status-tag tag-crit tach-corner-right';
      } else if (rpm !== null && rpm >= 6000) {
        rpmTagText = 'SHIFT WARN';
        rpmTagClass = 'status-tag tag-warn tach-corner-right';
      } else if (fuelSystemStatus) {
        rpmTagText = fuelSystemStatus.toUpperCase();
        rpmTagClass = /OPEN/i.test(fuelSystemStatus)
          ? 'status-tag tag-warn tach-corner-right'
          : 'status-tag tag-cyan tach-corner-right';
      }
      setText(rpmTagRef.current, rpmTagText);
      setClass(rpmTagRef.current, rpmTagClass);

      // Speed & Load
      setText(speedValRef.current, formatInt(speedMph));
      setText(loadValRef.current, formatInt(engineLoadPct));

      // Coolant temp state (US Imperial °F only; range 104°F..248°F, HOT >= 223°F, WARMUP < 158°F)
      const coolantF = celsiusToFahrenheit(coolantTempC);
      const coolantFRound = coolantF !== null ? Math.round(coolantF) : null;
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
      setText(coolantTagRef.current, coolantTagText);
      setClass(coolantTagRef.current, coolantTagClass);
      setText(coolantValRef.current, formatInt(coolantF));
      if (coolantValRef.current && coolantColor !== lastCoolantColor) {
        lastCoolantColor = coolantColor;
        coolantValRef.current.style.color = coolantColor;
      }

      const coolantTrack = coolantPipTrackRef.current;
      if (coolantTrack) {
        if (coolantF !== null) {
          const pct = clamp(((coolantF - 104) / (248 - 104)) * 100, 3, 97);
          const tx = `translateX(${pct.toFixed(1)}%)`;
          if (tx !== lastCoolantPipTransform) {
            lastCoolantPipTransform = tx;
            coolantTrack.style.transform = tx;
          }
          if (lastCoolantPipOpacity !== '1') {
            lastCoolantPipOpacity = '1';
            coolantTrack.style.opacity = '1';
          }
        } else if (lastCoolantPipOpacity !== '0') {
          lastCoolantPipOpacity = '0';
          coolantTrack.style.opacity = '0';
        }
      }

      // Battery voltage state (11.0V..15.5V)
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
      setText(voltTagRef.current, voltTagText);
      setClass(voltTagRef.current, voltTagClass);
      setText(voltValRef.current, formatFixed(voltageV, 1));
      if (voltValRef.current && voltColor !== lastVoltColor) {
        lastVoltColor = voltColor;
        voltValRef.current.style.color = voltColor;
      }

      const voltTrack = voltPipTrackRef.current;
      if (voltTrack) {
        if (voltageV !== null) {
          const pct = clamp(((voltageV - 11.0) / 4.5) * 100, 3, 97);
          const tx = `translateX(${pct.toFixed(1)}%)`;
          if (tx !== lastVoltPipTransform) {
            lastVoltPipTransform = tx;
            voltTrack.style.transform = tx;
          }
          if (lastVoltPipOpacity !== '1') {
            lastVoltPipOpacity = '1';
            voltTrack.style.opacity = '1';
          }
        } else if (lastVoltPipOpacity !== '0') {
          lastVoltPipOpacity = '0';
          voltTrack.style.opacity = '0';
        }
      }

      // Transmission fluid temp state (Toyota A750E/A750F ATF in US Imperial °F;
      // range 80°F..250°F, HOT >= 225°F, WARM >= 205°F, COLD < 115°F, OK 115..204°F)
      const transTempF = celsiusToFahrenheit(transTempC ?? null);
      const transFRound = transTempF !== null ? Math.round(transTempF) : null;
      let transTagText = 'NO DATA';
      let transTagClass = 'status-tag tag-muted';
      let transColor = 'var(--ink-primary)';
      if (transFRound !== null) {
        if (transFRound >= 225) {
          transTagText = 'HOT';
          transTagClass = 'status-tag tag-crit';
          transColor = '#ef4444';
        } else if (transFRound >= 205) {
          transTagText = 'WARM';
          transTagClass = 'status-tag tag-warn';
          transColor = '#f59e0b';
        } else if (transFRound < 115) {
          transTagText = 'COLD';
          transTagClass = 'status-tag tag-cyan';
        } else {
          transTagText = 'OK';
          transTagClass = 'status-tag tag-ok';
        }
      }
      setText(transTagRef.current, transTagText);
      setClass(transTagRef.current, transTagClass);
      setText(transValRef.current, formatInt(transTempF));
      if (transValRef.current && transColor !== lastTransColor) {
        lastTransColor = transColor;
        transValRef.current.style.color = transColor;
      }

      const convF = celsiusToFahrenheit(transConverterTempC ?? null);
      const convFRound = convF !== null ? Math.round(convF) : null;
      if (convFRound !== null) {
        let convClass = 'trans-conv visible';
        if (convFRound >= 240) {
          convClass = 'trans-conv visible crit';
        } else if (convFRound >= 220) {
          convClass = 'trans-conv visible warn';
        }
        setText(transConvRef.current, `CONV ${convFRound}°F`);
        setClass(transConvRef.current, convClass);
      } else {
        setText(transConvRef.current, '');
        setClass(transConvRef.current, 'trans-conv');
      }

      const transTrack = transPipTrackRef.current;
      if (transTrack) {
        if (transTempF !== null) {
          const pct = clamp(((transTempF - 80) / (250 - 80)) * 100, 3, 97);
          const tx = `translateX(${pct.toFixed(1)}%)`;
          if (tx !== lastTransPipTransform) {
            lastTransPipTransform = tx;
            transTrack.style.transform = tx;
          }
          if (lastTransPipOpacity !== '1') {
            lastTransPipOpacity = '1';
            transTrack.style.opacity = '1';
          }
        } else if (lastTransPipOpacity !== '0') {
          lastTransPipOpacity = '0';
          transTrack.style.opacity = '0';
        }
      }
    };

    sync();
    return telemetryStore.subscribe(sync);
  }, [daemonConnected, connection, telemetryStore]);

  return (
    <div className="view-cockpit">
      {/* Left Hero: Dominant 230° Tachometer */}
      <div className="card tach-card">
        <span className="card-label tach-corner-left">RPM</span>
        <span ref={rpmTagRef} className="status-tag tag-muted tach-corner-right" />

        <div className="tach-stage">
          <TachometerArc telemetryStore={telemetryStore} nightMode={nightMode} />
        </div>

        <div className="tach-substats">
          <div className="substat">
            <span className="substat-lbl">SPEED</span>
            <div className="substat-val">
              <span ref={speedValRef} />
              <span className="substat-unit">MPH</span>
            </div>
          </div>
          <div className="substat">
            <span className="substat-lbl">LOAD</span>
            <div className="substat-val">
              <span ref={loadValRef} />
              <span className="substat-unit">%</span>
            </div>
          </div>
        </div>
      </div>

      {/* Right Stack: Coolant (°F), Battery (V), Trans Temp (°F) */}
      <div className="cockpit-rail">
        <div className="card metric-card">
          <div className="card-header">
            <span className="card-label">COOLANT</span>
            <span ref={coolantTagRef} className="status-tag tag-muted" />
          </div>
          <div className="metric-main">
            <div>
              <span ref={coolantValRef} className="metric-big" />
              <span className="metric-unit">°F</span>
            </div>
          </div>
          <div className="range-bar">
            <div className="range-zone-temp" />
            <div ref={coolantPipTrackRef} className="range-pip-track">
              <div className="range-pip" />
            </div>
          </div>
        </div>

        <div className="card metric-card">
          <div className="card-header">
            <span className="card-label">BATTERY</span>
            <span ref={voltTagRef} className="status-tag tag-muted" />
          </div>
          <div className="metric-main">
            <div>
              <span ref={voltValRef} className="metric-big" />
              <span className="metric-unit">V</span>
            </div>
          </div>
          <div className="range-bar">
            <div className="range-zone-volt" />
            <div ref={voltPipTrackRef} className="range-pip-track">
              <div className="range-pip" />
            </div>
          </div>
        </div>

        <div className="card metric-card">
          <div className="card-header">
            <span className="card-label">TRANS TEMP</span>
            <span ref={transTagRef} className="status-tag tag-muted" />
          </div>
          <div className="metric-main">
            <div>
              <span ref={transValRef} className="metric-big" />
              <span className="metric-unit">°F</span>
            </div>
            <span ref={transConvRef} className="trans-conv" />
          </div>
          <div className="range-bar">
            <div className="range-zone-trans" />
            <div ref={transPipTrackRef} className="range-pip-track">
              <div className="range-pip" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
