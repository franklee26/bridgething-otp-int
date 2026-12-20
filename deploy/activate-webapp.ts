#!/usr/bin/env bun
/**
 * Activates an installed webapp on a connected BridgeThing device over its
 * local client WebSocket (port 8891) using BridgeThing's JSON client envelope.
 *
 * Usage: bun deploy/activate-webapp.ts <host> <manifest-uuid>
 */
import { randomUUID } from 'node:crypto';

const host = process.argv[2] ?? process.env.SUPERBIRD_HOST ?? 'bridgething.local';
const webappId = process.argv[3];

if (!webappId) {
  console.error('Usage: bun deploy/activate-webapp.ts <host> <manifest-uuid>');
  process.exit(1);
}

const url = `ws://${host}:8891/`;
const reqId = randomUUID();

const ws = new WebSocket(url);

const timeout = setTimeout(() => {
  console.error(`Timed out waiting for BridgeThing at ${url}`);
  ws.close();
  process.exit(1);
}, 8000);

ws.addEventListener('open', () => {
  const envelope = {
    id: reqId,
    meta: { kind: 'request' },
    data: {
      type: 'webapp',
      data: {
        event: 'activate',
        data: { id: webappId },
      },
    },
  };
  ws.send(JSON.stringify(envelope));
});

ws.addEventListener('message', event => {
  try {
    const msg = JSON.parse(String(event.data));
    if (msg?.meta?.kind === 'response' && msg?.meta?.data?.requestId === reqId) {
      clearTimeout(timeout);
      if (msg?.data?.type === 'error') {
        console.error('BridgeThing rejected activate:', JSON.stringify(msg.data));
        ws.close();
        process.exit(1);
      }
      console.log(`Activated webapp ${webappId} on ${host}`);
      ws.close();
      process.exit(0);
    }
  } catch {
    // Ignore non-JSON frames
  }
});

ws.addEventListener('close', () => {
  // BridgeThing reloads the kiosk after switching webapps, which can close the socket
  clearTimeout(timeout);
  process.exit(0);
});

ws.addEventListener('error', err => {
  clearTimeout(timeout);
  console.error(`Failed to connect to ${url}:`, err);
  process.exit(1);
});
