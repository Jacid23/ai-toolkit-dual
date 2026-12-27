import { useMemo, useState } from 'react';
import useJobsList from '@/hooks/useJobsList';
import Link from 'next/link';
import UniversalTable, { TableColumn } from '@/components/UniversalTable';
import { GpuInfo } from '@/types';
import JobActionBar from './JobActionBar';
import { Job, Queue } from '@prisma/client';
import useQueueList from '@/hooks/useQueueList';
import classNames from 'classnames';
import { startQueue, stopQueue } from '@/utils/queue';
import { CgSpinner } from 'react-icons/cg';
import useGPUInfo from '@/hooks/useGPUInfo';
import { openConfirm } from '@/components/ConfirmModal';
import { deleteJob, getTotalSteps, getSavePoints, getNextSave, stopJob } from '@/utils/jobs';
import { Tag, Trash2 } from 'lucide-react';
import JobsExplorer, { setJobTags } from '@/components/jobs/JobsExplorer';
import useSettings from '@/hooks/useSettings';
import { datasetHref, datasetRelOfPath } from '@/utils/datasets';
import SamplePreview from '@/components/jobs/SamplePreview';
import SampleImageViewer from '@/components/SampleImageViewer';

interface JobsTableProps {
  autoStartQueue?: boolean;
  onlyActive?: boolean;
  job_type?: string | null;
  // DUAL BUILD: 'queue' = the GPU queues and every unfinished training (Unfinished page),
  // 'trainings' = the completed trainings' explorer (Completed page)
  view?: 'queue' | 'trainings';
}

