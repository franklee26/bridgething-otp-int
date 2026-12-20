import { useCallback, useEffect, useRef, useState } from 'react';
import { BleScannerModal } from './components/BleScannerModal';
import { ClearDtcModal } from './components/ClearDtcModal';
import { CockpitView } from './components/CockpitView';
import { CodesView } from './components/CodesView';
import { FreezeView } from './components/FreezeView';
import { SensorsView } from './components/SensorsView';
import { StatusFooter } from './components/StatusFooter';
import { ToastBanner } from './components/ToastBanner';
import { TopBar } from './components/TopBar';
import { useBridgeThingRuntime } from './hooks/useBridgeThingClock';
import { useHardwareInput } from './hooks/useHardwareInput';
import { useObdTelemetry } from './hooks/useObdTelemetry';
import { VIEW_ORDER, type ViewId } from './types/obd';

function initialViewFromQuery(): ViewId {
  if (typeof window === 'undefined') return 'cockpit';
  try {
    const raw = new URLSearchParams(window.location.search).get('view');
    if (!raw) return 'cockpit';
    if (raw === '0' || raw === 'cockpit') return 'cockpit';
    if (raw === '1' || raw === 'sensors') return 'sensors';
    if (raw === '2' || raw === 'codes') return 'codes';
    if (raw === '3' || raw === 'freeze') return 'freeze';
  } catch {
    // Ignore malformed search params
  }
  return 'cockpit';
}

