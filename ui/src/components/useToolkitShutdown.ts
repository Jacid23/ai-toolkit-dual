'use client';

import { useEffect, useState } from 'react';

type ShutdownStatus = {
  phase: 'idle' | 'requested' | 'waiting' | 'stopping' | 'error';
  training?: number;
  other?: number;
  message?: string;
};

const endpoint = '/api/system/shutdown';

function describe(status: ShutdownStatus): string {
  if (status.phase === 'requested') return 'Checking active jobs…';
  if (status.phase === 'stopping') return 'Shutting down AI Toolkit…';
  if (status.phase === 'error') return status.message ?? 'Shutdown could not finish.';
  if (status.phase !== 'waiting') return '';
  const training = status.training ?? 0;
  const other = status.other ?? 0;
  return [
    training ? `Waiting for ${training} training ${training === 1 ? 'job' : 'jobs'} to save a checkpoint and exit.` : '',
    other ? `Waiting for ${other} other ${other === 1 ? 'job' : 'jobs'} to exit.` : '',
  ].filter(Boolean).join(' ');
}

export function useToolkitShutdown() {
  const [status, setStatus] = useState<ShutdownStatus>({ phase: 'idle' });
  const [submitting, setSubmitting] = useState(false);
  const pending = submitting || ['requested', 'waiting', 'stopping'].includes(status.phase);

  useEffect(() => {
    if (submitting) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      try {
        const response = await fetch(endpoint, { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error();
        const next: ShutdownStatus = await response.json();
        if (controller.signal.aborted) return;
        if (next.phase !== 'idle' || pending) setStatus(next);
        if (['requested', 'waiting', 'stopping'].includes(next.phase)) {
          timer = setTimeout(() => void check(), 1000);
        }
      } catch {
        if (!controller.signal.aborted && pending) {
          timer = setTimeout(() => void check(), 1500);
        }
      }
    };
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [pending, submitting]);

  const request = async () => {
    if (pending || !window.confirm(
      'Shut down AI Toolkit? The queue will pause. Active training will save a checkpoint and exit before the server stops.',
    )) return;
    setSubmitting(true);
    setStatus({ phase: 'requested' });
    try {
      const response = await fetch(endpoint, { method: 'POST' });
      const next = await response.json();
      if (!response.ok) throw new Error(next.message ?? 'Could not request shutdown.');
      setStatus(next);
    } catch (error) {
      setStatus({ phase: 'error', message: error instanceof Error ? error.message : 'Could not request shutdown.' });
    } finally {
      setSubmitting(false);
    }
  };
  return { pending, request, message: describe(status), failed: status.phase === 'error' };
}
