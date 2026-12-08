/** Compare dotted version strings ("0.2.0" < "0.10.1"). Missing or odd parts count as 0. */
export function cmpVersion(a: string | undefined, b: string | undefined): number {
  const pa = (a ?? '').split(/[.+-]/);
  const pb = (b ?? '').split(/[.+-]/);
  for (let i = 0; i < 3; i++) {
    const x = Number.parseInt(pa[i] ?? '0', 10) || 0;
    const y = Number.parseInt(pb[i] ?? '0', 10) || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Plugin version of hooks that did not report one (the first release). */
export const FIRST_PLUGIN_VERSION = '0.1.0';
