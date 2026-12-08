/**
 * Connector layer: nodes register their DOM elements; an SVG overlay draws curved edges
 * between them (tree edges left→right, cross edges as brackets on the side).
 */
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';

export type EdgeKind = 'tree' | 'link' | 'branch' | 'conflict';

export interface EdgeSpec {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  tone?: string;
  label?: string;
  /** node ids that make this edge light up on hover */
  touches: string[];
}

export interface Registry {
  ref: (id: string) => (el: HTMLElement | null) => void;
  get: (id: string) => HTMLElement | undefined;
  subscribe: (fn: () => void) => () => void;
}

const RegistryContext = createContext<Registry | null>(null);
export const RegistryProvider = RegistryContext.Provider;

export function useRegistry(): Registry {
  const r = useContext(RegistryContext);
  if (!r) throw new Error('registry missing');
  return r;
}

export function useCreateRegistry(): Registry {
  const els = useRef(new Map<string, HTMLElement>());
  const cbs = useRef(new Map<string, (el: HTMLElement | null) => void>());
  const listeners = useRef(new Set<() => void>());
  const ro = useRef<ResizeObserver | null>(null);
  const notify = useCallback(() => {
    for (const fn of listeners.current) fn();
  }, []);
  if (!ro.current && typeof ResizeObserver !== 'undefined') ro.current = new ResizeObserver(() => notify());
  return useMemo<Registry>(
    () => ({
      ref: (id: string) => {
        let cb = cbs.current.get(id);
        if (!cb) {
          cb = (el: HTMLElement | null) => {
            const prev = els.current.get(id);
            if (prev && prev !== el) ro.current?.unobserve(prev);
            if (el) {
              els.current.set(id, el);
              ro.current?.observe(el);
            } else els.current.delete(id);
          };
          cbs.current.set(id, cb);
        }
        return cb;
      },
      get: (id) => els.current.get(id),
      subscribe: (fn) => {
        listeners.current.add(fn);
        return () => listeners.current.delete(fn);
      },
    }),
    [],
  );
}

interface Box {
  l: number;
  r: number;
  t: number;
  b: number;
  cy: number;
}

interface Drawn {
  id: string;
  d: string;
  cls: string;
  label?: string;
  lx?: number;
  ly?: number;
  hot: boolean;
}

export function ConnectorLayer({ canvasRef, edges, hovered }: { canvasRef: RefObject<HTMLDivElement | null>; edges: EdgeSpec[]; hovered?: string }) {
  const registry = useRegistry();
  const [drawn, setDrawn] = useState<{ paths: Drawn[]; w: number; h: number }>({ paths: [], w: 0, h: 0 });
  const frame = useRef(0);

  const compute = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const cr = canvas.getBoundingClientRect();
    const boxOf = (id: string): Box | undefined => {
      const el = registry.get(id);
      if (!el || !el.isConnected) return undefined;
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) return undefined;
      const t = r.top - cr.top;
      return { l: r.left - cr.left, r: r.right - cr.left, t, b: r.bottom - cr.top, cy: t + Math.min(r.height / 2, 22) };
    };
    const out: Drawn[] = [];
    const sideCount = new Map<string, number>();
    for (const e of edges) {
      const a = boxOf(e.from);
      const b = boxOf(e.to);
      if (!a || !b) continue;
      const hot = !!hovered && e.touches.includes(hovered);
      if (e.kind === 'tree') {
        const x1 = a.r;
        const y1 = a.cy;
        const x2 = b.l;
        const y2 = b.cy;
        const dx = Math.max(24, (x2 - x1) * 0.55);
        out.push({ id: e.id, d: `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`, cls: `edge t-${e.tone ?? 'idle'}`, hot });
        continue;
      }
      // cross edges: brackets. Sessions route on the right, worktrees on the left.
      const right = e.kind !== 'branch';
      const lane = right ? 'R' : 'L';
      const n = sideCount.get(lane) ?? 0;
      sideCount.set(lane, n + 1);
      const off = 34 + (n % 6) * 16;
      let d: string;
      let lx: number;
      if (right) {
        const xa = a.r;
        const xb = b.r;
        const xm = Math.max(xa, xb) + off;
        d = `M${xa},${a.cy} C${xm},${a.cy} ${xm},${b.cy} ${xb},${b.cy}`;
        lx = xm - off * 0.25;
      } else {
        const xa = a.l;
        const xb = b.l;
        const xm = Math.min(xa, xb) - off;
        d = `M${xa},${a.cy} C${xm},${a.cy} ${xm},${b.cy} ${xb},${b.cy}`;
        lx = xm + off * 0.25;
      }
      out.push({ id: e.id, d, cls: `edge ${e.kind}`, label: e.label, lx, ly: (a.cy + b.cy) / 2, hot });
    }
    setDrawn({ paths: out, w: canvas.scrollWidth, h: canvas.scrollHeight });
  }, [canvasRef, edges, hovered, registry]);

  const schedule = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(compute);
  }, [compute]);

  useLayoutEffect(() => {
    compute();
  }, [compute]);

  useLayoutEffect(() => {
    const off = registry.subscribe(schedule);
    window.addEventListener('resize', schedule);
    const ro = new ResizeObserver(schedule);
    if (canvasRef.current) ro.observe(canvasRef.current);
    void document.fonts?.ready.then(schedule);
    return () => {
      off();
      window.removeEventListener('resize', schedule);
      ro.disconnect();
      cancelAnimationFrame(frame.current);
    };
  }, [registry, schedule, canvasRef]);

  return (
    <svg className={`edges${hovered ? ' dim' : ''}`} width={drawn.w} height={drawn.h} aria-hidden>
      {drawn.paths.map((p) => (
        <path key={p.id} d={p.d} className={`${p.cls}${p.hot ? ' hot' : ''}`} />
      ))}
      {drawn.paths
        .filter((p) => p.label)
        .map((p) => (
          <text key={`${p.id}-l`} x={p.lx} y={p.ly} className={`edge-label ${p.cls.replace('edge ', '')}`} textAnchor="middle" dominantBaseline="middle">
            {p.label}
          </text>
        ))}
    </svg>
  );
}
