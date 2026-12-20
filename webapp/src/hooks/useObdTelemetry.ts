import { useCallback, useEffect, useRef, useState } from 'react';
import { ObdClient, resolveObdWsUrl } from '../services/obdClient';
import { TelemetryStore } from '../services/telemetryStore';
import {
  createDefaultConnection,
  type ConnectionInfo,
  type DtcEntry,
  type FreezeFrame,
  type ScannedDevice,
  type ServerMessage,
  type ViewId,
} from '../types/obd';

export interface ToastNotice {
  id: number;
  ok: boolean;
  message: string;
}

export interface ObdTelemetryState {
  daemonConnected: boolean;
  daemonUrl: string;
  connection: ConnectionInfo;
  telemetryStore: TelemetryStore;
  dtcs: DtcEntry[];
  freezeFrame: FreezeFrame | null;
  milOn: boolean;
  dtcCount: number;
  scannedDevices: ScannedDevice[];
  scanningDevices: boolean;
  toast: ToastNotice | null;
  dismissToast: () => void;
  setView: (view: ViewId) => void;
  refreshDtcs: () => void;
  clearDtcs: () => void;
  scanDevices: () => void;
  connectDevice: (mac: string | null) => void;
  setMockScenario: (scenario: 'fault' | 'healthy' | 'hot') => void;
}

const SCAN_TIMEOUT_MS = 12_000;
const TOAST_DURATION_MS = 3_400;

function sameConnectionMeta(a: ConnectionInfo, b: ConnectionInfo): boolean {
  return (
    a.status === b.status &&
    a.transport === b.transport &&
    a.adapterName === b.adapterName &&
    a.adapterMac === b.adapterMac &&
    (a.rememberedMac ?? null) === (b.rememberedMac ?? null) &&
    a.serviceUuid === b.serviceUuid &&
    a.protocol === b.protocol &&
    a.protocolDetail === b.protocolDetail &&
    a.supportedPidCount === b.supportedPidCount &&
    a.daemonUrl === b.daemonUrl &&
    a.error === b.error
  );
}