export function App() {
  const obd = useObdTelemetry();
  const { clockText, ambientLevel } = useBridgeThingRuntime();

  const [activeView, setActiveView] = useState<ViewId>(initialViewFromQuery);
  const [nightMode, setNightMode] = useState(false);
  const manualNightOverrideRef = useRef(false);

  const [selectedDtc, setSelectedDtc] = useState(0);
  const [focusedPid, setFocusedPid] = useState(0);
  const [clearModalOpen, setClearModalOpen] = useState(false);
  const [bleModalOpen, setBleModalOpen] = useState(false);
  const [selectedBleIndex, setSelectedBleIndex] = useState(0);

  const {
    setView: sendViewToBackend,
    scanDevices,
    connectDevice,
    clearDtcs,
  } = obd;

  // Sync initial view to obdClient once on mount
  useEffect(() => {
    sendViewToBackend(activeView);
    // Only send initial query-derived view on mount; switches send directly
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Optional auto-night hysteresis from BridgeThing ambient light sensor (0..100)
  // until the driver manually toggles Night Mode with [M].
  useEffect(() => {
    if (ambientLevel === null || manualNightOverrideRef.current) return;
    setNightMode((prev) => {
      if (!prev && ambientLevel <= 12) return true;
      if (prev && ambientLevel >= 28) return false;
      return prev;
    });
  }, [ambientLevel]);

  // Keep DTC selection in range when DTC list shrinks
  useEffect(() => {
    setSelectedDtc((prev) =>
      obd.dtcs.length === 0 ? 0 : Math.min(prev, obd.dtcs.length - 1),
    );
  }, [obd.dtcs.length]);

  // Keep BLE selection in range when scan results update
  useEffect(() => {
    setSelectedBleIndex((prev) =>
      obd.scannedDevices.length === 0
        ? 0
        : Math.min(prev, obd.scannedDevices.length - 1),
    );
  }, [obd.scannedDevices.length]);

  const switchView = useCallback(
    (next: ViewId) => {
      setClearModalOpen(false);
      setBleModalOpen(false);
      setActiveView(next);
      sendViewToBackend(next);
    },
    [sendViewToBackend],
  );

  const toggleNight = useCallback(() => {
    manualNightOverrideRef.current = true;
    setNightMode((prev) => !prev);
  }, []);

  const openBleScanner = useCallback(() => {
    setSelectedBleIndex(0);
    setBleModalOpen(true);
    scanDevices();
  }, [scanDevices]);

  const handleConnectBle = useCallback(
    (mac: string | null) => {
      connectDevice(mac);
      setBleModalOpen(false);
    },
    [connectDevice],
  );

  const handleConfirmClearDtcs = useCallback(() => {
    setClearModalOpen(false);
    clearDtcs();
  }, [clearDtcs]);

  const openFreezeView = useCallback(() => {
    switchView('freeze');
  }, [switchView]);

  const openClearModal = useCallback(() => {
    setClearModalOpen(true);
  }, []);

  const closeClearModal = useCallback(() => {
    setClearModalOpen(false);
  }, []);

  const closeBleModal = useCallback(() => {
    setBleModalOpen(false);
  }, []);

  const handleBack = useCallback(() => {
    if (clearModalOpen) {
      setClearModalOpen(false);
      return;
    }
    if (bleModalOpen) {
      setBleModalOpen(false);
      return;
    }
    if (activeView !== 'cockpit') {
      switchView('cockpit');
    }
  }, [activeView, bleModalOpen, clearModalOpen, switchView]);

  const handleEnter = useCallback(() => {
    if (clearModalOpen) {
      handleConfirmClearDtcs();
      return;
    }
    if (bleModalOpen) {
      if (obd.scannedDevices.length > 0) {
        const safeIdx = Math.min(
          selectedBleIndex,
          obd.scannedDevices.length - 1,
        );
        handleConnectBle(obd.scannedDevices[safeIdx].mac);
      }
      return;
    }
    if (activeView === 'codes' && obd.dtcs.length > 0) {
      switchView('freeze');
      return;
    }
    if (activeView === 'freeze') {
      openBleScanner();
    }
  }, [
    activeView,
    bleModalOpen,
    clearModalOpen,
    handleConfirmClearDtcs,
    handleConnectBle,
    obd.dtcs.length,
    obd.scannedDevices,
    openBleScanner,
    selectedBleIndex,
    switchView,
  ]);

  const handleRotateDial = useCallback(
    (dir: 1 | -1) => {
      if (clearModalOpen) return;

      if (bleModalOpen) {
        const len = obd.scannedDevices.length;
        if (len > 0) {
          setSelectedBleIndex((prev) => (prev + dir + len) % len);
        }
        return;
      }

      if (activeView === 'codes' && obd.dtcs.length > 0) {
        const len = obd.dtcs.length;
        setSelectedDtc((prev) => (prev + dir + len) % len);
        return;
      }

      if (activeView === 'sensors') {
        setFocusedPid((prev) => (prev + dir + 6) % 6);
        return;
      }

      const curIdx = VIEW_ORDER.indexOf(activeView);
      const nextIdx = (curIdx + dir + VIEW_ORDER.length) % VIEW_ORDER.length;
      switchView(VIEW_ORDER[nextIdx]);
    },
    [
      activeView,
      bleModalOpen,
      clearModalOpen,
      obd.dtcs.length,
      obd.scannedDevices.length,
      switchView,
    ],
  );

  useHardwareInput({
    onSwitchView: switchView,
    onToggleNight: toggleNight,
    onBack: handleBack,
    onEnter: handleEnter,
    onRotateDial: handleRotateDial,
  });

  return (
    <main className={`ct-screen${nightMode ? ' night-mode' : ''}`}>
      <TopBar
        activeView={activeView}
        onSelectView={switchView}
        daemonConnected={obd.daemonConnected}
        connection={obd.connection}
        telemetryStore={obd.telemetryStore}
        dtcCount={Math.max(obd.dtcs.length, obd.dtcCount)}
        clockText={clockText}
      />

      <section className="ct-body">
        {activeView === 'cockpit' && (
          <CockpitView
            daemonConnected={obd.daemonConnected}
            connection={obd.connection}
            telemetryStore={obd.telemetryStore}
            nightMode={nightMode}
          />
        )}

        {activeView === 'sensors' && (
          <SensorsView
            telemetryStore={obd.telemetryStore}
            focusedPid={focusedPid}
            onFocusPid={setFocusedPid}
            nightMode={nightMode}
          />
        )}

        {activeView === 'codes' && (
          <CodesView
            daemonConnected={obd.daemonConnected}
            connection={obd.connection}
            dtcs={obd.dtcs}
            milOn={obd.milOn}
            selectedDtc={selectedDtc}
            onSelectDtc={setSelectedDtc}
            onRefreshDtcs={obd.refreshDtcs}
            onOpenFreeze={openFreezeView}
            onOpenClearModal={openClearModal}
          />
        )}

        {activeView === 'freeze' && (
          <FreezeView
            daemonConnected={obd.daemonConnected}
            daemonUrl={obd.daemonUrl}
            connection={obd.connection}
            telemetryStore={obd.telemetryStore}
            freezeFrame={obd.freezeFrame}
            onOpenBleScanner={openBleScanner}
          />
        )}
      </section>

      <StatusFooter
        daemonConnected={obd.daemonConnected}
        connection={obd.connection}
      />

      <ClearDtcModal
        open={clearModalOpen}
        onCancel={closeClearModal}
        onConfirm={handleConfirmClearDtcs}
      />

      <BleScannerModal
        open={bleModalOpen}
        scanning={obd.scanningDevices}
        devices={obd.scannedDevices}
        rememberedMac={obd.connection.rememberedMac ?? null}
        selectedIndex={selectedBleIndex}
        onSelectIndex={setSelectedBleIndex}
        onRescan={obd.scanDevices}
        onConnect={handleConnectBle}
        onClose={closeBleModal}
      />

      <ToastBanner toast={obd.toast} onDismiss={obd.dismissToast} />
    </main>
  );
}
