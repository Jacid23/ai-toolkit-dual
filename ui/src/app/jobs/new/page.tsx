'use client';

import { useEffect, useRef, useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { defaultJobConfig, defaultDatasetConfig, migrateJobConfig, withAllDualSettings } from './jobConfig';
import { jobTypeOptions } from './options';
import { GroupedSelectOption, JobConfig } from '@/types';
import { objectCopy } from '@/utils/basic';
import { useNestedState, setNestedValue } from '@/utils/hooks';
import { SelectInput } from '@/components/formInputs';
import useSettings from '@/hooks/useSettings';
import useGPUInfo from '@/hooks/useGPUInfo';
import useDatasetList from '@/hooks/useDatasetList';
import useJobDraft from '@/hooks/useJobDraft';
import YAML from 'yaml';
import path from 'path';
import { TopBar, MainContent } from '@/components/layout';
import { Button } from '@headlessui/react';
import { FaChevronLeft } from 'react-icons/fa';
import SimpleJob from './SimpleJob';
import AdvancedConfigEditor from '@/components/AdvancedConfigEditor';
import ErrorBoundary from '@/components/ErrorBoundary';
import { apiClient } from '@/utils/api';
import { gpuSelectOptions, isSplitSelection } from '@/utils/dualGpu';
import { useModelArchs } from '@/extensions/modelArchs';
import {
  useJobDefaults,
  applyJobDefault,
  blankPerJobFields,
  extractJobDefault,
  oemJobForArch,
  SavedJobDefault,
} from '@/utils/jobDefaults';

const isDev = process.env.NODE_ENV === 'development';

export default function TrainingForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const runId = searchParams.get('id');
  const cloneId = searchParams.get('cloneId');
  const [gpuIDs, setGpuIDs] = useState<string | null>(null);
  const { settings, isSettingsLoaded } = useSettings();
  const { gpuList, isGPUInfoLoaded } = useGPUInfo();
  const { datasets, status: datasetFetchStatus } = useDatasetList();
  // DUAL BUILD: datasets nest in group folders: the picker groups them under their folder
  const [datasetOptions, setDatasetOptions] = useState<GroupedSelectOption[]>([]);
  const [showAdvancedView, setShowAdvancedView] = useState(false);

  const [jobConfig, setJobConfig] = useNestedState<JobConfig>(objectCopy(migrateJobConfig(defaultJobConfig)));
  const [status, setStatus] = useState<'idle' | 'saving' | 'success' | 'error'>('idle');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { archs: modelArchs, isLoaded: isModelArchsLoaded } = useModelArchs();
  const jobDefaults = useJobDefaults();
  const openDefaultsApplied = useRef(false);
  const [defaultsStatus, setDefaultsStatus] = useState<string | null>(null);
  const [jobLoaded, setJobLoaded] = useState(false); // the edited / cloned job has been fetched

  // unsaved changes are kept as a draft in this browser, offered back on return
  const draft = useJobDraft({
    key: runId ? `edit:${runId}` : cloneId ? `clone:${cloneId}` : 'new',
    ready:
      isSettingsLoaded &&
      isGPUInfoLoaded &&
      isModelArchsLoaded &&
      jobDefaults.isLoaded &&
      (datasetFetchStatus === 'success' || datasetFetchStatus === 'error') &&
      (runId || cloneId ? jobLoaded : openDefaultsApplied.current),
    config: jobConfig,
    gpuIDs,
  });
  const restoreDraft = () => {
    const d = draft.restore();
    if (!d) return;
    setJobConfig(d.config);
    setGpuIDs(d.gpuIDs);
  };

  const flashDefaultsStatus = (msg: string) => {
    setDefaultsStatus(msg);
    setTimeout(() => setDefaultsStatus(null), 2000);
  };

  // keep the GPU picker and the split flag in step with a saved default
  const applySavedGpu = (saved: SavedJobDefault | undefined) => {
    const valid = gpuSelectOptions(gpuList).map(o => o.value);
    if (saved?.gpu_ids && valid.includes(saved.gpu_ids)) {
      setGpuIDs(saved.gpu_ids);
      setJobConfig(isSplitSelection(saved.gpu_ids), 'config.process[0].model.multi_gpu_split');
    } else {
      setJobConfig(isSplitSelection(gpuIDs), 'config.process[0].model.multi_gpu_split');
    }
  };

  // after the model arch changes, layer that model's saved default on top
  const handleArchChanged = (arch: string) => {
    const saved = jobDefaults.defaults[arch];
    if (!saved) return;
    setJobConfig((prev: JobConfig) => applyJobDefault(prev, saved));
    applySavedGpu(saved);
  };

  const handleSaveModelDefault = async () => {
    const arch = jobConfig.config.process[0].model.arch;
    try {
      await jobDefaults.save(arch, extractJobDefault(jobConfig, gpuIDs));
      flashDefaultsStatus('Saved as default');
    } catch (error) {
      console.error('Error saving model default:', error);
      alert('Failed to save model default.');
    }
  };

  const handleResetModelDefault = async () => {
    const arch = jobConfig.config.process[0].model.arch;
    if (!confirm('Reset this model to its original (OEM) defaults and delete your saved default for it?')) return;
    try {
      await jobDefaults.remove(arch);
      setJobConfig((prev: JobConfig) => oemJobForArch(modelArchs, prev, arch));
      setJobConfig(isSplitSelection(gpuIDs), 'config.process[0].model.multi_gpu_split');
      flashDefaultsStatus('Reset to OEM default');
    } catch (error) {
      console.error('Error resetting model default:', error);
      alert('Failed to reset model default.');
    }
  };

  // new job: open on the default model (Settings) with its saved default applied
  useEffect(() => {
    if (runId || cloneId || openDefaultsApplied.current) return;
    if (!isSettingsLoaded || !isModelArchsLoaded || !jobDefaults.isLoaded || !isGPUInfoLoaded) return;
    openDefaultsApplied.current = true;
    const defaultArch = settings.DEFAULT_MODEL_ARCH;
    const arch =
      defaultArch && modelArchs.some(a => a.name === defaultArch)
        ? defaultArch
        : jobConfig.config.process[0].model.arch;
    const saved = jobDefaults.defaults[arch];
    setJobConfig((prev: JobConfig) => {
      let next = arch !== prev.config.process[0].model.arch ? oemJobForArch(modelArchs, prev, arch) : prev;
      if (saved) next = applyJobDefault(next, saved);
      return blankPerJobFields(next);
    });
    applySavedGpu(saved);
  }, [runId, cloneId, isSettingsLoaded, isModelArchsLoaded, jobDefaults.isLoaded, isGPUInfoLoaded]);

  const handleImportConfig = () => {
    fileInputRef.current?.click();
  };

  const handleFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      try {
        const text = reader.result as string;
        let parsed: any;
        if (file.name.endsWith('.json') || file.name.endsWith('.jsonc')) {
          parsed = JSON.parse(text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, ''));
        } else {
          parsed = YAML.parse(text);
        }

        // Set required fields (same pattern as AdvancedJob.handleChange)
        try {
          parsed.config.process[0].sqlite_db_path = './aitk_db.db';
          parsed.config.process[0].training_folder = settings.TRAINING_FOLDER;
          parsed.config.process[0].device = 'cuda';
          parsed.config.process[0].performance_log_every = 10;
        } catch (err) {
          console.warn('Could not set required fields on imported config:', err);
        }

        migrateJobConfig(parsed);
        setJobConfig(parsed);
      } catch (err) {
        console.error('Failed to parse config file:', err);
        alert('Failed to parse config file. Please check the file format.');
      }
    };
    reader.readAsText(file);

    // Reset so the same file can be re-imported
    e.target.value = '';
  };

  useEffect(() => {
    if (!isSettingsLoaded) return;
    if (datasetFetchStatus !== 'success') return;

    // one group per folder ('' = straight in the Datasets folder); an option shows the dataset's own
    // name, or its whole path when two groups hold a dataset of the same name
    const base = (rel: string) => rel.split('/').pop() || rel;
    const counts = new Map<string, number>();
    datasets.forEach(rel => counts.set(base(rel), (counts.get(base(rel)) ?? 0) + 1));
    const groups = new Map<string, { value: string; label: string }[]>();
    for (const rel of datasets) {
      const folder = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
      if (!groups.has(folder)) groups.set(folder, []);
      groups.get(folder)!.push({
        value: path.join(settings.DATASETS_FOLDER, ...rel.split('/')),
        label: (counts.get(base(rel)) ?? 0) > 1 ? rel : base(rel),
      });
    }
    const datasetOptions: GroupedSelectOption[] = Array.from(groups.entries())
      .sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b, undefined, { numeric: true })))
      .map(([folder, options]) => ({ label: folder ? folder.split('/').join(' › ') : 'Datasets folder', options }));
    setDatasetOptions(datasetOptions);

    if (datasets.length > 0) {
      const defaultDatasetPath = defaultDatasetConfig.folder_path;
      // Use functional updater so we check the *current* state, not a stale closure
      setJobConfig((prev: JobConfig) => {
        let updated = prev;
        for (let i = 0; i < prev.config.process[0].datasets.length; i++) {
          // new jobs start with no dataset picked
          if (prev.config.process[0].datasets[i].folder_path === defaultDatasetPath) {
            updated = setNestedValue(updated, '', `config.process[0].datasets[${i}].folder_path`);
          }
        }
        return updated;
      });
    }
  }, [datasets, settings, isSettingsLoaded, datasetFetchStatus]);

  // clone existing job
  useEffect(() => {
    if (cloneId) {
      apiClient
        .get(`/api/jobs?id=${cloneId}`)
        .then(res => res.data)
        .then(data => {
          console.log('Clone Training:', data);
          setGpuIDs(data.gpu_ids);
          const newJobConfig = migrateJobConfig(JSON.parse(data.job_config));
          newJobConfig.config.name = `${newJobConfig.config.name}_copy`;
          setJobConfig(newJobConfig);
          setJobLoaded(true);
        })
        .catch(error => console.error('Error fetching training:', error));
    }
  }, [cloneId]);

  useEffect(() => {
    if (runId) {
      apiClient
        .get(`/api/jobs?id=${runId}`)
        .then(res => res.data)
        .then(data => {
          console.log('Training:', data);
          setGpuIDs(data.gpu_ids);
          setJobConfig(migrateJobConfig(JSON.parse(data.job_config)));
          setJobLoaded(true);
        })
        .catch(error => console.error('Error fetching training:', error));
    }
  }, [runId]);

  useEffect(() => {
    if (isGPUInfoLoaded) {
      if (gpuList.length > 0) {
        // functional: a saved model default may have set the GPU this same render
        setGpuIDs(prev => prev ?? `${gpuList[0].index}`);
      }
    }
  }, [gpuList, isGPUInfoLoaded]);

  useEffect(() => {
    if (isSettingsLoaded) {
      setJobConfig(settings.TRAINING_FOLDER, 'config.process[0].training_folder');
    }
  }, [settings, isSettingsLoaded]);

  const saveJob = async () => {
    if (status === 'saving') return;
    setStatus('saving');

    apiClient
      .post('/api/jobs', {
        id: runId,
        name: jobConfig.config.name,
        gpu_ids: gpuIDs,
        job_config: withAllDualSettings(jobConfig),
      })
      .then(res => {
        setStatus('success');
        draft.clear();
        if (runId) {
          router.push(`/jobs/${runId}`);
        } else {
          router.push(`/jobs/${res.data.id}`);
        }
      })
      .catch(error => {
        // DUAL BUILD: say why (a taken name, a folder that couldn't be moved, a running job)
        if (error.response?.data?.error) {
          alert(error.response.data.error);
        } else if (error.response?.status === 409) {
          alert('Training name already exists. Please choose a different name.');
        } else {
          alert('Failed to save job. Please try again.');
        }
        console.log('Error saving training:', error);
      })
      .finally(() =>
        setTimeout(() => {
          setStatus('idle');
        }, 2000),
      );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    saveJob();
  };

  return (
    <>
      <TopBar>
        <div className="flex-shrink-0">
          <Button className="text-gray-500 dark:text-gray-300 px-2 sm:px-3 mt-1" onClick={() => history.back()}>
            <FaChevronLeft />
          </Button>
        </div>
        <div className="flex-shrink-0">
          <h1 className="text-base sm:text-lg truncate max-w-[120px] sm:max-w-none">
            {runId ? 'Edit Training Job' : 'New Training Job'}
          </h1>
        </div>
        <div className="flex-1"></div>
        {showAdvancedView && (
          <>
            <div className="hidden sm:block">
              <SelectInput
                value={`${gpuIDs}`}
                onChange={value => {
                  setGpuIDs(value);
                  setJobConfig(isSplitSelection(value), 'config.process[0].model.multi_gpu_split');
                }}
                options={gpuSelectOptions(gpuList)}
              />
            </div>
            <div className="hidden sm:block mx-4 bg-gray-200 dark:bg-gray-800 w-1 h-6"></div>
            <div className="hidden md:block">
              <Button className="text-gray-200 bg-gray-800 px-3 py-1 rounded-md" onClick={handleImportConfig}>
                Import Config
              </Button>
            </div>
            <div className="hidden md:block mx-4 bg-gray-200 dark:bg-gray-800 w-1 h-6"></div>
          </>
        )}
        {!showAdvancedView && (
          <>
            {defaultsStatus && <div className="hidden md:block text-sm text-green-500 mr-3">{defaultsStatus}</div>}
            <div className="hidden md:block mr-2">
              <Button
                className="text-gray-200 bg-gray-800 px-3 py-1 rounded-md"
                onClick={handleSaveModelDefault}
                title="Save these settings as the default for this model (name, trigger word and datasets are not saved)"
              >
                Save as Model Default
              </Button>
            </div>
            <div className="hidden md:block">
              <Button
                className="text-gray-200 bg-gray-800 px-3 py-1 rounded-md"
                onClick={handleResetModelDefault}
                title="Delete the saved default for this model and go back to its original settings"
              >
                Reset to OEM Default
              </Button>
            </div>
            <div className="hidden md:block mx-4 bg-gray-200 dark:bg-gray-800 w-1 h-6"></div>
            <div className="hidden sm:block">
              <SelectInput
                value={`${jobConfig?.config.process[0].type}`}
                onChange={value => {
                  // undo current job type changes
                  const currentOption = jobTypeOptions.find(
                    option => option.value === jobConfig?.config.process[0].type,
                  );
                  if (currentOption && currentOption.onDeactivate) {
                    setJobConfig(currentOption.onDeactivate(objectCopy(jobConfig)));
                  }
                  const option = jobTypeOptions.find(option => option.value === value);
                  if (option) {
                    if (option.onActivate) {
                      setJobConfig(option.onActivate(objectCopy(jobConfig)));
                    }
                    jobTypeOptions.forEach(opt => {
                      if (opt.value !== option.value && opt.onDeactivate) {
                        setJobConfig(opt.onDeactivate(objectCopy(jobConfig)));
                      }
                    });
                  }
                  setJobConfig(value, 'config.process[0].type');
                }}
                options={jobTypeOptions}
              />
            </div>
            <div className="hidden sm:block mx-4 bg-gray-200 dark:bg-gray-800 w-1 h-6"></div>
          </>
        )}

        <div className="pr-1 sm:pr-2 flex-shrink-0">
          <Button
            className="text-gray-200 bg-gray-800 px-2 sm:px-3 py-1 rounded-md text-xs sm:text-base"
            onClick={() => {
              // list every dual-build setting in the YAML, not just the ones touched in the form
              if (!showAdvancedView) setJobConfig((prev: JobConfig) => withAllDualSettings(prev));
              setShowAdvancedView(!showAdvancedView);
            }}
          >
            <span className="sm:hidden">{showAdvancedView ? 'Simple' : 'Advanced'}</span>
            <span className="hidden sm:inline">{showAdvancedView ? 'Show Simple' : 'Show Advanced'}</span>
          </Button>
        </div>
        <div className="flex-shrink-0">
          <Button
            className="text-white bg-green-600 hover:bg-green-700 px-2 sm:px-3 py-1 rounded-md text-xs sm:text-base"
            onClick={() => saveJob()}
            disabled={status === 'saving'}
          >
            {status === 'saving' ? (
              'Saving...'
            ) : (
              <>
                <span className="sm:hidden">{runId ? 'Update' : 'Create'}</span>
                <span className="hidden sm:inline">{runId ? 'Update Job' : 'Create Job'}</span>
              </>
            )}
          </Button>
        </div>
      </TopBar>

      <input
        ref={fileInputRef}
        type="file"
        accept=".yaml,.yml,.json,.jsonc"
        style={{ display: 'none' }}
        onChange={handleFileSelected}
      />

      {showAdvancedView ? (
        <div className="pt-[48px] absolute top-0 left-0 w-full h-full overflow-auto">
          <AdvancedConfigEditor
            config={jobConfig}
            setConfig={setJobConfig}
            transformOnParse={(parsed: any) => {
              try {
                parsed.config.process[0].sqlite_db_path = './aitk_db.db';
                parsed.config.process[0].training_folder = settings.TRAINING_FOLDER;
                parsed.config.process[0].device = 'cuda';
                parsed.config.process[0].performance_log_every = 10;
              } catch (e) {
                console.warn(e);
              }
              return migrateJobConfig(parsed);
            }}
          />
        </div>
      ) : (
        <MainContent>
          {draft.offer && (
            <div className="mb-4 flex flex-wrap items-center gap-3 rounded-md border border-amber-800 bg-amber-950/50 px-4 py-2.5 text-sm text-amber-200">
              <span className="flex-1 min-w-0">
                Unsaved changes on this form from{' '}
                {new Date(draft.offer.savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                {draft.offer.config?.config?.name ? ` (${draft.offer.config.config.name})` : ''}. Editing starts fresh.
              </span>
              <button
                type="button"
                onClick={restoreDraft}
                className="rounded-md bg-amber-700 hover:bg-amber-600 text-white px-3 py-1 text-sm font-medium"
              >
                Restore
              </button>
              <button
                type="button"
                onClick={draft.discard}
                className="rounded-md bg-gray-800 hover:bg-gray-700 text-gray-200 px-3 py-1 text-sm"
              >
                Discard
              </button>
            </div>
          )}
          <ErrorBoundary
            fallback={
              <div className="flex items-center justify-center h-64 text-lg text-red-600 font-medium bg-red-100 dark:bg-red-900/20 dark:text-red-400 border border-red-300 dark:border-red-700 rounded-lg">
                Advanced job detected. Please switch to advanced view to continue.
              </div>
            }
          >
            <SimpleJob
              jobConfig={jobConfig}
              setJobConfig={setJobConfig}
              status={status}
              handleSubmit={handleSubmit}
              runId={runId}
              newJob={!runId && !cloneId}
              gpuIDs={gpuIDs}
              setGpuIDs={setGpuIDs}
              gpuList={gpuList}
              datasetOptions={datasetOptions}
              onArchChanged={handleArchChanged}
              isLoading={!isSettingsLoaded || !isGPUInfoLoaded || datasetFetchStatus !== 'success'}
            />
          </ErrorBoundary>

          <div className="pt-20"></div>
        </MainContent>
      )}
    </>
  );
}
