/** Remote access helpers shared by the hub (hub/remote.ts) and the UI. No Node APIs. */

const DEVICE_KEY = /^nodekey:[0-9a-f]{64}$/;

/** A tailcat client public key as `tailcat genkey --client` / `tailcat printpub` print it. */
export function deviceKey(raw: unknown): string | undefined {
  const k = String(raw ?? '').trim().toLowerCase();
  return DEVICE_KEY.test(k) ? k : undefined;
}

/** What to run on the other computer: forwards the tunnel port there and opens the dashboard. */
export function forwardCommand(address: string, port: number): string {
  return `tailcat forward --open-browser ${address} ${port}`;
}

/** The command that makes (once) the other computer's key and prints it. */
export const CLIENT_KEY_COMMAND = 'tailcat genkey --client --key=client-default';

/** nodekey:e84f…135b */
export function shortKey(key: string): string {
  const hex = key.replace(/^nodekey:/, '');
  return `nodekey:${hex.slice(0, 4)}…${hex.slice(-4)}`;
}
