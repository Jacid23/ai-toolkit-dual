'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import { Plus, X } from 'lucide-react';
import type { ExtraLora } from '@/utils/compare';
import { withReadKey } from '@/utils/readKey';

// DUAL BUILD: more LoRAs (detailers…) sent with the checkpoint on every sample / Compare image. Names
// come from the ComfyUI's LoRA list (type to search it, with each LoRA's sidecar preview image);
// with ComfyUI offline a name can be typed.
type Props = {
  value: ExtraLora[] | undefined;
  onChange: (value: ExtraLora[]) => void;
  options?: string[]; // ComfyUI's LoRA list
  server?: string; // the ComfyUI the list came from ('' / 'main' / 'later' / address): its previews
  inputClassName?: string;
  className?: string;
  addLabel?: string;
};

const defaultInput =
  'w-full min-w-0 text-sm px-2.5 py-1 bg-gray-950 dark:bg-gray-800 border border-gray-700 rounded-sm text-gray-100 placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-gray-600';

export const loraPreviewUrl = (name: string, server?: string) =>
  withReadKey(
    `/api/comfy/lora_preview?name=${encodeURIComponent(name)}${server ? `&server=${encodeURIComponent(server)}` : ''}`,
  );

// A LoRA's preview: its sidecar image, else its sidecar video (Civitai .mp4 previews), else an empty
// box. A video shows its first frame, and plays when play is set (the large preview); it only
// loads once it scrolls into view, so a long list doesn't pull every video.
export function LoraThumb({
  name,
  server,
  className,
  play,
}: {
  name: string;
  server?: string;
  className?: string;
  play?: boolean;
}) {
  const [kind, setKind] = useState<'image' | 'video' | 'none'>('image');
  const [seen, setSeen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => setKind('image'), [name, server]);
  useEffect(() => {
    if (kind !== 'video' || seen || !boxRef.current) return;
    const io = new IntersectionObserver(es => es.some(e => e.isIntersecting) && setSeen(true));
    io.observe(boxRef.current);
    return () => io.disconnect();
  }, [kind, seen]);
  const box = classNames('rounded-sm bg-gray-800/60', className);
  if (!name.trim() || kind === 'none') return <div className={box} />;
  if (kind === 'video')
    return seen || play ? (
      <video
        src={`${loraPreviewUrl(name, server)}&video=1${play ? '' : '#t=0.5'}`}
        muted
        loop
        playsInline
        autoPlay={play}
        preload={play ? 'auto' : 'metadata'}
        onError={() => setKind('none')}
        className={classNames(box, 'object-cover')}
      />
    ) : (
      <div ref={boxRef} className={box} />
    );
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={loraPreviewUrl(name, server)}
      alt=""
      loading="lazy"
      onError={() => setKind('video')}
      className={classNames(box, 'object-cover')}
    />
  );
}

const MAX_SHOWN = 150;
const split = (name: string) => {
  const n = name.replace(/\\/g, '/');
  const i = n.lastIndexOf('/');
  return {
    folder: i >= 0 ? n.slice(0, i + 1) : '',
    file: (i >= 0 ? n.slice(i + 1) : n).replace(/\.safetensors$/i, ''),
  };
};

