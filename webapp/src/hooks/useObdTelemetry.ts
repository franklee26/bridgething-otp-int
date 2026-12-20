import { useCallback, useEffect, useRef, useState } from 'react';
import { ObdClient, resolveObdWsUrl } from '../services/obdClient';
import {
  createDefaultConnection,
  EMPTY_O2_HISTORY,
  EMPTY_TELEMETRY,
  type ConnectionInfo,
  type DtcEntry,
  type FreezeFrame,
  type O2History,
  type ScannedDevice,
  type ServerMessage,
  type Telemetry,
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
  telemetry: Telemetry;
  o2History: O2History;
  dtcs: DtcEntry[];
  freezeFrame: FreezeFrame | null;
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

export function useObdTelemetry(): ObdTelemetryState {
  const wsUrlRef = useRef<string>(resolveObdWsUrl());
  const clientRef = useRef<ObdClient | null>(null);
  const scanTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const toastSeqRef = useRef(0);
  const lastDtcSigRef = useRef<string>('[]');
  const lastFreezeSigRef = useRef<string>('null');

  const [daemonConnected, setDaemonConnected] = useState(false);
  const [connection, setConnection] = useState<ConnectionInfo>(() =>
    createDefaultConnection(wsUrlRef.current),
  );
  const [telemetry, setTelemetry] = useState<Telemetry>(EMPTY_TELEMETRY);
  const [o2History, setO2History] = useState<O2History>(EMPTY_O2_HISTORY);
  const [dtcs, setDtcs] = useState<DtcEntry[]>([]);
  const [freezeFrame, setFreezeFrame] = useState<FreezeFrame | null>(null);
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
    const handleMessage = (msg: ServerMessage) => {
      switch (msg.type) {
        case 'snapshot': {
          setConnection(msg.connection);
          setTelemetry(msg.telemetry);
          setO2History(msg.o2History);
          const dtcSig = JSON.stringify(msg.dtcs);
          if (dtcSig !== lastDtcSigRef.current) {
            lastDtcSigRef.current = dtcSig;
            setDtcs(msg.dtcs);
          }
          const freezeSig = JSON.stringify(msg.freezeFrame);
          if (freezeSig !== lastFreezeSigRef.current) {
            lastFreezeSigRef.current = freezeSig;
            setFreezeFrame(msg.freezeFrame);
          }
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
          showToast(msg.ok, msg.message || `${msg.command}: ${msg.ok ? 'OK' : 'Failed'}`);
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
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      client.dispose();
      if (clientRef.current === client) {
        clientRef.current = null;
      }
    };
  }, [clearScanTimer, showToast]);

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
      const sent = clientRef.current?.send({ type: 'connect_device', mac }) ?? false;
      if (!sent) {
        showToast(false, 'Daemon offline — cannot connect adapter');
      } else {
        showToast(true, mac ? `Connecting to ${mac}...` : 'Auto-connecting adapter...');
      }
    },
    [showToast],
  );

  const setMockScenario = useCallback((scenario: 'fault' | 'healthy' | 'hot') => {
    clientRef.current?.send({ type: 'set_mock_scenario', scenario });
  }, []);

  return {
    daemonConnected,
    daemonUrl: wsUrlRef.current,
    connection,
    telemetry,
    o2History,
    dtcs,
    freezeFrame,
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
