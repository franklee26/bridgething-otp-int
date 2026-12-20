interface BridgeThingTimeInfo {
  wallClockUnixS?: number | null;
  tzIana?: string | null;
  utcOffsetMinutes?: number | null;
  dstOffsetMinutes?: number | null;
}

export interface BridgeThingTimeState {
  /** Offset in ms to add to Date.now() to match daemon wall clock. */
  wallClockDeltaMs: number;
  tzIana: string | null;
  utcOffsetMinutes: number | null;
  dstOffsetMinutes: number | null;
}

export interface BridgeThingHooks {
  onTimeSync?: (timeState: BridgeThingTimeState) => void;
  onAmbientLight?: (ambientLevel: number) => void;
}

const RECONNECT_BACKOFF_MS = [2000, 4000, 8000] as const;

export function isBridgeThingHost(): boolean {
  if (typeof window === 'undefined') return false;
  const { hostname, port, search } = window.location;
  try {
    if (new URLSearchParams(search).get('bridgething') === '1') return true;
  } catch {
    // Ignore malformed query string
  }
  const isDeviceHost =
    hostname === '127.0.0.1' || hostname === 'bridgething.local';
  return isDeviceHost && port === '8891';
}

function buildDaemonWsUrl(): string {
  if (typeof window === 'undefined') return 'ws://127.0.0.1:8891/';
  const { protocol, hostname, port } = window.location;
  const proto = protocol === 'https:' ? 'wss:' : 'ws:';
  if (
    port === '8891' &&
    (hostname === '127.0.0.1' || hostname === 'bridgething.local')
  ) {
    return `${proto}//${hostname}:8891/`;
  }
  return 'ws://127.0.0.1:8891/';
}

function makeUuid(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.getRandomValues === 'function'
  ) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = (Math.random() * 256) | 0;
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function toTimeState(info: BridgeThingTimeInfo): BridgeThingTimeState {
  const wallClockDeltaMs =
    typeof info.wallClockUnixS === 'number' &&
    Number.isFinite(info.wallClockUnixS)
      ? info.wallClockUnixS * 1000 - Date.now()
      : 0;
  return {
    wallClockDeltaMs,
    tzIana: info.tzIana ?? null,
    utcOffsetMinutes: info.utcOffsetMinutes ?? null,
    dstOffsetMinutes: info.dstOffsetMinutes ?? null,
  };
}

export function formatClockFromState(
  nowMs: number,
  timeState: BridgeThingTimeState | null,
): string {
  const adjustedMs = timeState ? nowMs + timeState.wallClockDeltaMs : nowMs;
  const date = new Date(adjustedMs);

  if (timeState?.tzIana) {
    try {
      const formatted = new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone: timeState.tzIana,
      }).format(date);
      if (/^\d{2}:\d{2}$/.test(formatted)) {
        return formatted;
      }
    } catch {
      // Fall through to offset or local Date formatting
    }
  }

  if (
    timeState &&
    typeof timeState.utcOffsetMinutes === 'number' &&
    Number.isFinite(timeState.utcOffsetMinutes)
  ) {
    const totalOffsetMin =
      timeState.utcOffsetMinutes + (timeState.dstOffsetMinutes ?? 0);
    const shifted = new Date(adjustedMs + totalOffsetMin * 60_000);
    const h = String(shifted.getUTCHours()).padStart(2, '0');
    const m = String(shifted.getUTCMinutes()).padStart(2, '0');
    return `${h}:${m}`;
  }

  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

interface WireEnvelope {
  data?: {
    type?: unknown;
    data?: {
      event?: unknown;
      data?: {
        time?: BridgeThingTimeInfo;
        ambientLevel?: unknown;
      };
    };
  };
}

/**
 * Lightweight native JSON WebSocket client for the on-device BridgeThing daemon
 * (ws://127.0.0.1:8891/). Off-device, returns a no-op cleanup silently.
 */
export function attachBridgeThing(hooks: BridgeThingHooks): () => void {
  if (!isBridgeThingHost() || typeof WebSocket === 'undefined') {
    return () => {};
  }

  const url = buildDaemonWsUrl();
  let cancelled = false;
  let socket: WebSocket | null = null;
  let reconnectTimer: number | null = null;
  let attempt = 0;

  const clearTimer = () => {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (cancelled) return;
    clearTimer();
    const delay =
      RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)];
    attempt += 1;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (cancelled) return;
    clearTimer();

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      scheduleReconnect();
      return;
    }

    socket = ws;

    ws.onopen = () => {
      if (cancelled || socket !== ws) {
        try {
          ws.close();
        } catch {
          // Ignore close errors
        }
        return;
      }
      attempt = 0;
      try {
        ws.send(
          JSON.stringify({
            id: makeUuid(),
            meta: { kind: 'request' },
            data: { type: 'time', data: { event: 'get' } },
          }),
        );
      } catch {
        // Ignore transient send errors
      }
    };

    ws.onmessage = (event) => {
      if (cancelled || socket !== ws || typeof event.data !== 'string') return;
      let msg: WireEnvelope;
      try {
        msg = JSON.parse(event.data) as WireEnvelope;
      } catch {
        return;
      }

      const outer = msg?.data;
      if (!outer || typeof outer !== 'object') return;

      if (outer.type === 'time') {
        const inner = outer.data;
        if (
          inner &&
          (inner.event === 'snapshot' || inner.event === 'changed') &&
          inner.data?.time &&
          typeof inner.data.time === 'object'
        ) {
          hooks.onTimeSync?.(toTimeState(inner.data.time));
        }
        return;
      }

      if (outer.type === 'hardware') {
        const inner = outer.data;
        if (
          inner &&
          inner.event === 'ambientLightUpdate' &&
          typeof inner.data?.ambientLevel === 'number' &&
          Number.isFinite(inner.data.ambientLevel)
        ) {
          hooks.onAmbientLight?.(inner.data.ambientLevel);
        }
      }
    };

    ws.onerror = () => {
      // Silent off-device / transient failure; onclose schedules reconnect
    };

    ws.onclose = () => {
      if (socket === ws) {
        socket = null;
      }
      if (!cancelled) {
        scheduleReconnect();
      }
    };
  };

  connect();

  return () => {
    cancelled = true;
    clearTimer();
    const ws = socket;
    socket = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        try {
          ws.close();
        } catch {
          // Ignore close errors during teardown
        }
      }
    }
  };
}