// The name box: type to filter ComfyUI's LoRAs (every word must match), pick with the mouse or
// arrows + Enter; the highlighted LoRA's preview shows large beside the list.
function LoraPicker({
  value,
  onPick,
  options,
  server,
  input,
}: {
  value: string;
  onPick: (name: string) => void;
  options?: string[];
  server?: string;
  input: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const hasList = !!options?.length;

  const matches = useMemo(() => {
    if (!options) return [];
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = words.length ? options.filter(o => words.every(w => o.toLowerCase().includes(w))) : options;
    return hits.slice(0, MAX_SHOWN);
  }, [options, query]);
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const pick = (name: string) => {
    onPick(name);
    setOpen(false);
  };
  const shown = matches[active];

  return (
    <div className="relative flex-1 min-w-0">
      <input
        value={open ? query : value}
        onFocus={() => {
          setQuery(hasList ? '' : value);
          setOpen(true);
        }}
        onBlur={() => {
          setOpen(false);
          // typed without a list (ComfyUI offline): keep what was typed
          if (!hasList && query !== value) onPick(query);
        }}
        onChange={e => {
          setQuery(e.target.value);
          if (!hasList) onPick(e.target.value);
        }}
        onKeyDown={e => {
          if (!hasList) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive(a => Math.min(a + 1, matches.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive(a => Math.max(a - 1, 0));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            if (shown) pick(shown);
          } else if (e.key === 'Escape') {
            setOpen(false);
            (e.target as HTMLInputElement).blur();
          }
        }}
        placeholder={
          hasList
            ? open
              ? 'Type to search ComfyUI LoRAs'
              : 'Pick a LoRA'
            : 'LoRA name, e.g. Detailers/skin.safetensors'
        }
        title={value}
        className={classNames(input, 'w-full')}
      />
      {open && hasList && (
        <div
          className="absolute left-0 top-full z-40 mt-1 flex rounded-md border border-gray-700 bg-gray-900 shadow-2xl"
          onMouseDown={e => e.preventDefault()} // keep focus in the box while clicking the list
        >
          <div ref={listRef} className="max-h-80 w-96 overflow-y-auto py-1">
            {matches.length === 0 && <div className="px-3 py-2 text-xs text-gray-500">No LoRA matches</div>}
            {matches.map((o, i) => {
              const { folder, file } = split(o);
              return (
                <div
                  key={o}
                  data-i={i}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(o)}
                  className={classNames(
                    'flex cursor-pointer items-center gap-2 px-2 py-1',
                    i === active ? 'bg-gray-700/70' : 'hover:bg-gray-800',
                  )}
                  title={o}
                >
                  <LoraThumb name={o} server={server} className="h-10 w-10 shrink-0" />
                  <div className="min-w-0 text-xs leading-tight">
                    <div className="truncate text-gray-100">{file}</div>
                    {folder && <div className="truncate text-gray-500">{folder}</div>}
                  </div>
                </div>
              );
            })}
            {matches.length === MAX_SHOWN && (
              <div className="px-3 py-1.5 text-[11px] text-gray-500">Showing the first {MAX_SHOWN}; type to narrow</div>
            )}
          </div>
          {shown && (
            <div className="w-64 shrink-0 border-l border-gray-800 p-2">
              <LoraThumb key={shown} name={shown} server={server} className="h-60 w-60 !object-contain" play />
              <div className="mt-1.5 break-all text-[11px] text-gray-400">{shown}</div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function ExtraLorasEditor({
  value,
  onChange,
  options,
  server,
  inputClassName,
  className,
  addLabel = 'Add LoRA',
}: Props) {
  const rows = value ?? [];
  const input = inputClassName ?? defaultInput;
  const set = (i: number, patch: Partial<ExtraLora>) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className={className}>
      <div className="space-y-1.5">
        {rows.map((r, i) => (
          <div key={i} className="flex items-center gap-1.5">
            <div className="group relative shrink-0">
              <LoraThumb name={r.name} server={server} className="h-8 w-8" />
              {r.name.trim() && (
                <div className="pointer-events-none absolute bottom-full left-0 z-40 mb-1 hidden rounded-md border border-gray-700 bg-gray-900 p-1.5 shadow-2xl group-hover:block">
                  <LoraThumb name={r.name} server={server} className="h-60 w-60 !object-contain" play />
                </div>
              )}
            </div>
            <LoraPicker
              value={r.name}
              onPick={name => set(i, { name })}
              options={options}
              server={server}
              input={input}
            />
            <input
              type="number"
              step="0.05"
              value={Number.isFinite(r.strength) ? r.strength : ''}
              onChange={e => set(i, { strength: e.target.value === '' ? 1 : Number(e.target.value) })}
              title="Strength"
              className={classNames(input, '!w-20 shrink-0')}
            />
            <button
              type="button"
              onClick={() => onChange(rows.filter((_, j) => j !== i))}
              title="Remove"
              className="p-1 rounded text-gray-500 hover:text-red-400 hover:bg-gray-800"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        ))}
      </div>
      <button
        type="button"
        onClick={() => onChange([...rows, { name: '', strength: 1 }])}
        className={classNames(
          'inline-flex items-center gap-1.5 rounded-md bg-gray-800 hover:bg-gray-700 text-gray-200 px-2.5 py-1 text-xs',
          rows.length ? 'mt-2' : '',
        )}
      >
        <Plus className="w-3.5 h-3.5" /> {addLabel}
      </button>
    </div>
  );
}