export function useObdTelemetry(): ObdTelemetryState {
  const wsUrlRef = useRef<string>(resolveObdWsUrl());
  const storeRef = useRef<TelemetryStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = new TelemetryStore();
  }
  const telemetryStore = storeRef.current;

  const clientRef = useRef<ObdClient | null>(null);
  const scanTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const toastSeqRef = useRef(0);
  const milOnRef = useRef(false);
  const dtcCountRef = useRef(0);
  const hasLiveTelemetryRef = useRef(false);

  const [daemonConnected, setDaemonConnected] = useState(false);
  const [connection, setConnection] = useState<ConnectionInfo>(() =>
    createDefaultConnection(wsUrlRef.current),
  );
  const [dtcs, setDtcs] = useState<DtcEntry[]>([]);
  const [freezeFrame, setFreezeFrame] = useState<FreezeFrame | null>(null);
  const [milOn, setMilOn] = useState(false);
  const [dtcCount, setDtcCount] = useState(0);
  const [scannedDevices, setScannedDevices] = useState<ScannedDevice[]>([]);
  const [scanningDevices, setScanningDevices] = useState(false);
  const [toast, setToast] = useState<ToastNotice | null>(null);

  const showToast = useCallback((ok: boolean, message: string) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    const id = ++toastSeqRef.current;
    setToast({ id, ok, message });
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast((prev) => (prev && prev.id === id ? null : prev));
    }, TOAST_DURATION_MS);
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  const clearScanTimer = useCallback(() => {
    if (scanTimerRef.current !== null) {
      window.clearTimeout(scanTimerRef.current);
      scanTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const syncCoarseFaultFlags = (nextMilOn: boolean, nextDtcCount: number) => {
      if (nextMilOn !== milOnRef.current) {
        milOnRef.current = nextMilOn;
        setMilOn(nextMilOn);
      }
      if (nextDtcCount !== dtcCountRef.current) {
        dtcCountRef.current = nextDtcCount;
        setDtcCount(nextDtcCount);
      }
    };

    const handleMessage = (msg: ServerMessage) => {
      switch (msg.type) {
        case 'snapshot': {
          hasLiveTelemetryRef.current =
            msg.connection.status === 'connected' ||
            msg.o2History.b1s1.length > 0 ||
            msg.o2History.b1s2.length > 0 ||
            msg.telemetry.rpm !== null;
          telemetryStore.applySnapshot(
            msg.telemetry,
            msg.o2History,
            msg.connection.pollHz,
          );
          setConnection((prev) =>
            sameConnectionMeta(prev, msg.connection) ? prev : msg.connection,
          );
          syncCoarseFaultFlags(msg.telemetry.milOn, msg.telemetry.dtcCount);
          setDtcs(msg.dtcs);
          setFreezeFrame(msg.freezeFrame);
          break;
        }
        case 'telemetry': {
          hasLiveTelemetryRef.current = true;
          telemetryStore.applyTelemetry(msg.telemetry, msg.o2Delta, msg.pollHz);
          syncCoarseFaultFlags(msg.telemetry.milOn, msg.telemetry.dtcCount);
          break;
        }
        case 'connection': {
          const nextStatus = msg.connection.status;
          if (
            hasLiveTelemetryRef.current &&
            (nextStatus === 'connecting' ||
              nextStatus === 'disconnected' ||
              nextStatus === 'error')
          ) {
            hasLiveTelemetryRef.current = false;
            telemetryStore.reset();
            syncCoarseFaultFlags(false, 0);
          } else {
            telemetryStore.setPollHz(msg.connection.pollHz);
          }

          setConnection((prev) =>
            sameConnectionMeta(prev, msg.connection) ? prev : msg.connection,
          );
          break;
        }
        case 'diagnostics': {
          setDtcs(msg.dtcs);
          setFreezeFrame(msg.freezeFrame);
          break;
        }
        case 'scan_result': {
          clearScanTimer();
          setScanningDevices(false);
          const sorted = [...msg.devices].sort((a, b) => {
            if (a.connected !== b.connected) return a.connected ? -1 : 1;
            const rssiA = a.rssi ?? Number.NEGATIVE_INFINITY;
            const rssiB = b.rssi ?? Number.NEGATIVE_INFINITY;
            if (rssiA !== rssiB) return rssiB - rssiA;
            return a.mac.localeCompare(b.mac);
          });
          setScannedDevices(sorted);
          break;
        }
        case 'command_ack':
          if (msg.command === 'scan_devices' && !msg.ok) {
            clearScanTimer();
            setScanningDevices(false);
          }
          if (
            msg.ok &&
            (msg.command === 'set_view' || msg.command === 'scan_devices')
          ) {
            break;
          }
          showToast(
            msg.ok,
            msg.message || `${msg.command}: ${msg.ok ? 'OK' : 'Failed'}`,
          );
          break;
      }
    };

    const client = new ObdClient(
      {
        onSocketState: (connected) => {
          setDaemonConnected(connected);
          if (!connected) {
            clearScanTimer();
            setScanningDevices(false);
          }
        },
        onMessage: handleMessage,
      },
      wsUrlRef.current,
    );

    clientRef.current = client;
    client.connect();

    return () => {
      clearScanTimer();
      telemetryStore.cancelPending();
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      client.dispose();
      if (clientRef.current === client) {
        clientRef.current = null;
      }
    };
  }, [clearScanTimer, showToast, telemetryStore]);

  const setView = useCallback((view: ViewId) => {
    clientRef.current?.send({ type: 'set_view', view });
  }, []);

  const refreshDtcs = useCallback(() => {
    const sent = clientRef.current?.send({ type: 'refresh_dtcs' }) ?? false;
    if (!sent) {
      showToast(false, 'Daemon offline — unable to rescan DTCs');
    } else {
      showToast(true, 'Scanning Modes 03 / 07 / 0A...');
    }
  }, [showToast]);

  const clearDtcs = useCallback(() => {
    const sent = clientRef.current?.send({ type: 'clear_dtcs' }) ?? false;
    if (!sent) {
      showToast(false, 'Daemon offline — unable to send Mode 04');
    }
  }, [showToast]);

  const scanDevices = useCallback(() => {
    const sent = clientRef.current?.send({ type: 'scan_devices' }) ?? false;
    if (!sent) {
      setScanningDevices(false);
      showToast(false, 'Daemon offline — cannot scan Bluetooth');
      return;
    }
    setScanningDevices(true);
    clearScanTimer();
    scanTimerRef.current = window.setTimeout(() => {
      scanTimerRef.current = null;
      setScanningDevices(false);
    }, SCAN_TIMEOUT_MS);
  }, [clearScanTimer, showToast]);

  const connectDevice = useCallback(
    (mac: string | null) => {
      const sent =
        clientRef.current?.send({ type: 'connect_device', mac }) ?? false;
      if (!sent) {
        showToast(false, 'Daemon offline — cannot connect adapter');
      } else {
        showToast(
          true,
          mac ? `Connecting to ${mac}...` : 'Auto-connecting adapter...',
        );
      }
    },
    [showToast],
  );

  const setMockScenario = useCallback(
    (scenario: 'fault' | 'healthy' | 'hot') => {
      clientRef.current?.send({ type: 'set_mock_scenario', scenario });
    },
    [],
  );

  return {
    daemonConnected,
    daemonUrl: wsUrlRef.current,
    connection,
    telemetryStore,
    dtcs,
    freezeFrame,
    milOn,
    dtcCount,
    scannedDevices,
    scanningDevices,
    toast,
    dismissToast,
    setView,
    refreshDtcs,
    clearDtcs,
    scanDevices,
    connectDevice,
    setMockScenario,
  };
}
