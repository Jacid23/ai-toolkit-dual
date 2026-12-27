'use client';

// DUAL BUILD: a sample prompt's live ComfyUI preview (latest denoising frame) and step progress,
// as the Sample Queue page and the job's Samples tab show it.
import { useEffect, useRef, useState } from 'react';
import classNames from 'classnames';
import { withReadKey } from '@/utils/readKey';
import { apiClient } from '@/utils/api';

export type LiveProgress = { value: number; max: number };

export const liveFrameUrl = (comfyId: string, version: number) =>
  withReadKey(`/api/sample_queue/live?id=${encodeURIComponent(comfyId)}&v=${version}`);

export function StepBar({ progress, className }: { progress?: LiveProgress; className?: string }) {
  if (!progress?.max) return null;
  const pct = Math.min(100, (progress.value / progress.max) * 100);
  return (
    <div className={classNames('flex items-center gap-2 text-[11px] text-gray-400', className)}>
      <div className="h-1.5 flex-1 overflow-hidden rounded bg-gray-800">
        <div className="h-full bg-blue-500 transition-all duration-300" style={{ width: `${pct}%` }} />
      </div>
      <span className="shrink-0 tabular-nums">
        {progress.value}/{progress.max}
      </span>
    </div>
  );
}

// Keeps showing the last frame while the next one loads, so it doesn't flicker.
export default function LiveSample({
  comfyId,
  version,
  className,
}: {
  comfyId: string;
  version: number;
  className?: string;
}) {
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    if (!version) return;
    const url = liveFrameUrl(comfyId, version);
    const img = new Image();
    let live = true;
    img.onload = () => live && setShown(url);
    img.src = url;
    return () => {
      live = false;
    };
  }, [comfyId, version]);

  if (!shown)
    return (
      <div className={classNames('flex items-center justify-center bg-gray-900 text-[11px] text-gray-600', className)}>
        waiting for preview…
      </div>
    );
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={shown} alt="Live preview" className={classNames('object-contain bg-gray-900', className)} />;
}

type LiveItem = { comfyId: string; step: number; idx: number; progress?: LiveProgress; live?: number };
const MINI_KEY = 'samples.liveMinimized';
const POS_KEY = 'samples.livePos';
type Pos = { x: number; y: number };

// keep the window fully on screen
const clampPos = (p: Pos, el: HTMLElement | null): Pos => {
  const w = el?.offsetWidth ?? 280;
  const h = el?.offsetHeight ?? 60;
  return {
    x: Math.max(0, Math.min(p.x, window.innerWidth - w)),
    y: Math.max(0, Math.min(p.y, window.innerHeight - h)),
  };
};

// The job's Samples tab: a floating window with what ComfyUI is rendering for this job right now
// (trainer sample points and regenerations alike). Hidden when nothing renders; can be minimized,
// and dragged by its title bar anywhere on screen (remembered; double-click the bar to put it back).
export function LiveSamplePanel({ jobId }: { jobId: string }) {
  const [items, setItems] = useState<LiveItem[]>([]);
  const [mini, setMini] = useState(false);
  const [pos, setPos] = useState<Pos | null>(null); // null = bottom right
  const panelRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  useEffect(() => {
    try {
      setMini(localStorage.getItem(MINI_KEY) === '1');
      const p = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) setPos(p);
    } catch {}
  }, []);
  const savePos = (p: Pos | null) => {
    try {
      if (p) localStorage.setItem(POS_KEY, JSON.stringify(p));
      else localStorage.removeItem(POS_KEY);
    } catch {}
  };
  // a smaller window (or the panel growing back from minimized) never leaves it off screen
  useEffect(() => {
    if (!pos) return;
    const fit = () => setPos(p => (p ? clampPos(p, panelRef.current) : p));
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [!!pos, mini]); // eslint-disable-line react-hooks/exhaustive-deps

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    const r = panelRef.current?.getBoundingClientRect();
    if (!r) return;
    drag.current = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    setPos(clampPos({ x: e.clientX - drag.current.dx, y: e.clientY - drag.current.dy }, panelRef.current));
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    e.currentTarget.releasePointerCapture(e.pointerId);
    setPos(p => {
      savePos(p);
      return p;
    });
  };
  const resetPos = () => {
    setPos(null);
    savePos(null);
  };
  const active = items.length > 0;
  useEffect(() => {
    let stop = false;
    const tick = () =>
      apiClient
        .get('/api/sample_queue', { params: { live: 1, jobId } })
        .then(r => !stop && setItems(r.data?.items ?? []))
        .catch(() => {});
    tick();
    const t = setInterval(tick, active ? 500 : 2000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [jobId, active]);

  const toggle = () =>
    setMini(m => {
      try {
        localStorage.setItem(MINI_KEY, m ? '0' : '1');
      } catch {}
      return !m;
    });

  const it = items[0];
  if (!it) return null;
  const label = `${it.step === 0 ? 'Baseline' : `Step ${it.step.toLocaleString()}`} · Prompt ${it.idx + 1}`;
  return (
    <div
      ref={panelRef}
      style={pos ? { left: pos.x, top: pos.y } : undefined}
      className={classNames(
        'fixed z-20 rounded-lg border border-gray-700 bg-gray-950/95 p-2 shadow-xl',
        !pos && 'bottom-5 right-4 md:right-20',
      )}
    >
      <div
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={resetPos}
        title="Drag to move · double-click to put it back"
        className="mb-1.5 flex cursor-move select-none items-center gap-2 text-xs touch-none"
      >
        <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" />
        <span className="text-gray-200">Rendering</span>
        <span className="text-gray-400">{label}</span>
        {items.length > 1 && <span className="text-gray-500">+{items.length - 1}</span>}
        <div className="flex-1" />
        <button
          type="button"
          onClick={toggle}
          className="text-gray-500 hover:text-gray-200"
          title={mini ? 'Show' : 'Minimize'}
        >
          {mini ? '▴' : '▾'}
        </button>
      </div>
      {!mini && <LiveSample comfyId={it.comfyId} version={it.live ?? 0} className="h-64 w-64 rounded" />}
      <StepBar progress={it.progress} className={mini ? 'w-48' : 'mt-1.5'} />
    </div>
  );
}
