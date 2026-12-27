'use client';

// DUAL BUILD: every training sample still to come, across all jobs: the trainer's sample points
// and the regen queues (Regenerate, Whole step, Fill missing), with where each one is. Cancel one
// prompt, a job's, or all. Refreshes every 2 s; the one rendering shows ComfyUI's live preview
// and its sampler steps (polled faster while something renders).
import { Fragment, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import classNames from 'classnames';
import { X } from 'lucide-react';
import { CgSpinner } from 'react-icons/cg';
import { TopBar, MainContent } from '@/components/layout';
import { openConfirm } from '@/components/ConfirmModal';
import { apiClient } from '@/utils/api';
import LiveSample, { LiveProgress, StepBar } from '@/components/jobs/LiveSample';

type Item = {
  key: string;
  step: number;
  idx: number;
  state: 'waiting' | 'sending' | 'queued' | 'rendering' | 'finishing';
  position?: number;
  comfyId?: string;
  server: string;
  source: 'trainer' | 'regen';
  prompt?: string;
  progress?: LiveProgress;
  live?: number;
};
type Live = { comfyId: string; progress?: LiveProgress; live?: number };
type Group = { jobId: string; jobName: string; items: Item[]; errors: string[] };
type Server = { url: string; label: string; reachable: boolean; others: number; main: boolean };
type Status = { jobs: Group[]; servers: Server[]; count: number };

const STATE: Record<Item['state'], { label: (i: Item) => string; className: string; title: string }> = {
  rendering: { label: () => 'Rendering', className: 'text-blue-300', title: 'ComfyUI is rendering it now' },
  finishing: { label: () => 'Saving', className: 'text-blue-300', title: 'Rendered; the image is being saved' },
  queued: {
    label: i => (i.position ? `#${i.position} in ComfyUI` : 'In ComfyUI'),
    className: 'text-gray-200',
    title: "Waiting in ComfyUI's queue (#1 renders next)",
  },
  sending: { label: () => 'Sending', className: 'text-gray-400', title: 'Being sent to ComfyUI' },
  waiting: {
    label: () => 'Waiting',
    className: 'text-gray-400',
    title: "In this job's regen queue; sent to ComfyUI when its step's turn comes",
  },
};

export default function SampleQueuePage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [live, setLive] = useState<Record<string, Live>>({});

  const load = useCallback(
    () =>
      apiClient
        .get('/api/sample_queue')
        .then(r => {
          setStatus(r.data);
          setError(null);
        })
        .catch(e => setError(e?.response?.data?.error || 'Could not load the sample queue')),
    [],
  );
  useEffect(() => {
    load();
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [load]);

  // while ComfyUI renders one of ours: its live frame and steps, a few times a second
  const rendering = (status?.jobs ?? []).some(g => g.items.some(i => i.live !== undefined));
  useEffect(() => {
    if (!rendering) {
      setLive({});
      return;
    }
    let stop = false;
    const tick = () =>
      apiClient
        .get('/api/sample_queue', { params: { live: 1 } })
        .then(r => !stop && setLive(Object.fromEntries((r.data?.items ?? []).map((l: Live) => [l.comfyId, l]))))
        .catch(() => {});
    tick();
    const t = setInterval(tick, 500);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [rendering]);

  const cancel = async (key: string, body: any) => {
    setBusy(b => new Set(b).add(key));
    try {
      await apiClient.post('/api/sample_queue', body);
      await load();
    } catch (e: any) {
      setError(e?.response?.data?.error || 'Cancel failed');
    } finally {
      setBusy(b => {
        const n = new Set(b);
        n.delete(key);
        return n;
      });
    }
  };
  const cancelItem = (g: Group, it: Item) =>
    cancel(
      `${g.jobId}:${it.key}`,
      it.comfyId ? { comfyIds: [it.comfyId] } : { regen: [{ jobId: g.jobId, step: it.step, idx: it.idx }] },
    );

  const servers = status?.servers ?? [];
  const serverLabel = (url: string) => servers.find(s => s.url === url)?.label ?? url;
  const multiServer = new Set((status?.jobs ?? []).flatMap(g => g.items.map(i => i.server))).size > 1;
  const total = status?.count ?? 0;

  return (
    <>
      <TopBar>
        <div>
          <h1 className="text-base sm:text-lg">Sample Queue</h1>
        </div>
        <div className="flex-1"></div>
        <div className="flex items-center gap-3">
          <span className="text-sm text-gray-400">{total ? `${total} to go` : 'Nothing queued'}</span>
          <button
            type="button"
            disabled={!total || busy.has('all')}
            onClick={() =>
              openConfirm({
                title: 'Cancel all samples',
                message:
                  "Cancel every queued sample of every job? The ones waiting are dropped, the ones in ComfyUI are removed from its queue, and the one rendering is stopped. Other prompts in ComfyUI's queue aren't touched.",
                type: 'warning',
                confirmText: 'Cancel all',
                onConfirm: () => cancel('all', { all: true }),
              })
            }
            className="text-white bg-red-800 hover:bg-red-700 px-2 sm:px-3 py-1 rounded-md text-sm disabled:opacity-40"
          >
            Cancel all
          </button>
        </div>
      </TopBar>
      <MainContent>
        {servers.length > 0 && (
          <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500">
            {servers.map(s => (
              <span key={s.url} title={s.url}>
                <span className={s.reachable ? 'text-green-400' : 'text-red-400'}>●</span> {s.label}
                {s.main ? ' (main)' : ''}
                {!s.reachable
                  ? ' · not reachable'
                  : s.others
                    ? ` · ${s.others} other prompt${s.others > 1 ? 's' : ''} in its queue`
                    : ''}
              </span>
            ))}
          </div>
        )}
        {error && <div className="mb-3 text-sm text-red-400">{error}</div>}
        {!status ? (
          <div className="text-sm text-gray-500">Loading…</div>
        ) : status.jobs.length === 0 ? (
          <div className="rounded-lg border border-gray-800 px-4 py-8 text-center text-sm text-gray-500">
            No samples queued. Samples from training checkpoints, Regenerate, Whole step and Fill missing show up here.
          </div>
        ) : (
          <div className="space-y-3">
            {status.jobs.map(g => (
              <div key={g.jobId} className="rounded-lg border border-gray-800 bg-gray-900/40">
                <div className="flex items-center gap-2 border-b border-gray-800 px-3 py-2">
                  <Link href={`/jobs/${g.jobId}`} className="truncate font-medium hover:text-blue-300">
                    {g.jobName}
                  </Link>
                  <span className="text-xs text-gray-500">{g.items.length} to go</span>
                  <div className="flex-1" />
                  {g.items.length > 0 && (
                    <button
                      type="button"
                      disabled={busy.has(`job:${g.jobId}`)}
                      onClick={() =>
                        openConfirm({
                          title: `Cancel ${g.jobName}'s samples`,
                          message: `Cancel all ${g.items.length} queued sample(s) of ${g.jobName}?`,
                          type: 'warning',
                          confirmText: 'Cancel them',
                          onConfirm: () => cancel(`job:${g.jobId}`, { jobId: g.jobId, all: true }),
                        })
                      }
                      className="rounded-md bg-gray-800 px-2 py-0.5 text-xs text-gray-300 hover:bg-red-900 hover:text-white disabled:opacity-40"
                    >
                      Cancel job&apos;s samples
                    </button>
                  )}
                </div>
                {g.errors.length > 0 && (
                  <div className="border-b border-gray-800 px-3 py-2 text-xs text-red-400">
                    <div className="flex items-start gap-2">
                      <div className="flex-1 space-y-0.5">
                        {g.errors.map((e, i) => (
                          <div key={i}>{e}</div>
                        ))}
                      </div>
                      <button
                        type="button"
                        onClick={() => cancel(`err:${g.jobId}`, { clearErrors: g.jobId })}
                        className="text-gray-500 hover:text-gray-200"
                        title="Clear these errors"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                )}
                <table className="w-full table-fixed text-sm">
                  <colgroup>
                    <col style={{ width: 130 }} />
                    <col style={{ width: 170 }} />
                    <col />
                    {multiServer && <col style={{ width: 160 }} />}
                    <col style={{ width: 70 }} />
                    <col style={{ width: 36 }} />
                  </colgroup>
                  <tbody>
                    {g.items.map(it => {
                      const st = STATE[it.state];
                      const key = `${g.jobId}:${it.key}`;
                      const canCancel = it.state !== 'sending' && it.state !== 'finishing';
                      const l = it.comfyId ? live[it.comfyId] : undefined;
                      const version = l?.live ?? it.live;
                      const progress = l?.progress ?? it.progress;
                      return (
                        <Fragment key={it.key}>
                          <tr className="border-t border-gray-800/60 first:border-t-0">
                            <td className={classNames('px-3 py-1.5 whitespace-nowrap', st.className)} title={st.title}>
                              {(it.state === 'rendering' || it.state === 'sending' || it.state === 'finishing') && (
                                <CgSpinner className="mr-1 inline animate-spin" />
                              )}
                              {st.label(it)}
                            </td>
                            <td className="px-3 py-1.5 whitespace-nowrap text-gray-300">
                              {it.step === 0 ? 'Baseline' : `Step ${it.step.toLocaleString()}`} · Prompt {it.idx + 1}
                            </td>
                            <td className="truncate px-3 py-1.5 text-gray-500" title={it.prompt}>
                              {it.prompt ?? ''}
                            </td>
                            {multiServer && (
                              <td className="truncate px-3 py-1.5 text-xs text-gray-500" title={it.server}>
                                {serverLabel(it.server)}
                              </td>
                            )}
                            <td className="px-3 py-1.5 text-xs text-gray-500">
                              {it.source === 'trainer' ? 'training' : 'regen'}
                            </td>
                            <td className="px-2 py-1.5 text-right">
                              {canCancel && (
                                <button
                                  type="button"
                                  disabled={busy.has(key)}
                                  onClick={() => cancelItem(g, it)}
                                  title={it.state === 'rendering' ? 'Stop this render' : 'Cancel this sample'}
                                  className="text-gray-500 hover:text-red-400 disabled:opacity-40"
                                >
                                  <X className="h-4 w-4" />
                                </button>
                              )}
                            </td>
                          </tr>
                          {version !== undefined && it.comfyId && (
                            <tr>
                              <td colSpan={multiServer ? 6 : 5} className="px-3 pb-3">
                                <div className="w-72">
                                  <LiveSample comfyId={it.comfyId} version={version} className="h-72 w-72 rounded" />
                                  <StepBar progress={progress} className="mt-1.5" />
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ))}
          </div>
        )}
      </MainContent>
    </>
  );
}