export default function JobsTable({ onlyActive = false, job_type = null, view = 'queue' }: JobsTableProps) {
  const { jobs, status, refreshJobs } = useJobsList({ onlyActive, reloadInterval: 5000, job_type });
  const { queues, status: queueStatus, refreshQueues } = useQueueList();
  const { gpuList, isGPUInfoLoaded } = useGPUInfo();
  const { settings } = useSettings();
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [deleteProgress, setDeleteProgress] = useState<{ done: number; total: number } | null>(null);
  // DUAL BUILD: the sample image a training row's preview opened (the same preview the explorer has)
  const [viewer, setViewer] = useState<{ path: string; set: string[]; job: Job } | null>(null);

  const refresh = () => {
    refreshJobs();
    refreshQueues();
  };

  const isDeleting = deleteProgress !== null;
  const allSelected = jobs.length > 0 && jobs.every(job => selectedIds.has(job.id));

  const toggleRow = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const toggleAll = () => {
    setSelectedIds(allSelected ? new Set() : new Set(jobs.map(job => job.id)));
  };

  const onMassDelete = () => {
    const jobsToDelete = jobs.filter(job => selectedIds.has(job.id));
    if (jobsToDelete.length === 0) return;
    const runningCount = jobsToDelete.filter(job => job.status === 'running').length;
    let message = `Are you sure you want to delete ${jobsToDelete.length} job${
      jobsToDelete.length === 1 ? '' : 's'
    }? This will also permanently remove them from your disk.`;
    if (runningCount > 0) {
      message += ` WARNING: ${runningCount} of them ${
        runningCount === 1 ? 'is' : 'are'
      } currently running and will be stopped first.`;
    }
    openConfirm({
      title: 'Delete Jobs',
      message: message,
      type: 'warning',
      confirmText: 'Delete',
      onConfirm: async () => {
        setDeleteProgress({ done: 0, total: jobsToDelete.length });
        for (let i = 0; i < jobsToDelete.length; i++) {
          const job = jobsToDelete[i];
          try {
            if (job.status === 'running') {
              try {
                await stopJob(job.id);
              } catch (e) {
                console.error('Error stopping job before deleting:', e);
              }
            }
            await deleteJob(job.id);
            setSelectedIds(prev => {
              const next = new Set(prev);
              next.delete(job.id);
              return next;
            });
          } catch (e) {
            console.error('Error deleting job:', job.name, e);
          }
          setDeleteProgress({ done: i + 1, total: jobsToDelete.length });
          refreshJobs();
        }
        setDeleteProgress(null);
        refresh();
      },
    });
  };

  // DUAL BUILD: tag every selected job at once (the Jobs explorer's tags)
  const bulkTags = (mode: 'add' | 'remove') =>
    openConfirm({
      title: mode === 'add' ? 'Add tags' : 'Remove tags',
      message: `${mode === 'add' ? 'Add to' : 'Remove from'} ${selectedIds.size} job${selectedIds.size === 1 ? '' : 's'}, comma separated.`,
      type: 'info',
      confirmText: mode === 'add' ? 'Add' : 'Remove',
      inputTitle: 'best, lokr test',
      onConfirm: async value => {
        const tags = (value ?? '')
          .split(',')
          .map(t => t.trim())
          .filter(Boolean);
        if (!tags.length) return;
        await setJobTags({ ids: Array.from(selectedIds), [mode]: tags });
        refreshJobs();
      },
    });

  const columns: TableColumn[] = [
    {
      title: (
        <input
          type="checkbox"
          checked={allSelected}
          onChange={toggleAll}
          disabled={isDeleting}
          className="cursor-pointer accent-blue-500"
        />
      ),
      key: 'select',
      className: 'w-8',
      render: row => (
        <input
          type="checkbox"
          checked={selectedIds.has(row.id)}
          onChange={() => toggleRow(row.id)}
          disabled={isDeleting}
          className="cursor-pointer accent-blue-500"
        />
      ),
    },
    {
      title: 'Name',
      key: 'name',
      render: row => {
        let title = row.name;
        let href = `/jobs/${row.id}`;
        // if (row.job_type === 'train') title = `Train: ${title}`;
        if (row.job_type === 'inference') {
          href = `/generate?job=${row.id}`;
          title = (
            <>
              <small className="opacity-50">INFERENCE ENGINE: </small> {row.name}
            </>
          );
        }
        if (row.job_type === 'caption') {
          // the dataset's path under the Datasets folder (datasets nest in group folders)
          const datasetPath = datasetRelOfPath(row.job_ref ?? '', settings.DATASETS_FOLDER);
          href = datasetHref(datasetPath);
          title = (
            <>
              <small className="opacity-50">CAPTION: </small> {datasetPath}
            </>
          );
        }
        return (
          <div className="flex items-center gap-1.5">
            {row.job_type === 'train' && (
              <SamplePreview
                jobId={row.id}
                running={row.status === 'running'}
                onOpenImage={(path, set) => setViewer({ path, set, job: row as Job })}
              />
            )}
            <Link href={href} className="font-medium whitespace-nowrap">
              {['running', 'stopping'].includes(row.status) ? (
                <CgSpinner className="inline animate-spin mr-2 text-blue-400" />
              ) : null}
              {title}
            </Link>
          </div>
        );
      },
    },
    {
      title: 'Steps',
      key: 'steps',
      render: row => {
        const totalSteps = getTotalSteps(row);
        if (!totalSteps) {
          return <></>;
        }

        const savePoints = getSavePoints(row, totalSteps);
        const pct = Math.min(100, (row.step / totalSteps) * 100);
        const nextSave = row.status === 'running' ? getNextSave(row, totalSteps) : null;
        return (
          <div>
            <div className="text-xs text-gray-400">
              {row.step} / {totalSteps}
              {nextSave !== null ? (
                <span className="opacity-60" title={`Next save at step ${nextSave}`}>
                  {' '}
                  · {nextSave - row.step} to next save
                </span>
              ) : (
                savePoints.length > 0 && <span className="opacity-60"> · {savePoints.length} saves</span>
              )}
            </div>
            <div className="relative bg-gray-700 rounded-full h-1.5">
              <div className="bg-blue-500 h-1.5 rounded-full" style={{ width: `${pct}%` }}></div>
              {savePoints.length <= 60 &&
                savePoints.map(sp => {
                  const left = Math.min(100, (sp / totalSteps) * 100);
                  const passed = sp <= row.step;
                  return (
                    <div
                      key={sp}
                      title={`save @ ${sp}`}
                      className={`absolute top-[-1.5px] w-px h-[9px] ${passed ? 'bg-green-400' : 'bg-amber-400/80'}`}
                      style={{ left: `${left}%` }}
                    ></div>
                  );
                })}
            </div>
          </div>
        );
      },
    },
    {
      title: 'GPU',
      key: 'gpu_ids',
    },
    {
      title: 'Status',
      key: 'status',
      render: row => {
        let statusClass = 'text-gray-400';
        if (row.status === 'completed') statusClass = 'text-green-400';
        if (row.status === 'failed') statusClass = 'text-red-400';
        if (row.status === 'running') statusClass = 'text-blue-400';

        return <span className={statusClass}>{row.status}</span>;
      },
    },
    {
      title: 'Info',
      key: 'info',
      className: 'truncate max-w-xs',
    },
    {
      title: 'Actions',
      key: 'actions',
      className: 'text-right',
      render: row => {
        return <JobActionBar job={row} onRefresh={refreshJobs} autoStartQueue={false} />;
      },
    },
  ];

  const jobsDict = useMemo(() => {
    if (!isGPUInfoLoaded) return {};
    if (jobs.length === 0) return {};
    let jd: { [key: string]: { name: string; jobs: Job[] } } = {};
    gpuList.forEach(gpu => {
      jd[`${gpu.index}`] = { name: `${gpu.name}`, jobs: [] };
    });
    jd['Idle'] = { name: 'Idle', jobs: [] };
    jobs.forEach(job => {
      // a split job (gpu_ids "0,1") occupies several cards -> list it under EACH
      // GPU it uses, not just the first, so both cards show it as running.
      const ids = job.gpu_ids?.split(',').map(s => s.trim()) ?? [];
      const keys = gpuList.filter(gpu => ids.includes(gpu.index.toString())).map(gpu => `${gpu.index}`);
      const targetKeys = keys.length > 0 ? keys : ['0'];
      if (['queued', 'running', 'stopping'].includes(job.status)) {
        targetKeys.forEach(key => {
          if (key in jd) jd[key].jobs.push(job);
        });
      } else {
        jd['Idle'].jobs.push(job);
      }
    });
    // sort the queued/running jobs by queue position
    Object.keys(jd).forEach(key => {
      if (key === 'Idle') {
        jd[key].jobs.sort((a, b) => {
          // sort by updated_at, newest first
          return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
        });
      } else {
        jd[key].jobs.sort((a, b) => {
          if (a.queue_position === null) return 1;
          if (b.queue_position === null) return -1;
          return a.queue_position - b.queue_position;
        });
      }
    });
    return jd;
  }, [jobs, queues, isGPUInfoLoaded]);

  let isLoading = status === 'loading' || queueStatus === 'loading' || !isGPUInfoLoaded;

  // if job dict is populated, we are always loaded
  if (Object.keys(jobsDict).length > 0) isLoading = false;

  // DUAL BUILD: the Unfinished page shows the GPU queues, then every training that isn't running or
  // queued and isn't finished (stopped part way, never started, failed), then any non-training idle
  // jobs, scrolling in its own area; the Completed page shows the explorer, which never scrolls the page
  const idle = jobsDict['Idle']?.jobs ?? [];
  const unfinished = idle.filter(j => j.job_type === 'train' && j.status !== 'completed');
  return (
    <div className={onlyActive ? undefined : 'flex flex-col h-full min-h-0'}>
      {(selectedIds.size > 0 || isDeleting) && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 px-4 py-2 bg-gray-800 rounded-lg border border-gray-700 shadow-lg">
          {isDeleting ? (
            <>
              <CgSpinner className="inline animate-spin text-red-400" />
              <span className="text-sm text-gray-300">
                Deleting {deleteProgress.done} / {deleteProgress.total}...
              </span>
            </>
          ) : (
            <>
              <span className="text-sm text-gray-300 flex-1">
                {selectedIds.size} job{selectedIds.size === 1 ? '' : 's'} selected
              </span>
              <button
                onClick={() => setSelectedIds(new Set())}
                className="text-xs text-gray-300 bg-gray-700 hover:bg-gray-600 px-2 py-1 rounded"
              >
                Clear
              </button>
              <button
                onClick={() => bulkTags('add')}
                className="text-xs text-gray-100 bg-gray-700 hover:bg-gray-600 px-2 py-1 rounded flex items-center gap-1"
              >
                <Tag className="w-3.5 h-3.5" />
                Add tag
              </button>
              <button
                onClick={() => bulkTags('remove')}
                className="text-xs text-gray-300 bg-gray-700 hover:bg-gray-600 px-2 py-1 rounded"
              >
                Remove tag
              </button>
              <button
                onClick={onMassDelete}
                className="text-xs text-white bg-red-600 hover:bg-red-700 px-2 py-1 rounded flex items-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Delete Selected
              </button>
            </>
          )}
        </div>
      )}
      {view === 'queue' && (
        <div className={onlyActive ? undefined : 'flex-1 min-h-0 overflow-y-auto'}>
          {Object.keys(jobsDict)
            .sort()
            .filter(key => key !== 'Idle')
            .map(gpuKey => {
              const queue = queues.find(q => `${q.gpu_ids}` === gpuKey) as Queue;
              // a split job runs on a combined queue ("0,1"), not the single-GPU queue,
              // so this card counts as running if ANY running queue includes this GPU.
              const runningQueue = queues.find(q => q.is_running && `${q.gpu_ids}`.split(',').includes(gpuKey)) as
                | Queue
                | undefined;
              const isRunning = Boolean(queue?.is_running || runningQueue);
              const activeQueue = runningQueue ?? queue;
              // START switches on the queue of the next job waiting on this card: a split job waits in
              // the combined queue ("0,1"), which this card's own queue would never start
              const nextQueued = jobsDict[gpuKey].jobs
                .filter(j => j.status === 'queued')
                .sort((x, y) => x.queue_position - y.queue_position)[0];
              const startKey = nextQueued?.gpu_ids ?? gpuKey;
              return (
                <div key={gpuKey} className="mb-6">
                  <div
                    className={classNames(
                      'text-md flex flex-wrap gap-y-1 px-2 sm:px-4 py-1 rounded-t-lg',
                      { 'bg-green-600 dark:bg-green-900': isRunning },
                      { 'bg-red-600 dark:bg-red-900': !isRunning },
                    )}
                  >
                    <div className="flex items-center space-x-2 flex-1 min-w-0 py-2">
                      <h2 className="font-semibold text-white truncate">{jobsDict[gpuKey].name}</h2>
                      <span className="px-2 py-0.5 bg-gray-700 rounded-full text-xs text-gray-300 flex-shrink-0">
                        # {activeQueue?.gpu_ids ?? gpuKey}
                      </span>
                    </div>
                    <div className="text-sm text-gray-300 italic flex items-center flex-shrink-0">
                      {isRunning ? (
                        <>
                          <span className="text-green-100 dark:text-green-400 mr-2">Queue Running</span>
                          <button
                            onClick={async () => {
                              await stopQueue((activeQueue?.gpu_ids ?? gpuKey) as string);
                              refresh();
                            }}
                            className="ml-2 sm:ml-4 text-xs text-white bg-red-600 hover:bg-red-700 px-2 py-1 rounded"
                          >
                            STOP
                          </button>
                        </>
                      ) : (
                        <>
                          <span className="text-red-100 dark:text-red-400 mr-2">Queue Stopped</span>
                          <button
                            onClick={async () => {
                              await startQueue(startKey);
                              refresh();
                            }}
                            className="ml-2 sm:ml-4 text-xs text-white bg-green-600 hover:bg-green-700 px-2 py-1 rounded"
                          >
                            START
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  <UniversalTable
                    columns={columns}
                    rows={jobsDict[gpuKey].jobs}
                    isLoading={isLoading}
                    onRefresh={refresh}
                    theadClassName={
                      isRunning
                        ? 'bg-green-700 dark:bg-green-950 text-white dark:text-gray-400'
                        : 'bg-red-700 dark:bg-red-950 text-white dark:text-gray-400'
                    }
                  />
                </div>
              );
            })}
          {!onlyActive && unfinished.length > 0 && (
            <div className="mb-6">
              <div className="text-md flex px-4 py-1 rounded-t-lg bg-slate-700">
                <div className="flex items-center space-x-2 flex-1 py-2">
                  <h2 className="font-semibold text-gray-100">Not finished</h2>
                  <span className="px-2 py-0.5 bg-gray-800 rounded-full text-xs text-gray-300">
                    {unfinished.length}
                  </span>
                </div>
              </div>
              <UniversalTable columns={columns} rows={unfinished} isLoading={isLoading} onRefresh={refresh} />
            </div>
          )}
          {!onlyActive &&
            Object.keys(jobsDict).includes('Idle') &&
            jobsDict['Idle'].jobs.some(j => j.job_type !== 'train') && (
              <div className="mb-6 opacity-50">
                <div className="text-md flex px-4 py-1 rounded-t-lg bg-slate-600">
                  <div className="flex items-center space-x-2 flex-1 py-2">
                    <h2 className="font-semibold text-gray-100">Other idle jobs</h2>
                  </div>
                </div>
                <UniversalTable
                  columns={columns}
                  rows={jobsDict['Idle'].jobs.filter(j => j.job_type !== 'train')}
                  isLoading={isLoading}
                  onRefresh={refresh}
                />
              </div>
            )}
        </div>
      )}
      {/* DUAL BUILD: completed trainings live in the explorer (group tree, search, sortable columns) */}
      {view === 'trainings' && !onlyActive && Object.keys(jobsDict).includes('Idle') && (
        <div className="flex-1 min-h-0 pb-2">
          <JobsExplorer
            jobs={idle.filter(j => j.job_type === 'train' && j.status === 'completed')}
            selectedIds={selectedIds}
            toggleRow={toggleRow}
            setSelectedIds={setSelectedIds}
            disabled={isDeleting}
            onRefresh={refresh}
          />
        </div>
      )}
      {viewer && (
        <SampleImageViewer
          imgPath={viewer.path}
          numSamples={viewer.set.length}
          sampleImages={viewer.set}
          sampleConfig={sampleConfigOf(viewer.job)}
          onChange={p => setViewer(v => (p && v ? { ...v, path: p } : null))}
          jobId={viewer.job.id}
        />
      )}
    </div>
  );
}

const sampleConfigOf = (job: Job): any => {
  try {
    return JSON.parse(job.job_config)?.config?.process?.[0]?.sample ?? null;
  } catch {
    return null;
  }
};
