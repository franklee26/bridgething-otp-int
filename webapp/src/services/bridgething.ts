import type {
  AmbientLightUpdate,
  BridgethingClient,
  TimeInfo,
  TimeSnapshot,
} from '@bridgething/client';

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
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = window.location.host || '127.0.0.1:8891';
  return `${proto}//${host}/`;
}

function toTimeState(info: TimeInfo): BridgeThingTimeState {
  const wallClockDeltaMs =
    typeof info.wallClockUnixS === 'number' && Number.isFinite(info.wallClockUnixS)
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

/**
 * Defensively connects to the on-device BridgeThing daemon when hosted on port 8891.
 * Off-device (local dev/preview), this returns a no-op cleanup without loading the
 * daemon transport, opening sockets, or throwing unhandled errors.
 */
export function attachBridgeThing(hooks: BridgeThingHooks): () => void {
  if (!isBridgeThingHost()) {
    return () => {};
  }

  let cancelled = false;
  let client: BridgethingClient | null = null;
  const unsubs: Array<() => void> = [];

  void import('@bridgething/client')
    .then(({ BridgethingClient: ClientCtor, LogVerbosity }) => {
      if (cancelled) return;

      const instance = new ClientCtor({
        url: buildDaemonWsUrl(),
        logLevel: LogVerbosity.Silent,
        autoConnect: true,
        reconnect: true,
      });
      client = instance;

      const handleTime = (snap: TimeSnapshot) => {
        if (snap?.time) {
          hooks.onTimeSync?.(toTimeState(snap.time));
        }
      };

      const handleAmbient = (msg: AmbientLightUpdate) => {
        if (
          typeof msg?.ambientLevel === 'number' &&
          Number.isFinite(msg.ambientLevel)
        ) {
          hooks.onAmbientLight?.(msg.ambientLevel);
        }
      };

      unsubs.push(instance.time.onSnapshot(handleTime));
      unsubs.push(instance.time.onChanged(handleTime));
      unsubs.push(instance.hardware.onAmbientLightUpdate(handleAmbient));

      unsubs.push(
        instance.on((ev) => {
          if (ev.type === 'open' && !cancelled) {
            instance.time
              .get({ timeoutMs: 3000 })
              .then((res) => {
                if (!cancelled && res.ok) handleTime(res.response);
              })
              .catch(() => {
                // Ignore daemon request failures; fall back to local clock
              });
          }
        }),
      );
    })
    .catch(() => {
      // Silently fall back to browser Date clock if BridgeThing SDK fails to load
    });

  return () => {
    cancelled = true;
    for (const unsub of unsubs) {
      try {
        unsub();
      } catch {
        // Ignore listener cleanup errors
      }
    }
    try {
      client?.close();
    } catch {
      // Ignore client close errors
    }
  };
}
