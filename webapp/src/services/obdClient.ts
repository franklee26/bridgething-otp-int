import type { ClientCommand, ServerMessage, ViewId } from '../types/obd';

const DEFAULT_WS_URL = 'ws://127.0.0.1:8895/ws';
const BACKOFF_MS = [1000, 2000, 4000] as const;

export function resolveObdWsUrl(): string {
  if (typeof window !== 'undefined') {
    try {
      const override = new URLSearchParams(window.location.search).get('ws');
      if (override && /^wss?:\/\//i.test(override)) {
        return override;
      }
    } catch {
      // Ignore malformed location search
    }
  }
  const envUrl = import.meta.env.VITE_OBD_WS_URL;
  if (typeof envUrl === 'string' && envUrl.trim().length > 0) {
    return envUrl.trim();
  }
  return DEFAULT_WS_URL;
}

export interface ObdClientCallbacks {
  onSocketState: (connected: boolean) => void;
  onMessage: (msg: ServerMessage) => void;
}

export class ObdClient {
  readonly url: string;
  private readonly callbacks: ObdClientCallbacks;
  private socket: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private attempt = 0;
  private disposed = false;
  private currentView: ViewId = 'cockpit';

  constructor(callbacks: ObdClientCallbacks, url = resolveObdWsUrl()) {
    this.callbacks = callbacks;
    this.url = url;
  }

  connect(): void {
    if (this.disposed) return;
    if (
      this.socket &&
      (this.socket.readyState === WebSocket.OPEN ||
        this.socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.clearReconnectTimer();

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.callbacks.onSocketState(false);
      this.scheduleReconnect();
      return;
    }

    this.socket = ws;

    ws.onopen = () => {
      if (this.disposed || this.socket !== ws) {
        ws.close();
        return;
      }
      this.attempt = 0;
      this.callbacks.onSocketState(true);
      this.send({ type: 'set_view', view: this.currentView });
    };

    ws.onmessage = (event) => {
      if (this.disposed || this.socket !== ws) return;
      if (typeof event.data !== 'string') return;
      try {
        const parsed = JSON.parse(event.data) as ServerMessage;
        if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
          this.callbacks.onMessage(parsed);
        }
      } catch {
        // Ignore malformed server frames
      }
    };

    ws.onerror = () => {
      // onclose always follows and handles reconnection cleanly
    };

    ws.onclose = () => {
      if (this.socket === ws) {
        this.socket = null;
      }
      if (this.disposed) return;
      this.callbacks.onSocketState(false);
      this.scheduleReconnect();
    };
  }

  send(cmd: ClientCommand): boolean {
    if (cmd.type === 'set_view') {
      this.currentView = cmd.view;
    }
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.socket.send(JSON.stringify(cmd));
      return true;
    } catch {
      return false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearReconnectTimer();
    const ws = this.socket;
    this.socket = null;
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
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    this.clearReconnectTimer();
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
