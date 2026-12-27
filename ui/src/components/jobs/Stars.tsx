'use client';

// DUAL BUILD: a training's 1–5 star rating (aitk_rating). Click a star to rate, click the
// current rating's star again to clear it. Shows the new value at once, saves in the background.
import { useEffect, useState } from 'react';
import classNames from 'classnames';
import { Star } from 'lucide-react';
import { apiClient } from '@/utils/api';

export const setJobRating = (ids: string[], rating: number) => apiClient.post('/api/jobs/rating', { ids, rating });

export default function Stars({
  jobId,
  value,
  onSaved,
  size = 'w-3.5 h-3.5',
  disabled,
}: {
  jobId: string;
  value: number;
  onSaved?: () => void;
  size?: string;
  disabled?: boolean;
}) {
  const [shown, setShown] = useState(value);
  const [hover, setHover] = useState(0);
  useEffect(() => setShown(value), [value]);

  const rate = async (n: number) => {
    const next = n === shown ? 0 : n;
    const before = shown;
    setShown(next);
    try {
      await setJobRating([jobId], next);
      onSaved?.();
    } catch {
      setShown(before);
    }
  };

  const lit = hover || shown;
  return (
    <span className="inline-flex items-center" onMouseLeave={() => setHover(0)}>
      {[1, 2, 3, 4, 5].map(n => (
        <button
          key={n}
          type="button"
          disabled={disabled}
          onMouseEnter={() => setHover(n)}
          onClick={e => {
            e.preventDefault();
            e.stopPropagation();
            rate(n);
          }}
          title={n === shown ? 'Clear rating' : `${n} star${n > 1 ? 's' : ''}`}
          className="p-px disabled:cursor-default"
        >
          <Star
            className={classNames(
              size,
              n <= lit ? 'fill-amber-400 text-amber-400' : 'text-gray-600',
              hover && n <= hover && 'opacity-80',
            )}
          />
        </button>
      ))}
    </span>
  );
}
