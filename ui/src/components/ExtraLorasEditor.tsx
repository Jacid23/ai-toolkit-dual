'use client';

import { useId } from 'react';
import classNames from 'classnames';
import { Plus, X } from 'lucide-react';
import type { ExtraLora } from '@/utils/compare';

// DUAL BUILD: more LoRAs (detailers…) sent with the checkpoint on every sample / Compare image. Names
// come from the ComfyUI's LoRA list (type to search it); with ComfyUI offline a name can be typed.
type Props = {
  value: ExtraLora[] | undefined;
  onChange: (value: ExtraLora[]) => void;
  options?: string[]; // ComfyUI's LoRA list
  inputClassName?: string;
  className?: string;
};

const defaultInput =
  'w-full min-w-0 text-sm px-2.5 py-1 bg-gray-950 dark:bg-gray-800 border border-gray-700 rounded-sm text-gray-100 placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-gray-600';

export default function ExtraLorasEditor({ value, onChange, options, inputClassName, className }: Props) {
  const listId = useId();
  const rows = value ?? [];
  const input = inputClassName ?? defaultInput;
  const set = (i: number, patch: Partial<ExtraLora>) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className={className}>
      {options && options.length > 0 && (
        <datalist id={listId}>
          {options.map(o => (
            <option key={o} value={o} />
          ))}
        </datalist>
      )}
      <div className="space-y-1.5">
        {rows.map((r, i) => (
          <div key={i} className="flex items-center gap-1.5">
            <input
              list={options?.length ? listId : undefined}
              value={r.name}
              onChange={e => set(i, { name: e.target.value })}
              placeholder={
                options?.length ? 'Type to search ComfyUI LoRAs' : 'LoRA name, e.g. Detailers/skin.safetensors'
              }
              title={r.name}
              className={classNames(input, 'flex-1')}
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
        <Plus className="w-3.5 h-3.5" /> Add LoRA
      </button>
    </div>
  );
}
