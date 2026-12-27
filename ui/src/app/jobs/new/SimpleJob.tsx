'use client';
import { useEffect, useMemo, useState } from 'react';
import {
  ModelArch,
  quantizationOptions,
  defaultQtype,
  jobTypeOptions,
  SampleTags,
  getPromptBoxFormat,
} from './options';
import { useModelArchs } from '@/extensions/modelArchs';
import { defaultCompileOptions, defaultDatasetConfig } from './jobConfig';
import { GroupedSelectOption, JobConfig, SelectOption } from '@/types';
import { objectCopy, tagsToObj, objToTags } from '@/utils/basic';
import {
  TextInput,
  TextAreaInput,
  SelectInput,
  Checkbox,
  FormGroup,
  NumberInput,
  SliderInput,
  CreatableSelectInput,
} from '@/components/formInputs';
import Card from '@/components/Card';
import { X, Copy, Wand2, SquareDashed, Info } from 'lucide-react';
import { openDoc, docState } from '@/components/DocModal';
import { openQuickSetting } from '@/components/QuickSettingModal';
import { openUpsamplePromptsModal, toAspectRatio } from '@/components/UpsamplePromptsModal';
import { openPromptBoxEditor } from '@/components/PromptBoxEditorModal';
import { openPromptLibrary } from '@/components/PromptLibraryModal';
import AddSingleImageModal, { openAddImageModal } from '@/components/AddSingleImageModal';
import SampleControlImage from '@/components/SampleControlImage';
import { FlipHorizontal2, FlipVertical2 } from 'lucide-react';
import { handleModelArchChange } from './utils';
import { IoFlaskSharp } from 'react-icons/io5';
import { isMac } from '@/helpers/basic';
import { gpuSelectOptions, isSplitSelection } from '@/utils/dualGpu';
import TextEncoderSelect, { supportsTextEncoderSelect } from '@/components/TextEncoderSelect';
import VaeSelect from '@/components/VaeSelect';
import { DatasetPromptAutoLoad, loadDatasetPrompts } from '@/components/DatasetPromptLink';
import ComfySampleToggle from '@/components/ComfySampleSelect';
import ExtraLorasEditor from '@/components/ExtraLorasEditor';
import { ASPECT_RATIOS, AUTO, DEFAULT_SIZE, SIZE_MULTIPLIERS, isRatio, resolveSize } from '@/utils/aspectSize';
import ModelDownloadButton from '@/components/ModelDownloadButton';
import { apiClient } from '@/utils/api';
import { lastVersion, nameBase, settingsCode } from '@/utils/loraName';

type Props = {
  jobConfig: JobConfig;
  setJobConfig: (value: any, key: string) => void;
  status: 'idle' | 'saving' | 'success' | 'error';
  handleSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  runId: string | null;
  gpuIDs: string | null;
  setGpuIDs: (value: string | null) => void;
  gpuList: any;
  datasetOptions: any;
  isLoading?: boolean;
  onArchChanged?: (arch: string) => void;
  // DUAL BUILD: live-edit mode — render the whole form read-only (grayed) for context
  liveEdit?: boolean;
  // a brand-new job (not edit / clone / Live Edit): only then does picking a dataset load its prompt group
  newJob?: boolean;
};

const isDev = process.env.NODE_ENV === 'development';

// DUAL BUILD: a control-dataset picker's options with a blank "none" first; the dataset options may be
// grouped by folder (New Job) or flat (Live Edit), and react-select wants one shape per list
const withNoDataset = (options: any[]): any[] => {
  const none = { value: '', label: ' ' };
  return options.length && 'options' in options[0] ? [{ label: '', options: [none] }, ...options] : [none, ...options];
};

export default function SimpleJob({
  jobConfig,
  setJobConfig,
  handleSubmit,
  status,
  runId,
  gpuIDs,
  setGpuIDs,
  gpuList,
  datasetOptions,
  onArchChanged,
  isLoading,
  liveEdit,
  newJob,
}: Props) {
  const { archs: modelArchs, groupedModelOptions } = useModelArchs();

  // DUAL BUILD: a new job's name is what the user types (character + version, 'Lexi_v03') plus a
  // code of its settings ('_RK8814_A4Sig', utils/loraName.ts), kept in step as settings change.
  // An existing job's name stays as it is.
  const autoName = runId === null && !liveEdit;
  const nameCode = settingsCode(jobConfig.config.process[0]);
  useEffect(() => {
    if (!autoName) return;
    const base = nameBase(jobConfig.config.name);
    const want = base ? `${base}_${nameCode}` : '';
    if (want !== jobConfig.config.name) setJobConfig(want, 'config.name');
  }, [nameCode, autoName]);
  // every name ever used, for the "last: Lexi_v02" hint
  const [knownNames, setKnownNames] = useState<string[]>([]);
  const [comfyLoras, setComfyLoras] = useState<string[] | undefined>(undefined); // for the prompts' own LoRAs
  useEffect(() => {
    if (!autoName) return;
    apiClient
      .get('/api/jobs/names')
      .then(r => setKnownNames(r.data?.names ?? []))
      .catch(() => {});
  }, [autoName]);

  // --- Save/sample schedule + epoch calculator -----------------------------
  // One field drives save_schedule; a sample auto-follows every save (handled in
  // the trainer). The epoch calculator pre-fills meaningful step numbers.
  const initialSchedule: number[] = jobConfig.config.process[0].save.save_schedule || [];
  const [scheduleText, setScheduleText] = useState<string>(initialSchedule.join(', '));
  const [epochInfo, setEpochInfo] = useState<{
    steps_per_epoch: number;
    total_images: number;
    epochs: number[];
    has_reg: boolean;
    unknown_sizes: number;
    approximate: boolean;
  } | null>(null);
  const [epochLoading, setEpochLoading] = useState(false);
  const [epochError, setEpochError] = useState<string | null>(null);

  const parseSteps = (text: string): number[] => {
    const set = new Set<number>();
    for (const tok of text.split(/[\s,]+/)) {
      const n = parseInt(tok, 10);
      if (!isNaN(n) && n > 0) set.add(n);
    }
    return Array.from(set).sort((a, b) => a - b);
  };

  const commitSchedule = (text: string) => {
    setScheduleText(text);
    setJobConfig(parseSteps(text), 'config.process[0].save.save_schedule');
  };

  const addScheduleStep = (step: number) => {
    const next = parseSteps(scheduleText);
    if (!next.includes(step)) next.push(step);
    next.sort((a, b) => a - b);
    commitSchedule(next.join(', '));
  };

  const removeScheduleStep = (step: number) => {
    commitSchedule(
      parseSteps(scheduleText)
        .filter(s => s !== step)
        .join(', '),
    );
  };

  // Re-hydrate the schedule text when the config's save_schedule changes externally
  // (e.g. leaving the screen and coming back, or a draft/job loading in). Typing keeps
  // config and text in sync, so this never clobbers an in-progress edit.
  useEffect(() => {
    const fromCfg = ((jobConfig.config.process[0].save.save_schedule as number[]) || []).join(', ');
    if (parseSteps(scheduleText).join(', ') !== fromCfg) setScheduleText(fromCfg);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(jobConfig.config.process[0].save.save_schedule)]);

  const calcEpochs = async () => {
    setEpochLoading(true);
    setEpochError(null);
    try {
      const p = jobConfig.config.process[0];
      // everything the trainer's epoch length depends on (see /api/datasets/epochs)
      const datasets = (p.datasets || []).map((d: any) => ({
        folder_path: d.folder_path,
        num_repeats: d.num_repeats || 1,
        resolution: d.resolution,
        flip_x: !!d.flip_x,
        flip_y: !!d.flip_y,
        is_reg: !!d.is_reg,
        batch_size: d.batch_size ?? null,
        buckets: d.buckets,
        scale: d.scale,
        square_crop: d.square_crop,
      }));
      const res = await fetch('/api/datasets/epochs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          datasets,
          batch_size: p.train.batch_size,
          gradient_accumulation: p.train.gradient_accumulation,
          total_steps: p.train.steps,
          pool_datasets: !!p.train.pool_datasets,
          is_video: isVideoModel,
          arch: p.model.arch,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to calculate');
      if (!data.total_images) {
        setEpochError('No images found — set your dataset folder first.');
        setEpochInfo(null);
      } else {
        setEpochInfo({
          steps_per_epoch: data.steps_per_epoch,
          total_images: data.total_images,
          epochs: data.epochs || [],
          has_reg: !!data.has_reg,
          unknown_sizes: data.unknown_sizes || 0,
          approximate: !!data.approximate,
        });
      }
    } catch (e: any) {
      setEpochError(e?.message || 'Failed to calculate');
      setEpochInfo(null);
    } finally {
      setEpochLoading(false);
    }
  };
  const modelArch = useMemo(() => {
    return modelArchs.find(a => a.name === jobConfig.config.process[0].model.arch) as ModelArch;
  }, [modelArchs, jobConfig.config.process[0].model.arch]);
  // archs whose prompts carry boxes get the prompt box editor
  const promptBoxFormat = getPromptBoxFormat(modelArch);

  const jobType = useMemo(() => {
    return jobTypeOptions.find(j => j.value === jobConfig.config.process[0].type);
  }, [jobConfig.config.process[0].type]);

  const disableSections = useMemo(() => {
    let sections: string[] = [];
    if (modelArch?.disableSections) {
      sections = sections.concat(modelArch.disableSections);
    }
    if (jobType?.disableSections) {
      sections = sections.concat(jobType.disableSections);
    }
    return sections;
  }, [modelArch, jobType]);

  const isVideoModel = !!(modelArch?.group === 'video');
  const isAudioModel = !!(modelArch?.group === 'audio');
  // text-generating models: samples are media in, text out (no size)
  const isLlmModel = !!(modelArch?.group === 'llm');

  // DUAL BUILD: ComfyUI samples size by aspect ratio + size (or 'auto' = width × height)
  const sampleCfg0 = jobConfig.config.process[0].sample;
  const comfySampling = !!(sampleCfg0.comfy_sample || sampleCfg0.comfy_workflow);
  const jobRatio = isRatio(sampleCfg0.aspect_ratio) ? sampleCfg0.aspect_ratio : AUTO;
  const jobSize = sampleCfg0.size && sampleCfg0.size in SIZE_MULTIPLIERS ? sampleCfg0.size : DEFAULT_SIZE;
  const ratioOptions = [
    { value: AUTO, label: 'Auto (width × height)' },
    ...Object.keys(ASPECT_RATIOS).map(r => ({ value: r, label: r })),
  ];
  const sizeOptions = Object.keys(SIZE_MULTIPLIERS).map(k => ({ value: k, label: k }));
  const pxText = (r: string, z: string) => {
    const px = resolveSize(r, z, sampleCfg0.width, sampleCfg0.height);
    return `${px.width} × ${px.height}`;
  };
  // ratio / size picked on the Sample card: width × height follow, so everything reading them agrees
  const setJobRatioSize = (ratio: string, size: string) => {
    const px = resolveSize(ratio, size, sampleCfg0.width, sampleCfg0.height);
    setJobConfig(
      { ...sampleCfg0, aspect_ratio: ratio, size, width: px.width, height: px.height },
      'config.process[0].sample',
    );
  };
  // a prompt's own ratio / size ('' = the Sample card's)
  const setPromptSize = (i: number, key: 'aspect_ratio' | 'size', value: string) => {
    const samples = objectCopy(sampleCfg0.samples);
    if (!samples[i]) return;
    if (value) samples[i][key] = value;
    else delete samples[i][key];
    setJobConfig(samples, 'config.process[0].sample.samples');
  };
  // a prompt's width / height count when it samples by pixels: internal sampler, or its ratio is Auto
  const promptPixels = (s: { aspect_ratio?: string }) =>
    !comfySampling || (s.aspect_ratio ? s.aspect_ratio === AUTO : jobRatio === AUTO);

  const taggedSampleArr: Record<string, any>[] | null = useMemo(() => {
    if (!modelArch) return null;
    if (!modelArch.sampleTags) return null;
    if (!jobConfig.config.process[0].sample.samples) return null;
    let sampleArr: any[] = [];
    for (let i = 0; i < jobConfig.config.process[0].sample.samples.length; i++) {
      const taggedPrompt = jobConfig.config.process[0].sample.samples[i].prompt;
      const tagsObj = tagsToObj(taggedPrompt);
      sampleArr.push(tagsObj);
    }
    return sampleArr;
  }, [modelArch, jobConfig.config.process[0].sample.samples]);

  const modelArchTagSections: SampleTags[] | null = useMemo(() => {
    if (!modelArch?.sampleTags) return null;
    const maxPerGroup = 5;
    let sections: SampleTags[] = [];
    let subSection: SampleTags = {};
    for (const [tagKey, tag] of Object.entries(modelArch.sampleTags)) {
      if ((tag.full && Object.keys(subSection).length > 0) || Object.keys(subSection).length >= maxPerGroup) {
        // reset the sub section build if the next tag is full or max per group is reached
        sections.push(subSection);
        subSection = {};
      }
      subSection[tagKey] = tag;
      if (tag.full) {
        // if the tag is full, push the section immediately and reset the sub section build
        sections.push(subSection);
        subSection = {};
      }
    }
    if (Object.keys(subSection).length > 0) {
      sections.push(subSection);
    }
    return sections.length > 0 ? sections : null;
  }, [modelArch]);

  const numTopCards = useMemo(() => {
    let count = 4; // job settings, model config, target config, save config
    if (modelArch?.additionalSections?.includes('model.multistage')) {
      count += 1; // add multistage card
    }
    // Text Encoder / VAE card takes the 3rd-block slot (quantize now lives in the
    // Target card), so it — not quantize — is what adds a top card here.
    if (supportsTextEncoderSelect(jobConfig.config.process[0].model.arch)) {
      count += 1; // add text encoder / vae card
    }
    if (!disableSections.includes('slider')) {
      count += 1; // add slider card
    }
    return count;
  }, [modelArch, disableSections, jobConfig.config.process[0].model.arch]);

  let topBarClass = 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 xl:grid-cols-4 gap-6';

  if (numTopCards == 5) {
    topBarClass = 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-6';
  }
  if (numTopCards == 6) {
    topBarClass = 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-3 2xl:grid-cols-6 gap-6';
  }

  const numTrainingCols = useMemo(() => {
    let count = 4;
    if (!disableSections.includes('train.diff_output_preservation')) {
      count += 1;
    }
    return count;
  }, [disableSections]);

  let trainingBarClass = 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6';

  if (numTrainingCols == 5) {
    trainingBarClass = 'grid grid-cols-1 md:grid-cols-3 lg:grid-cols-5 gap-6';
  }

  const transformerQuantizationOptions: GroupedSelectOption[] | SelectOption[] = useMemo(() => {
    const hasARA = modelArch?.accuracyRecoveryAdapters && Object.keys(modelArch.accuracyRecoveryAdapters).length > 0;
    if (!hasARA) {
      return quantizationOptions;
    }
    let newQuantizationOptions = [
      {
        label: 'Standard',
        options: [quantizationOptions[0], quantizationOptions[1]],
      },
    ];

    // add ARAs if they exist for the model
    let ARAs: SelectOption[] = [];
    if (modelArch.accuracyRecoveryAdapters) {
      for (const [label, value] of Object.entries(modelArch.accuracyRecoveryAdapters)) {
        ARAs.push({ value, label });
      }
    }
    if (ARAs.length > 0) {
      newQuantizationOptions.push({
        label: 'Accuracy Recovery Adapters',
        options: ARAs,
      });
    }

    let additionalQuantizationOptions: SelectOption[] = [];
    // add the quantization options if they are not already included
    for (let i = 2; i < quantizationOptions.length; i++) {
      const option = quantizationOptions[i];
      additionalQuantizationOptions.push(option);
    }
    if (additionalQuantizationOptions.length > 0) {
      newQuantizationOptions.push({
        label: 'Additional Quantization Options',
        options: additionalQuantizationOptions,
      });
    }
    return newQuantizationOptions;
  }, [modelArch]);

  const showGPUSelect = !isMac();

  const validationConfig = jobConfig.config.process[0].train.validation_config;

  let numDatasetCols = 4;
  let numSampleTopCols = 4;
  let datasetStyleClass = 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6';
  let sampleTopStyleClass = 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6';
  if (isVideoModel) {
    numSampleTopCols += 1;
  }
  if (isAudioModel) {
    numDatasetCols -= 1;
    numSampleTopCols -= 1;
  }
  if (isLlmModel) {
    numSampleTopCols -= 1;
  }
  if (numDatasetCols == 3) {
    datasetStyleClass = 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6';
  }
  if (numSampleTopCols == 5) {
    sampleTopStyleClass = 'grid grid-cols-1 md:grid-cols-3 lg:grid-cols-5 gap-6';
  }
  if (numSampleTopCols == 3) {
    sampleTopStyleClass = 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6';
  }
  return (
    <>
      <form
        onSubmit={handleSubmit}
        className={`space-y-8 relative ${isLoading ? 'pointer-events-none opacity-50' : ''}`}
      >
        {isLoading && (
          <div className="absolute inset-0 z-50 flex items-center justify-center">
            <div className="flex flex-col items-center gap-3">
              <div className="h-8 w-8 animate-spin rounded-full border-4 border-gray-400 border-t-blue-500" />
              <span className="text-sm text-gray-400">Loading...</span>
            </div>
          </div>
        )}
        <div className={topBarClass}>
          <Card title="Job" locked={liveEdit}>
            <TextInput
              label="Training Name"
              value={autoName ? nameBase(jobConfig.config.name) : jobConfig.config.name}
              docKey="config.name"
              onChange={value => setJobConfig(autoName ? (value ? `${value}_${nameCode}` : '') : value, 'config.name')}
              placeholder={autoName ? 'Character_v01' : 'Enter training name'}
              disabled={runId !== null}
              required
            />
            {autoName &&
              (() => {
                const base = nameBase(jobConfig.config.name);
                const last = lastVersion(base, knownNames);
                return (
                  <p className="text-xs text-gray-500 pb-2 break-all">
                    {base ? (
                      <>
                        Name: <span className="text-gray-300">{jobConfig.config.name}</span>
                      </>
                    ) : (
                      <>
                        Type the character and version; <span className="text-gray-300">_{nameCode}</span> is added from
                        the settings
                      </>
                    )}
                    {last && (
                      <>
                        {' '}
                        · last: <span className="text-gray-300">{last}</span>
                      </>
                    )}
                  </p>
                );
              })()}
            {/* DUAL BUILD: the folder this job's output folder is made in, set like the name before
                the first run (moving it after would leave its files behind) */}
            <TextInput
              label="Save Location"
              value={jobConfig.config.process[0].save_location || ''}
              onChange={value => setJobConfig(value || undefined, 'config.process[0].save_location')}
              placeholder={jobConfig.config.process[0].training_folder || 'Training Folder (Settings)'}
              disabled={runId !== null}
            />
            {(() => {
              const loc = (jobConfig.config.process[0].save_location || '').trim();
              const absolute = /^([a-zA-Z]:[\\/]|[\\/]{2}|\/)/.test(loc);
              if (loc && !absolute)
                return (
                  <p className="text-xs text-red-400 pb-2">Use a full path (e.g. J:\Training\Group), or leave blank.</p>
                );
              const root = (loc || jobConfig.config.process[0].training_folder || '').replace(/[\\/]+$/, '');
              return root && jobConfig.config.name ? (
                <p className="text-xs text-gray-500 pb-2 break-all">
                  Saves to {root}
                  {root.includes('/') && !root.includes('\\') ? '/' : '\\'}
                  {jobConfig.config.name}
                  {loc ? '' : ' (Training Folder)'}
                </p>
              ) : null;
            })()}
            {showGPUSelect && (
              <SelectInput
                label="GPU ID"
                value={`${gpuIDs}`}
                docKey="gpuids"
                onChange={value => {
                  setGpuIDs(value);
                  setJobConfig(isSplitSelection(value), 'config.process[0].model.multi_gpu_split');
                }}
                options={gpuSelectOptions(gpuList)}
              />
            )}
            {disableSections.includes('trigger_word') ? null : (
              <TextInput
                label="Trigger Word"
                value={jobConfig.config.process[0].trigger_word || ''}
                docKey="config.process[0].trigger_word"
                onChange={(value: string | null) => {
                  if (value?.trim() === '') {
                    value = null;
                  }
                  setJobConfig(value, 'config.process[0].trigger_word');
                }}
                placeholder=""
                required
              />
            )}
          </Card>

          {/* Model Configuration Section */}
          <Card title="Model" locked={liveEdit}>
            <SelectInput
              label="Model Architecture"
              value={jobConfig.config.process[0].model.arch}
              onChange={value => {
                handleModelArchChange(
                  modelArchs,
                  jobConfig.config.process[0].model.arch,
                  value,
                  jobConfig,
                  setJobConfig,
                );
                onArchChanged?.(value);
              }}
              options={groupedModelOptions}
            />
            <TextInput
              label="Name or Path"
              value={jobConfig.config.process[0].model.name_or_path}
              docKey="config.process[0].model.name_or_path"
              onChange={(value: string | null) => {
                if (value?.trim() === '') {
                  value = null;
                }
                setJobConfig(value, 'config.process[0].model.name_or_path');
              }}
              placeholder=""
              required
            />
            {!liveEdit && (
              <ModelDownloadButton
                arch={jobConfig.config.process[0].model.arch}
                nameOrPath={jobConfig.config.process[0].model.name_or_path}
              />
            )}
            {modelArch?.additionalSections?.includes('model.model_kwargs.instruction') && (
              <TextAreaInput
                label="LLM Prompt"
                className="pt-2"
                rows={2}
                docKey="model.model_kwargs.instruction"
                value={jobConfig.config.process[0].model.model_kwargs?.instruction ?? ''}
                onChange={value => setJobConfig(value, 'config.process[0].model.model_kwargs.instruction')}
                placeholder="Describe this in detail."
                required
              />
            )}
            {modelArch?.additionalSections?.includes('model.assistant_lora_path') && (
              <TextInput
                label="Training Adapter Path"
                value={jobConfig.config.process[0].model.assistant_lora_path ?? ''}
                docKey="config.process[0].model.assistant_lora_path"
                onChange={(value: string | undefined) => {
                  if (value?.trim() === '') {
                    value = undefined;
                  }
                  setJobConfig(value, 'config.process[0].model.assistant_lora_path');
                }}
                placeholder=""
              />
            )}
            {/* Text Encoder + VAE moved to their own card (block 3) */}
            {modelArch?.additionalSections?.includes('model.unconditional_lora_path') && (
              <TextInput
                label="Unconditional Adapter Path"
                value={jobConfig.config.process[0].model.unconditional_lora_path ?? ''}
                docKey="config.process[0].model.unconditional_lora_path"
                onChange={(value: string | undefined) => {
                  if (value?.trim() === '') {
                    value = undefined;
                  }
                  setJobConfig(value, 'config.process[0].model.unconditional_lora_path');
                }}
                placeholder=""
              />
            )}
            {modelArch?.customModelSelectOptions?.map(customOption =>
              customOption.type === 'checkbox' ? (
                <Checkbox
                  key={customOption.label}
                  label={customOption.label}
                  checked={customOption.getValue(jobConfig)}
                  doc={customOption.doc}
                  onChange={value => customOption.onChange(value, jobConfig, setJobConfig)}
                />
              ) : (
                <SelectInput
                  key={customOption.label}
                  label={customOption.label}
                  value={customOption.getValue(jobConfig) ?? ''}
                  doc={customOption.doc}
                  onChange={value => customOption.onChange(value, jobConfig, setJobConfig)}
                  options={customOption.options}
                />
              ),
            )}
            {modelArch?.modelNotes && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => {
                    const gateUrl = modelArch.gateUrl as string;
                    openDoc({
                      title: `Notes - ${modelArch.label}`,
                      description: <div className="space-y-3">{modelArch.modelNotes}</div>,
                    });
                  }}
                  className="w-full flex items-center gap-2 rounded-md bg-blue-950/60 border border-blue-800 px-3 py-2 text-sm text-blue-200 hover:bg-blue-900/60 text-left"
                >
                  <Info className="w-4 h-4 shrink-0 text-blue-400" />
                  <span>Model notes</span>
                </button>
              </div>
            )}
            {modelArch?.gateUrl && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => {
                    const gateUrl = modelArch.gateUrl as string;
                    openDoc({
                      title: 'Gated Model',
                      description: (
                        <div className="space-y-3">
                          <p>
                            This model is gated on Huggingface. Before you can use it, you will need to accept the model
                            terms on the model page:
                          </p>
                          <p>
                            <a
                              href={gateUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-blue-400 hover:text-blue-300 underline"
                            >
                              {gateUrl}
                            </a>
                          </p>
                          <p>
                            You will also need to create a Huggingface{' '}
                            <a
                              href="https://huggingface.co/settings/tokens"
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-blue-400 hover:text-blue-300 underline"
                            >
                              read token
                            </a>{' '}
                            and{' '}
                            <button
                              type="button"
                              onClick={() => {
                                // a popup, not the settings page: leaving would lose this job form
                                docState.set(null);
                                openQuickSetting({
                                  title: 'Hugging Face token',
                                  settingKey: 'HF_TOKEN',
                                  label: 'Read token',
                                  secret: true,
                                  placeholder: 'hf_…',
                                  help: 'Saved to Settings; used to download gated models.',
                                });
                              }}
                              className="text-blue-400 hover:text-blue-300 underline"
                            >
                              add it here
                            </button>
                            .
                          </p>
                        </div>
                      ),
                    });
                  }}
                  className="w-full flex items-center gap-2 rounded-md bg-yellow-950/60 border border-yellow-800 px-3 py-2 text-sm text-yellow-200 hover:bg-yellow-900/60 text-left"
                >
                  <Info className="w-4 h-4 shrink-0 text-yellow-400" />
                  <span>
                    Gated model. <span className="underline">Learn more.</span>
                  </span>
                </button>
              </div>
            )}
            {modelArch?.additionalSections?.includes('model.low_vram') && (
              <FormGroup label="Options">
                <Checkbox
                  label="Low VRAM"
                  checked={jobConfig.config.process[0].model.low_vram}
                  onChange={value => setJobConfig(value, 'config.process[0].model.low_vram')}
                />
              </FormGroup>
            )}
            {modelArch?.additionalSections?.includes('model.model_kwargs.kv_cache') && (
              <Checkbox
                label="KV Cache"
                docKey="model.model_kwargs.kv_cache"
                checked={jobConfig.config.process[0].model.model_kwargs.kv_cache || false}
                onChange={value => setJobConfig(value, 'config.process[0].model.model_kwargs.kv_cache')}
              />
            )}
            {modelArch?.additionalSections?.includes('model.qie.match_target_res') && (
              <Checkbox
                label="Match Target Res"
                docKey="model.qie.match_target_res"
                checked={jobConfig.config.process[0].model.model_kwargs.match_target_res}
                onChange={value => setJobConfig(value, 'config.process[0].model.model_kwargs.match_target_res')}
              />
            )}
            {modelArch?.additionalSections?.includes('model.layer_offloading') && !isMac() && (
              <>
                <Checkbox
                  label={
                    <>
                      Layer Offloading <IoFlaskSharp className="inline text-yellow-500" name="Experimental" />{' '}
                    </>
                  }
                  checked={jobConfig.config.process[0].model.layer_offloading || false}
                  onChange={value => setJobConfig(value, 'config.process[0].model.layer_offloading')}
                  docKey="model.layer_offloading"
                />
                {jobConfig.config.process[0].model.layer_offloading && (
                  <div className="pt-2">
                    <SliderInput
                      label="Transformer Offload %"
                      value={Math.round(
                        (jobConfig.config.process[0].model.layer_offloading_transformer_percent ?? 1) * 100,
                      )}
                      onChange={value =>
                        setJobConfig(value * 0.01, 'config.process[0].model.layer_offloading_transformer_percent')
                      }
                      min={0}
                      max={100}
                      step={1}
                    />
                    <SliderInput
                      label="Text Encoder Offload %"
                      value={Math.round(
                        (jobConfig.config.process[0].model.layer_offloading_text_encoder_percent ?? 1) * 100,
                      )}
                      onChange={value =>
                        setJobConfig(value * 0.01, 'config.process[0].model.layer_offloading_text_encoder_percent')
                      }
                      min={0}
                      max={100}
                      step={1}
                    />
                  </div>
                )}
              </>
            )}
          </Card>
          {supportsTextEncoderSelect(jobConfig.config.process[0].model.arch) ? (
            <Card title="Text Encoder / VAE" locked={liveEdit}>
              <TextEncoderSelect
                value={jobConfig.config.process[0].model.model_kwargs?.text_encoder_path}
                onChange={value => setJobConfig(value, 'config.process[0].model.model_kwargs.text_encoder_path')}
              />
              <div className="pt-2">
                <VaeSelect
                  value={jobConfig.config.process[0].model.model_kwargs?.vae_path}
                  onChange={value => setJobConfig(value, 'config.process[0].model.model_kwargs.vae_path')}
                />
                <p className="text-xs text-gray-500 mt-1">
                  VAEs from your VAE folder (Settings → default <code>models\vae</code>). Drop a VAE in and refresh to
                  see it; an incompatible VAE falls back to the bundled one.
                </p>
              </div>
            </Card>
          ) : null}
          {modelArch?.additionalSections?.includes('model.multistage') && (
            <Card title="Multistage" locked={liveEdit}>
              <FormGroup label="Stages to Train" docKey={'model.multistage'}>
                <Checkbox
                  label="High Noise"
                  checked={jobConfig.config.process[0].model.model_kwargs?.train_high_noise || false}
                  onChange={value => setJobConfig(value, 'config.process[0].model.model_kwargs.train_high_noise')}
                />
                <Checkbox
                  label="Low Noise"
                  checked={jobConfig.config.process[0].model.model_kwargs?.train_low_noise || false}
                  onChange={value => setJobConfig(value, 'config.process[0].model.model_kwargs.train_low_noise')}
                />
              </FormGroup>
              <NumberInput
                label="Switch Every"
                value={jobConfig.config.process[0].train.switch_boundary_every}
                onChange={value => setJobConfig(value, 'config.process[0].train.switch_boundary_every')}
                placeholder="eg. 1"
                docKey={'train.switch_boundary_every'}
                min={1}
                required
              />
            </Card>
          )}
          <Card title="Target" locked={liveEdit}>
            <SelectInput
              label="Target Type"
              value={jobConfig.config.process[0].network?.type ?? 'lora'}
              onChange={value => setJobConfig(value, 'config.process[0].network.type')}
              options={[
                { value: 'lora', label: 'LoRA' },
                { value: 'lokr', label: 'LoKr' },
              ]}
            />
            {jobConfig.config.process[0].network?.type == 'lokr' && (
              <SelectInput
                label="LoKr Factor"
                value={`${jobConfig.config.process[0].network?.lokr_factor ?? -1}`}
                onChange={value => setJobConfig(parseInt(value), 'config.process[0].network.lokr_factor')}
                options={[
                  { value: '-1', label: 'Auto' },
                  { value: '4', label: '4' },
                  { value: '8', label: '8' },
                  { value: '16', label: '16' },
                  { value: '32', label: '32' },
                ]}
              />
            )}
            {jobConfig.config.process[0].network?.type == 'lora' && (
              <>
                <NumberInput
                  label="Linear Rank"
                  value={jobConfig.config.process[0].network.linear}
                  onChange={value => {
                    console.log('onChange', value);
                    setJobConfig(value, 'config.process[0].network.linear');
                    setJobConfig(value, 'config.process[0].network.linear_alpha');
                  }}
                  placeholder="eg. 16"
                  min={0}
                  max={1024}
                  required
                />
                {disableSections.includes('network.conv') ? null : (
                  <NumberInput
                    label="Conv Rank"
                    value={jobConfig.config.process[0].network.conv}
                    onChange={value => {
                      console.log('onChange', value);
                      setJobConfig(value, 'config.process[0].network.conv');
                      setJobConfig(value, 'config.process[0].network.conv_alpha');
                    }}
                    placeholder="eg. 16"
                    min={0}
                    max={1024}
                  />
                )}
              </>
            )}
            {disableSections.includes('model.quantize') ? null : (
              <>
                <SelectInput
                  label="Transformer"
                  value={jobConfig.config.process[0].model.quantize ? jobConfig.config.process[0].model.qtype : ''}
                  onChange={value => {
                    if (value === '') {
                      setJobConfig(false, 'config.process[0].model.quantize');
                      value = defaultQtype;
                    } else {
                      setJobConfig(true, 'config.process[0].model.quantize');
                    }
                    setJobConfig(value, 'config.process[0].model.qtype');
                  }}
                  options={transformerQuantizationOptions}
                />
                {!disableSections.includes('model.quantize_te') && !isLlmModel && (
                  <SelectInput
                    label="Text Encoder Quantize"
                    value={
                      jobConfig.config.process[0].model.quantize_te ? jobConfig.config.process[0].model.qtype_te : ''
                    }
                    onChange={value => {
                      if (value === '') {
                        setJobConfig(false, 'config.process[0].model.quantize_te');
                        value = defaultQtype;
                      } else {
                        setJobConfig(true, 'config.process[0].model.quantize_te');
                      }
                      setJobConfig(value, 'config.process[0].model.qtype_te');
                    }}
                    options={quantizationOptions}
                  />
                )}
                {!isLlmModel && (
                  <>
                    <FormGroup label="Compile Options">
                      <></>
                    </FormGroup>
                    <Checkbox
                      label="Compile Model"
                      checked={jobConfig.config.process[0].model.compile || false}
                      onChange={value => {
                        setJobConfig(value, 'config.process[0].model.compile');
                        if (value) {
                          for (const key in defaultCompileOptions) {
                            setJobConfig((defaultCompileOptions as any)[key], `config.process[0].model.${key}`);
                          }
                        } else {
                          for (const key in defaultCompileOptions) {
                            setJobConfig(undefined, `config.process[0].model.${key}`);
                          }
                        }
                      }}
                    />
                  </>
                )}
              </>
            )}
          </Card>
          {!disableSections.includes('slider') && (
            <Card title="Slider" locked={liveEdit}>
              <TextInput
                label="Target Class"
                className=""
                value={jobConfig.config.process[0].slider?.target_class ?? ''}
                onChange={value => setJobConfig(value, 'config.process[0].slider.target_class')}
                placeholder="eg. person"
              />
              <TextInput
                label="Positive Prompt"
                className=""
                value={jobConfig.config.process[0].slider?.positive_prompt ?? ''}
                onChange={value => setJobConfig(value, 'config.process[0].slider.positive_prompt')}
                placeholder="eg. person who is happy"
              />
              <TextInput
                label="Negative Prompt"
                className=""
                value={jobConfig.config.process[0].slider?.negative_prompt ?? ''}
                onChange={value => setJobConfig(value, 'config.process[0].slider.negative_prompt')}
                placeholder="eg. person who is sad"
              />
              <TextInput
                label="Anchor Class"
                className=""
                value={jobConfig.config.process[0].slider?.anchor_class ?? ''}
                onChange={value => setJobConfig(value, 'config.process[0].slider.anchor_class')}
                placeholder=""
              />
            </Card>
          )}
          <Card title="Save">
            <SelectInput
              label="Data Type"
              value={jobConfig.config.process[0].save.dtype}
              onChange={value => setJobConfig(value, 'config.process[0].save.dtype')}
              options={[
                { value: 'bf16', label: 'BF16' },
                { value: 'fp16', label: 'FP16' },
                { value: 'fp32', label: 'FP32' },
              ]}
            />
            <NumberInput
              label="Save Every"
              value={jobConfig.config.process[0].save.save_every}
              onChange={value => setJobConfig(value, 'config.process[0].save.save_every')}
              placeholder="eg. 250"
              min={1}
              required
            />
            <div className="pt-2">
              <TextInput
                label="Save / Sample at steps (optional)"
                value={scheduleText}
                onChange={(value: string) => commitSchedule(value)}
                placeholder="eg. 500, 1000, 1500, 1600"
              />
              {parseSteps(scheduleText).length > 0 && (
                <div className="flex flex-wrap gap-1 mt-1">
                  {parseSteps(scheduleText).map(step => (
                    <span
                      key={step}
                      className="inline-flex items-center gap-1 bg-gray-700 text-gray-100 rounded px-2 py-0.5 text-xs"
                    >
                      {step}
                      <button
                        type="button"
                        onClick={() => removeScheduleStep(step)}
                        className="text-gray-400 hover:text-white"
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <p className="text-xs text-gray-500 mt-1">
                Leave empty to use “Save Every”. When set, these exact steps are used, and a sample is taken at every
                save.
              </p>
              <div className="mt-2">
                <button
                  type="button"
                  onClick={calcEpochs}
                  disabled={epochLoading}
                  className="text-xs bg-gray-700 hover:bg-gray-600 text-gray-100 rounded px-2 py-1 disabled:opacity-50"
                >
                  {epochLoading ? 'Calculating…' : 'Calculate epochs'}
                </button>
                {epochError && <p className="text-xs text-red-400 mt-1">{epochError}</p>}
                {epochInfo && (
                  <div className="mt-1">
                    <p className="text-xs text-gray-400">
                      {epochInfo.total_images} images · 1 epoch ≈ {epochInfo.steps_per_epoch} steps
                      {epochInfo.has_reg && ' (regularization takes every other step)'} · click to add
                    </p>
                    {epochInfo.unknown_sizes > 0 && (
                      <p className="text-xs text-yellow-500">
                        {epochInfo.unknown_sizes} file{epochInfo.unknown_sizes === 1 ? '' : 's'} couldn’t be sized, so
                        the steps are approximate.
                      </p>
                    )}
                    {epochInfo.approximate && (
                      <p className="text-xs text-yellow-500">
                        This model’s bucket sizes aren’t known here, so at this batch size the steps are approximate.
                      </p>
                    )}
                    <div className="flex flex-wrap gap-1 mt-1">
                      {epochInfo.epochs.map((step, i) => {
                        const active = parseSteps(scheduleText).includes(step);
                        return (
                          <button
                            key={step}
                            type="button"
                            title={`epoch ${i + 1}`}
                            onClick={() => (active ? removeScheduleStep(step) : addScheduleStep(step))}
                            className={`rounded px-2 py-0.5 text-xs ${
                              active ? 'bg-green-700 text-white' : 'bg-gray-700 text-gray-200 hover:bg-gray-600'
                            }`}
                          >
                            <span className={active ? 'text-green-200' : 'text-gray-400'}>e{i + 1}</span> {step}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </Card>
        </div>
        <div>
          <Card title="Training">
            <div className={trainingBarClass}>
              <div>
                <NumberInput
                  label="Batch Size"
                  value={jobConfig.config.process[0].train.batch_size}
                  onChange={value => setJobConfig(value, 'config.process[0].train.batch_size')}
                  placeholder="eg. 4"
                  min={1}
                  required
                />
                <NumberInput
                  label="Gradient Accumulation"
                  className="pt-2"
                  value={jobConfig.config.process[0].train.gradient_accumulation}
                  onChange={value => setJobConfig(value, 'config.process[0].train.gradient_accumulation')}
                  placeholder="eg. 1"
                  min={1}
                  required
                />
                <NumberInput
                  label="Steps"
                  className="pt-2"
                  value={jobConfig.config.process[0].train.steps}
                  onChange={value => setJobConfig(value, 'config.process[0].train.steps')}
                  placeholder="eg. 2000"
                  min={1}
                  required
                />
              </div>
              <div>
                <SelectInput
                  label="Optimizer"
                  value={jobConfig.config.process[0].train.optimizer}
                  onChange={value => {
                    setJobConfig(value, 'config.process[0].train.optimizer');
                    // seed Automagic v4's safe defaults into the config so they show in the
                    // yaml (and the fields below) instead of being an invisible code default
                    if (value === 'automagic4') {
                      const op = jobConfig.config.process[0].train.optimizer_params;
                      if (op?.max_lr == null) setJobConfig(0.001, 'config.process[0].train.optimizer_params.max_lr');
                      if (op?.step_target == null)
                        setJobConfig(0.1, 'config.process[0].train.optimizer_params.step_target');
                    }
                  }}
                  options={[
                    { value: 'adafactor', label: 'Adafactor' },
                    { value: 'adam', label: 'Adam' },
                    { value: 'adamw', label: 'AdamW' },
                    { value: 'adamw8bit', label: 'AdamW8Bit' },
                    { value: 'automagic', label: 'Automagic' },
                    { value: 'automagic2', label: 'Automagic v2' },
                    { value: 'automagic3', label: 'Automagic v3' },
                    // DUAL BUILD: DO NOT REMOVE v4. Upstream dropped it from this list (7283b799); it works here and is in use
                    { value: 'automagic4', label: 'Automagic v4' },
                    { value: 'automagic5', label: 'Automagic v5' },
                    { value: 'prodigyopt', label: 'Prodigy' },
                    { value: 'prodigy8bit', label: 'Prodigy8Bit' },
                  ]}
                />
                <NumberInput
                  label="Learning Rate"
                  className="pt-2"
                  value={jobConfig.config.process[0].train.lr}
                  onChange={value => setJobConfig(value, 'config.process[0].train.lr')}
                  placeholder="eg. 0.0001"
                  min={0}
                  required
                />
                <NumberInput
                  label="Weight Decay"
                  className="pt-2"
                  value={jobConfig.config.process[0].train.optimizer_params.weight_decay}
                  onChange={value => setJobConfig(value, 'config.process[0].train.optimizer_params.weight_decay')}
                  placeholder="eg. 0.0001"
                  min={0}
                  required
                />
                {jobConfig.config.process[0].train.optimizer?.startsWith('automagic') && (
                  <>
                    <NumberInput
                      label="Max LR (cap)"
                      className="pt-2"
                      value={jobConfig.config.process[0].train.optimizer_params.max_lr ?? null}
                      onChange={value => setJobConfig(value, 'config.process[0].train.optimizer_params.max_lr')}
                      placeholder="eg. 0.0005 — hard ceiling"
                      min={0}
                    />
                    {jobConfig.config.process[0].train.optimizer === 'automagic4' && (
                      <NumberInput
                        label="Step Target (v4 LR aggressiveness)"
                        className="pt-2"
                        value={jobConfig.config.process[0].train.optimizer_params.step_target ?? null}
                        onChange={value => setJobConfig(value, 'config.process[0].train.optimizer_params.step_target')}
                        placeholder="default 0.1 — lower = gentler (0–2)"
                        min={0}
                        max={2}
                      />
                    )}
                    <p className="text-xs text-gray-500 mt-1">
                      Automagic self-tunes the LR. <strong>Max LR</strong> caps it to prevent a runaway (v3's default is
                      effectively unbounded; v4 defaults to 1e-3).
                    </p>
                  </>
                )}
              </div>
              {!isLlmModel && (
                <div>
                  {disableSections.includes('train.timestep_type') ? null : (
                    <SelectInput
                      label="Timestep Type"
                      value={jobConfig.config.process[0].train.timestep_type}
                      disabled={disableSections.includes('train.timestep_type') || false}
                      onChange={value => setJobConfig(value, 'config.process[0].train.timestep_type')}
                      options={[
                        { value: 'sigmoid', label: 'Sigmoid' },
                        { value: 'linear', label: 'Linear' },
                        { value: 'shift', label: 'Shift' },
                        { value: 'weighted', label: 'Weighted' },
                      ]}
                    />
                  )}
                  <SelectInput
                    label="Timestep Bias"
                    className="pt-2"
                    value={jobConfig.config.process[0].train.content_or_style}
                    onChange={value => setJobConfig(value, 'config.process[0].train.content_or_style')}
                    options={[
                      { value: 'balanced', label: 'Balanced' },
                      { value: 'content', label: 'High Noise' },
                      { value: 'style', label: 'Low Noise' },
                    ]}
                  />
                  <SelectInput
                    label="Loss Type"
                    className="pt-2"
                    value={jobConfig.config.process[0].train.loss_type}
                    onChange={value => setJobConfig(value, 'config.process[0].train.loss_type')}
                    options={[
                      { value: 'mse', label: 'Mean Squared Error' },
                      { value: 'mae', label: 'Mean Absolute Error' },
                      { value: 'wavelet', label: 'Wavelet' },
                      { value: 'stepped', label: 'Stepped Recovery' },
                    ]}
                  />
                  {modelArch?.additionalSections?.includes('train.audio_loss_multiplier') && (
                    <NumberInput
                      label="Audio Loss Multiplier"
                      className="pt-2"
                      value={jobConfig.config.process[0].train.audio_loss_multiplier ?? 1.0}
                      onChange={value => setJobConfig(value, 'config.process[0].train.audio_loss_multiplier')}
                      placeholder="eg. 1.0"
                      docKey={'train.audio_loss_multiplier'}
                      min={0}
                    />
                  )}
                </div>
              )}
              <div>
                <FormGroup label="EMA (Exponential Moving Average)">
                  <Checkbox
                    label="Use EMA"
                    className="pt-1"
                    checked={jobConfig.config.process[0].train.ema_config?.use_ema || false}
                    onChange={value => setJobConfig(value, 'config.process[0].train.ema_config.use_ema')}
                  />
                </FormGroup>
                {jobConfig.config.process[0].train.ema_config?.use_ema && (
                  <NumberInput
                    label="EMA Decay"
                    className="pt-2"
                    value={jobConfig.config.process[0].train.ema_config?.ema_decay as number}
                    onChange={value => setJobConfig(value, 'config.process[0].train.ema_config.ema_decay')}
                    placeholder="eg. 0.99"
                    min={0}
                  />
                )}

                {!isLlmModel && (
                  <FormGroup label="Text Encoder Optimizations" className="pt-2">
                    {!disableSections.includes('train.unload_text_encoder') && (
                      <Checkbox
                        label="Unload TE"
                        checked={jobConfig.config.process[0].train.unload_text_encoder || false}
                        docKey={'train.unload_text_encoder'}
                        onChange={value => {
                          setJobConfig(value, 'config.process[0].train.unload_text_encoder');
                          if (value) {
                            setJobConfig(false, 'config.process[0].train.cache_text_embeddings');
                          }
                        }}
                      />
                    )}
                    <Checkbox
                      label="Cache Text Embeddings"
                      checked={jobConfig.config.process[0].train.cache_text_embeddings || false}
                      docKey={'train.cache_text_embeddings'}
                      onChange={value => {
                        setJobConfig(value, 'config.process[0].train.cache_text_embeddings');
                        if (value) {
                          setJobConfig(false, 'config.process[0].train.unload_text_encoder');
                        }
                      }}
                    />
                  </FormGroup>
                )}
              </div>
              <div>
                {disableSections.includes('train.diff_output_preservation') ||
                disableSections.includes('train.blank_prompt_preservation') ? null : (
                  <FormGroup label="Regularization">
                    <></>
                  </FormGroup>
                )}
                {disableSections.includes('train.diff_output_preservation') ? null : (
                  <>
                    <Checkbox
                      label="Differential Output Preservation"
                      docKey={'train.diff_output_preservation'}
                      className="pt-1"
                      checked={jobConfig.config.process[0].train.diff_output_preservation || false}
                      onChange={value => {
                        setJobConfig(value, 'config.process[0].train.diff_output_preservation');
                        if (value && jobConfig.config.process[0].train.blank_prompt_preservation) {
                          // only one can be enabled at a time
                          setJobConfig(false, 'config.process[0].train.blank_prompt_preservation');
                        }
                      }}
                    />
                    {jobConfig.config.process[0].train.diff_output_preservation && (
                      <>
                        <NumberInput
                          label="DOP Loss Multiplier"
                          className="pt-2"
                          value={jobConfig.config.process[0].train.diff_output_preservation_multiplier as number}
                          onChange={value =>
                            setJobConfig(value, 'config.process[0].train.diff_output_preservation_multiplier')
                          }
                          placeholder="eg. 1.0"
                          min={0}
                        />
                        <TextInput
                          label="DOP Preservation Class"
                          className="pt-2"
                          value={jobConfig.config.process[0].train.diff_output_preservation_class as string}
                          onChange={value =>
                            setJobConfig(value, 'config.process[0].train.diff_output_preservation_class')
                          }
                          placeholder="eg. woman"
                        />
                        <TextInput
                          label="DOP Subjects (several people)"
                          docKey={'train.diff_output_preservation_triggers'}
                          className="pt-2"
                          value={(jobConfig.config.process[0].train.diff_output_preservation_triggers as string) || ''}
                          onChange={value =>
                            setJobConfig(value, 'config.process[0].train.diff_output_preservation_triggers')
                          }
                          placeholder="eg. j@cid=a man, l3xi=a woman"
                        />
                        <NumberInput
                          label="DOP Every N Steps"
                          className="pt-2 pb-4"
                          value={(jobConfig.config.process[0].train.diff_output_preservation_every as number) || 1}
                          onChange={value =>
                            setJobConfig(value, 'config.process[0].train.diff_output_preservation_every')
                          }
                          placeholder="eg. 1"
                          min={1}
                        />
                      </>
                    )}
                  </>
                )}
                {disableSections.includes('train.blank_prompt_preservation') ? null : (
                  <>
                    <Checkbox
                      label="Blank Prompt Preservation"
                      docKey={'train.blank_prompt_preservation'}
                      className="pt-1"
                      checked={jobConfig.config.process[0].train.blank_prompt_preservation || false}
                      onChange={value => {
                        setJobConfig(value, 'config.process[0].train.blank_prompt_preservation');
                        if (value && jobConfig.config.process[0].train.diff_output_preservation) {
                          // only one can be enabled at a time
                          setJobConfig(false, 'config.process[0].train.diff_output_preservation');
                        }
                      }}
                    />
                    {jobConfig.config.process[0].train.blank_prompt_preservation && (
                      <>
                        <NumberInput
                          label="BPP Loss Multiplier"
                          className="pt-2"
                          value={
                            (jobConfig.config.process[0].train.blank_prompt_preservation_multiplier as number) || 1.0
                          }
                          onChange={value =>
                            setJobConfig(value, 'config.process[0].train.blank_prompt_preservation_multiplier')
                          }
                          placeholder="eg. 1.0"
                          min={0}
                        />
                      </>
                    )}
                  </>
                )}
                {!isLlmModel && (
                  <FormGroup label="Other" className="pt-2">
                    <>
                      <Checkbox
                        label="Contrastive Guidance Loss"
                        docKey={'train.do_guidance_loss'}
                        className="pt-1"
                        checked={jobConfig.config.process[0].train.do_guidance_loss || false}
                        onChange={value => {
                          if (value) {
                            setJobConfig(true, 'config.process[0].train.do_guidance_loss');
                            if (!jobConfig.config.process[0].train.guidance_loss_target) {
                              setJobConfig(4.0, 'config.process[0].train.guidance_loss_target');
                            }
                          } else {
                            setJobConfig(undefined, 'config.process[0].train.do_guidance_loss');
                            setJobConfig(undefined, 'config.process[0].train.guidance_loss_target');
                          }
                        }}
                      />
                      {jobConfig.config.process[0].train.do_guidance_loss && (
                        <>
                          <NumberInput
                            label="Guidance Loss Target"
                            docKey={'train.guidance_loss_target'}
                            value={(jobConfig.config.process[0].train.guidance_loss_target as number) || 4.0}
                            onChange={value => setJobConfig(value, 'config.process[0].train.guidance_loss_target')}
                            placeholder="eg. 3.0"
                            min={0}
                          />
                        </>
                      )}
                    </>
                  </FormGroup>
                )}
              </div>
            </div>
          </Card>
        </div>
        <div>
          {!isLlmModel && (
            <Card
              title="Validation"
              toggled={!!validationConfig}
              onToggle={value => {
                if (value) {
                  setJobConfig(
                    {
                      validation_items: [{ image_path: '', prompt: '' }],
                      resolution: 1024,
                      validate_every_n_steps: 1,
                      validation_sigmas: [0.5],
                    },
                    'config.process[0].train.validation_config',
                  );
                } else {
                  setJobConfig(undefined, 'config.process[0].train.validation_config');
                }
              }}
            >
              {validationConfig && (
                <>
                  <p className="text-sm text-gray-400 mb-4">
                    Validation runs a stable loss check on a fixed set of images. Each image is encoded once at startup
                    and predicted at the selected sigmas with fixed seeds, so the result is always deterministic and
                    comparable across the run. The average loss is logged as val/loss every time validation runs. The
                    images need to match the concept of your dataset, but{' '}
                    <span className="font-bold text-gray-300">do not include the validation images in the dataset</span>
                    . They must be images containing the concept you want to train, but not an image trained on.
                  </p>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                    <NumberInput
                      label="Validate Every"
                      value={validationConfig.validate_every_n_steps}
                      onChange={value =>
                        setJobConfig(value, 'config.process[0].train.validation_config.validate_every_n_steps')
                      }
                      placeholder="eg. 10"
                      min={1}
                      required
                    />
                    <NumberInput
                      label="Validation Resolution"
                      value={validationConfig.resolution}
                      onChange={value => setJobConfig(value, 'config.process[0].train.validation_config.resolution')}
                      placeholder="eg. 512"
                      min={64}
                      required
                    />
                    <SelectInput
                      label="Validation Sigmas"
                      value={(validationConfig.validation_sigmas ?? [1.0, 0.75, 0.5, 0.25]).join(', ')}
                      onChange={value =>
                        setJobConfig(
                          value.split(',').map((v: string) => parseFloat(v)),
                          'config.process[0].train.validation_config.validation_sigmas',
                        )
                      }
                      options={[
                        { value: '0.5', label: '0.5' },
                        { value: '1, 0.5', label: '1.0, 0.5' },
                        { value: '1, 0.66, 0.33', label: '1.0, 0.66, 0.33' },
                        { value: '1, 0.75, 0.5, 0.25', label: '1.0, 0.75, 0.5, 0.25' },
                      ]}
                    />
                  </div>
                  <div className="mt-4">
                    <label className="block text-xs text-gray-300 mb-2">
                      Validation Images ({validationConfig.validation_items.length})
                    </label>
                    {validationConfig.validation_items.map((item, i) => (
                      <div key={i} className="rounded-lg pl-4 pr-1 py-3 mb-4 bg-gray-950">
                        <div className="flex items-center space-x-4">
                          <SampleControlImage
                            instruction="Add Image"
                            src={item.image_path === '' ? null : item.image_path}
                            onNewImageSelected={imagePath => {
                              setJobConfig(
                                imagePath ?? '',
                                `config.process[0].train.validation_config.validation_items[${i}].image_path`,
                              );
                            }}
                          />
                          <div className="flex-1">
                            <TextInput
                              label="Prompt"
                              value={item.prompt}
                              onChange={value =>
                                setJobConfig(
                                  value,
                                  `config.process[0].train.validation_config.validation_items[${i}].prompt`,
                                )
                              }
                              placeholder="Enter prompt"
                            />
                          </div>
                          <div>
                            <button
                              type="button"
                              onClick={() =>
                                setJobConfig(
                                  validationConfig.validation_items.filter((_, index) => index !== i),
                                  'config.process[0].train.validation_config.validation_items',
                                )
                              }
                              className="rounded-full p-1 text-sm"
                            >
                              <X />
                            </button>
                          </div>
                        </div>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() =>
                        setJobConfig(
                          [...validationConfig.validation_items, { image_path: '', prompt: '' }],
                          'config.process[0].train.validation_config.validation_items',
                        )
                      }
                      className="w-full px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded-lg transition-colors"
                    >
                      Add Validation Image
                    </button>
                  </div>
                </>
              )}
            </Card>
          )}
        </div>
        <div>
          {!isLlmModel && (
            <Card title="Advanced" collapsible>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                <div>
                  <Checkbox
                    label="Do Differential Guidance"
                    docKey={'train.do_differential_guidance'}
                    className="pt-1"
                    checked={jobConfig.config.process[0].train.do_differential_guidance || false}
                    onChange={value => {
                      let newValue = value == false ? undefined : value;
                      setJobConfig(newValue, 'config.process[0].train.do_differential_guidance');
                      if (!newValue) {
                        setJobConfig(undefined, 'config.process[0].train.differential_guidance_scale');
                      } else if (
                        jobConfig.config.process[0].train.differential_guidance_scale === undefined ||
                        jobConfig.config.process[0].train.differential_guidance_scale === null
                      ) {
                        // set default differential guidance scale to 3.0
                        setJobConfig(3.0, 'config.process[0].train.differential_guidance_scale');
                      }
                    }}
                  />
                  {jobConfig.config.process[0].train.differential_guidance_scale && (
                    <>
                      <NumberInput
                        label="Differential Guidance Scale"
                        className="pt-2"
                        value={(jobConfig.config.process[0].train.differential_guidance_scale as number) || 3.0}
                        onChange={value => setJobConfig(value, 'config.process[0].train.differential_guidance_scale')}
                        placeholder="eg. 3.0"
                        min={0}
                      />
                    </>
                  )}
                </div>
                <div>
                  <Checkbox
                    label="Signal Correction Noise"
                    docKey={'train.do_signal_correction_noise'}
                    className="pt-1"
                    checked={jobConfig.config.process[0].train.do_signal_correction_noise || false}
                    onChange={value => {
                      let newValue = value == false ? undefined : value;
                      setJobConfig(newValue, 'config.process[0].train.do_signal_correction_noise');
                      if (!newValue) {
                        setJobConfig(undefined, 'config.process[0].train.signal_correction_noise_scale');
                      } else if (
                        jobConfig.config.process[0].train.signal_correction_noise_scale === undefined ||
                        jobConfig.config.process[0].train.signal_correction_noise_scale === null
                      ) {
                        setJobConfig(0.1, 'config.process[0].train.signal_correction_noise_scale');
                      }
                    }}
                  />
                  {jobConfig.config.process[0].train.do_signal_correction_noise && (
                    <NumberInput
                      label="Signal Correction Noise Scale"
                      className="pt-2"
                      value={jobConfig.config.process[0].train.signal_correction_noise_scale ?? 0.1}
                      onChange={value => setJobConfig(value, 'config.process[0].train.signal_correction_noise_scale')}
                      placeholder="eg. 0.1"
                      min={0}
                    />
                  )}
                </div>
                <div>
                  <Checkbox
                    label="Pool Datasets"
                    docKey={'train.pool_datasets'}
                    className="pt-1"
                    checked={jobConfig.config.process[0].train.pool_datasets || false}
                    onChange={value => {
                      setJobConfig(value ? true : undefined, 'config.process[0].train.pool_datasets');
                    }}
                  />
                </div>
                <div>
                  <Checkbox
                    label="Gradient Checkpointing"
                    docKey={'train.gradient_checkpointing'}
                    className="pt-1"
                    checked={jobConfig.config.process[0].train.gradient_checkpointing ?? true}
                    onChange={value => {
                      setJobConfig(value, 'config.process[0].train.gradient_checkpointing');
                    }}
                  />
                </div>
              </div>
            </Card>
          )}
        </div>
        <div>
          <Card title="Datasets" locked={liveEdit}>
            <>
              {jobConfig.config.process[0].datasets.map((dataset, i) => (
                <div key={i} className="p-4 rounded-lg bg-gray-800 relative">
                  <div className="absolute top-2 right-2 flex gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        const duplicated = objectCopy(dataset);
                        const datasets = [...jobConfig.config.process[0].datasets];
                        datasets.splice(i + 1, 0, duplicated);
                        setJobConfig(datasets, 'config.process[0].datasets');
                      }}
                      className="bg-gray-700 hover:bg-gray-600 rounded-full p-2 text-sm transition-colors"
                      title="Duplicate Dataset"
                    >
                      <Copy className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setJobConfig(
                          jobConfig.config.process[0].datasets.filter((_, index) => index !== i),
                          'config.process[0].datasets',
                        )
                      }
                      className="bg-red-600 hover:bg-red-700 text-white rounded-full p-2 text-sm transition-colors"
                      title="Remove Dataset"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  <h2 className="text-lg font-bold mb-4">Dataset {i + 1}</h2>
                  <div className={datasetStyleClass}>
                    <div>
                      <SelectInput
                        label="Target Dataset"
                        value={dataset.folder_path}
                        onChange={value => {
                          setJobConfig(value, `config.process[0].datasets[${i}].folder_path`);
                          // new job: picking the first dataset loads its prompt group as the sample prompts
                          if (i === 0 && newJob)
                            loadDatasetPrompts(value).then(samples => {
                              if (samples) setJobConfig(samples, `config.process[0].sample.samples`);
                            });
                        }}
                        options={datasetOptions}
                      />
                      {i === 0 && newJob && (
                        <DatasetPromptAutoLoad
                          folderPath={dataset.folder_path}
                          currentPrompts={(jobConfig.config.process[0].sample.samples ?? []).map(s => s.prompt)}
                          onLoadPrompts={samples => setJobConfig(samples, `config.process[0].sample.samples`)}
                        />
                      )}
                      {modelArch?.additionalSections?.includes('datasets.control_path') && (
                        <SelectInput
                          label="Control Dataset"
                          docKey="datasets.control_path"
                          value={dataset.control_path ?? ''}
                          className="pt-2"
                          onChange={value =>
                            setJobConfig(value == '' ? null : value, `config.process[0].datasets[${i}].control_path`)
                          }
                          options={withNoDataset(datasetOptions)}
                        />
                      )}
                      {modelArch?.additionalSections?.includes('datasets.multi_control_paths') && (
                        <>
                          <SelectInput
                            label="Control Dataset 1"
                            docKey="datasets.multi_control_paths"
                            value={dataset.control_path_1 ?? ''}
                            className="pt-2"
                            onChange={value =>
                              setJobConfig(
                                value == '' ? null : value,
                                `config.process[0].datasets[${i}].control_path_1`,
                              )
                            }
                            options={withNoDataset(datasetOptions)}
                          />
                          <SelectInput
                            label="Control Dataset 2"
                            docKey="datasets.multi_control_paths"
                            value={dataset.control_path_2 ?? ''}
                            className="pt-2"
                            onChange={value =>
                              setJobConfig(
                                value == '' ? null : value,
                                `config.process[0].datasets[${i}].control_path_2`,
                              )
                            }
                            options={withNoDataset(datasetOptions)}
                          />
                          <SelectInput
                            label="Control Dataset 3"
                            docKey="datasets.multi_control_paths"
                            value={dataset.control_path_3 ?? ''}
                            className="pt-2"
                            onChange={value =>
                              setJobConfig(
                                value == '' ? null : value,
                                `config.process[0].datasets[${i}].control_path_3`,
                              )
                            }
                            options={withNoDataset(datasetOptions)}
                          />
                        </>
                      )}
                      <NumberInput
                        label="LoRA Weight"
                        value={dataset.network_weight}
                        className="pt-2"
                        onChange={value => setJobConfig(value, `config.process[0].datasets[${i}].network_weight`)}
                        placeholder="eg. 1.0"
                      />
                      <NumberInput
                        label="Num Repeats"
                        value={dataset.num_repeats || 1}
                        className="pt-2"
                        onChange={value => setJobConfig(value, `config.process[0].datasets[${i}].num_repeats`)}
                        placeholder="eg. 1"
                        docKey={'dataset.num_repeats'}
                      />
                      <NumberInput
                        label="Batch Size"
                        value={dataset.batch_size ?? null}
                        className="pt-2"
                        onChange={value =>
                          setJobConfig(value == null ? undefined : value, `config.process[0].datasets[${i}].batch_size`)
                        }
                        placeholder={`${jobConfig.config.process[0].train.batch_size}`}
                        min={1}
                        allowEmpty
                      />
                    </div>
                    <div>
                      <TextInput
                        label="Default Caption"
                        value={dataset.default_caption}
                        onChange={value => setJobConfig(value, `config.process[0].datasets[${i}].default_caption`)}
                        placeholder="eg. A photo of a cat"
                      />
                      <NumberInput
                        label="Caption Dropout Rate"
                        className="pt-2"
                        docKey="datasets.caption_dropout_rate"
                        value={dataset.caption_dropout_rate}
                        onChange={value => setJobConfig(value, `config.process[0].datasets[${i}].caption_dropout_rate`)}
                        placeholder="eg. 0.05"
                        min={0}
                        required
                      />
                      <CreatableSelectInput
                        label="Caption Extension"
                        className="pt-2"
                        value={dataset.caption_ext || 'txt'}
                        onChange={value => setJobConfig(value, `config.process[0].datasets[${i}].caption_ext`)}
                        options={[
                          { value: 'txt', label: 'txt' },
                          { value: 'json', label: 'json' },
                          { value: 'caption', label: 'caption' },
                        ]}
                      />

                      {modelArch?.additionalSections?.includes('datasets.num_frames') && !dataset.auto_frame_count && (
                        <NumberInput
                          label="Num Frames"
                          className="pt-2"
                          docKey="datasets.num_frames"
                          value={dataset.num_frames}
                          onChange={value => setJobConfig(value, `config.process[0].datasets[${i}].num_frames`)}
                          placeholder="eg. 41"
                          min={1}
                          required
                        />
                      )}
                    </div>
                    <div>
                      <FormGroup label="Settings" className="">
                        <Checkbox
                          label="Cache Latents"
                          checked={dataset.cache_latents_to_disk || false}
                          onChange={value =>
                            setJobConfig(value, `config.process[0].datasets[${i}].cache_latents_to_disk`)
                          }
                        />
                        <Checkbox
                          label="Is Regularization"
                          checked={dataset.is_reg || false}
                          onChange={value => setJobConfig(value, `config.process[0].datasets[${i}].is_reg`)}
                        />
                        {modelArch?.additionalSections?.includes('datasets.auto_frame_count') && (
                          <Checkbox
                            label="Auto Frame Count"
                            checked={dataset.auto_frame_count || false}
                            onChange={value => setJobConfig(value, `config.process[0].datasets[${i}].auto_frame_count`)}
                            docKey="datasets.auto_frame_count"
                          />
                        )}
                        {modelArch?.additionalSections?.includes('datasets.do_i2v') && (
                          <Checkbox
                            label="Do I2V"
                            checked={dataset.do_i2v || false}
                            onChange={value => setJobConfig(value, `config.process[0].datasets[${i}].do_i2v`)}
                            docKey="datasets.do_i2v"
                          />
                        )}
                        {modelArch?.additionalSections?.includes('datasets.do_audio') && (
                          <Checkbox
                            label="Do Audio"
                            checked={dataset.do_audio || false}
                            onChange={value => {
                              if (!value) {
                                setJobConfig(undefined, `config.process[0].datasets[${i}].do_audio`);
                              } else {
                                setJobConfig(value, `config.process[0].datasets[${i}].do_audio`);
                              }
                            }}
                            docKey="datasets.do_audio"
                          />
                        )}
                        {modelArch?.additionalSections?.includes('datasets.audio_normalize') && (
                          <Checkbox
                            label="Audio Normalize"
                            checked={dataset.audio_normalize || false}
                            onChange={value => {
                              if (!value) {
                                setJobConfig(undefined, `config.process[0].datasets[${i}].audio_normalize`);
                              } else {
                                setJobConfig(value, `config.process[0].datasets[${i}].audio_normalize`);
                              }
                            }}
                            docKey="datasets.audio_normalize"
                          />
                        )}
                        {modelArch?.additionalSections?.includes('datasets.audio_preserve_pitch') && (
                          <Checkbox
                            label="Audio Preserve Pitch"
                            checked={dataset.audio_preserve_pitch || false}
                            onChange={value => {
                              if (!value) {
                                setJobConfig(undefined, `config.process[0].datasets[${i}].audio_preserve_pitch`);
                              } else {
                                setJobConfig(value, `config.process[0].datasets[${i}].audio_preserve_pitch`);
                              }
                            }}
                            docKey="datasets.audio_preserve_pitch"
                          />
                        )}
                      </FormGroup>
                      {!isAudioModel && !isLlmModel && (
                        <FormGroup label="Flipping" docKey={'datasets.flip'} className="mt-2">
                          <Checkbox
                            label={
                              <>
                                Flip X <FlipHorizontal2 className="inline-block w-4 h-4 ml-1" />
                              </>
                            }
                            checked={dataset.flip_x || false}
                            onChange={value => setJobConfig(value, `config.process[0].datasets[${i}].flip_x`)}
                          />
                          <Checkbox
                            label={
                              <>
                                Flip Y <FlipVertical2 className="inline-block w-4 h-4 ml-1" />
                              </>
                            }
                            checked={dataset.flip_y || false}
                            onChange={value => setJobConfig(value, `config.process[0].datasets[${i}].flip_y`)}
                          />
                        </FormGroup>
                      )}
                    </div>
                    {!isAudioModel && (
                      <div>
                        <FormGroup label="Resolutions" className="pt-2">
                          <div className="grid grid-cols-2 gap-2">
                            {[
                              [256, 512, 768, 1024],
                              [1280, 1328, 1536, 2048],
                            ].map(resGroup => (
                              <div key={resGroup[0]} className="space-y-2">
                                {resGroup.map(res => (
                                  <Checkbox
                                    key={res}
                                    label={res.toString()}
                                    checked={dataset.resolution.includes(res)}
                                    onChange={value => {
                                      const resolutions = dataset.resolution.includes(res)
                                        ? dataset.resolution.filter(r => r !== res)
                                        : [...dataset.resolution, res];
                                      setJobConfig(resolutions, `config.process[0].datasets[${i}].resolution`);
                                    }}
                                  />
                                ))}
                              </div>
                            ))}
                          </div>
                        </FormGroup>
                      </div>
                    )}
                  </div>
                </div>
              ))}
              <button
                type="button"
                onClick={() => {
                  const newDataset = objectCopy(defaultDatasetConfig);
                  // automaticallt add the controls for a new dataset
                  const controls = modelArch?.controls ?? [];
                  newDataset.controls = controls;
                  // arch dataset defaults (datasets[x].*) apply to added datasets too, not just at arch switch
                  for (const key in modelArch?.defaults ?? {}) {
                    const marker = 'datasets[x].';
                    const idx = key.indexOf(marker);
                    if (idx !== -1) {
                      (newDataset as any)[key.slice(idx + marker.length)] = modelArch!.defaults![key][0];
                    }
                  }
                  setJobConfig([...jobConfig.config.process[0].datasets, newDataset], 'config.process[0].datasets');
                }}
                className="w-full px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded-lg transition-colors"
              >
                Add Dataset
              </button>
            </>
          </Card>
        </div>
        <div>
          <Card title="Sample">
            <div className="pb-3">
              <ComfySampleToggle
                checked={
                  !!(
                    jobConfig.config.process[0].sample.comfy_sample || jobConfig.config.process[0].sample.comfy_workflow
                  )
                }
                onChange={value =>
                  setJobConfig(
                    { ...jobConfig.config.process[0].sample, comfy_sample: value, comfy_workflow: undefined },
                    'config.process[0].sample',
                  )
                }
                settings={jobConfig.config.process[0].sample.comfy}
                onSettingsChange={value => setJobConfig(value, 'config.process[0].sample.comfy')}
                server={jobConfig.config.process[0].sample.comfy_server}
                onServerChange={value => setJobConfig(value, 'config.process[0].sample.comfy_server')}
                onLoraOptions={setComfyLoras}
              />
              <Checkbox
                label="Sample later"
                className="pt-3"
                checked={!!jobConfig.config.process[0].sample.defer_samples}
                onChange={value => setJobConfig(value, 'config.process[0].sample.defer_samples')}
              />
              {jobConfig.config.process[0].sample.defer_samples && (
                <p className="text-xs text-gray-500 mt-1">
                  Nothing is sampled during training, so every GPU stays on the run. Each checkpoint shows as &quot;Not
                  sampled&quot; on the Samples tab: Select missing → Regenerate renders them on either ComfyUI.
                </p>
              )}
            </div>
            <div className={sampleTopStyleClass}>
              <div>
                <NumberInput
                  label="Sample Every"
                  value={jobConfig.config.process[0].sample.sample_every}
                  onChange={value => setJobConfig(value, 'config.process[0].sample.sample_every')}
                  placeholder="eg. 250"
                  min={1}
                  required
                />
                <NumberInput
                  label="Sample Start Step"
                  value={jobConfig.config.process[0].sample.sample_start_step ?? 0}
                  onChange={value => setJobConfig(value, 'config.process[0].sample.sample_start_step')}
                  placeholder="eg. 0"
                  className="pt-2"
                  min={0}
                  required
                />
                {!isLlmModel && (
                  <>
                    {/* internal sampler only; ComfyUI uses its own sampler/scheduler above */}
                    {!(
                      jobConfig.config.process[0].sample.comfy_sample ||
                      jobConfig.config.process[0].sample.comfy_workflow
                    ) && (
                      <SelectInput
                        label="Sampler"
                        className="pt-2"
                        value={jobConfig.config.process[0].sample.sampler}
                        onChange={value => setJobConfig(value, 'config.process[0].sample.sampler')}
                        options={[
                          { value: 'flowmatch', label: 'FlowMatch' },
                          { value: 'ddpm', label: 'DDPM' },
                        ]}
                      />
                    )}
                    <NumberInput
                      label="Guidance Scale"
                      value={jobConfig.config.process[0].sample.guidance_scale}
                      onChange={value => setJobConfig(value, 'config.process[0].sample.guidance_scale')}
                      placeholder="eg. 1.0"
                      className="pt-2"
                      min={0}
                      required
                    />
                    <NumberInput
                      label="Sample Steps"
                      value={jobConfig.config.process[0].sample.sample_steps}
                      onChange={value => setJobConfig(value, 'config.process[0].sample.sample_steps')}
                      placeholder="eg. 1"
                      className="pt-2"
                      min={1}
                      required
                    />
                  </>
                )}
              </div>

              {!isAudioModel && !isLlmModel && (
                <div>
                  {comfySampling && (
                    <>
                      <SelectInput
                        label="Aspect Ratio"
                        value={jobRatio}
                        onChange={value => setJobRatioSize(value, jobSize)}
                        options={ratioOptions}
                      />
                      {jobRatio !== AUTO && (
                        <>
                          <SelectInput
                            label="Size"
                            className="pt-2"
                            value={jobSize}
                            onChange={value => setJobRatioSize(jobRatio, value)}
                            options={sizeOptions}
                          />
                          <p className="pt-1 text-xs text-gray-500">→ {pxText(jobRatio, jobSize)}</p>
                        </>
                      )}
                    </>
                  )}
                  {(!comfySampling || jobRatio === AUTO) && (
                    <>
                      <NumberInput
                        label="Width"
                        className={comfySampling ? 'pt-2' : undefined}
                        value={jobConfig.config.process[0].sample.width}
                        onChange={value => setJobConfig(value, 'config.process[0].sample.width')}
                        placeholder="eg. 1024"
                        min={0}
                        required
                      />
                      <NumberInput
                        label="Height"
                        value={jobConfig.config.process[0].sample.height}
                        onChange={value => setJobConfig(value, 'config.process[0].sample.height')}
                        placeholder="eg. 1024"
                        className="pt-2"
                        min={0}
                        required
                      />
                    </>
                  )}
                  {isVideoModel && (
                    <div>
                      <NumberInput
                        label="Num Frames"
                        value={jobConfig.config.process[0].sample.num_frames}
                        onChange={value => setJobConfig(value, 'config.process[0].sample.num_frames')}
                        placeholder="eg. 0"
                        className="pt-2"
                        min={0}
                        required
                      />
                      <NumberInput
                        label="FPS"
                        value={jobConfig.config.process[0].sample.fps}
                        onChange={value => setJobConfig(value, 'config.process[0].sample.fps')}
                        placeholder="eg. 0"
                        className="pt-2"
                        min={0}
                        required
                      />
                    </div>
                  )}
                </div>
              )}

              {!isLlmModel && (
                <div>
                  <NumberInput
                    label="Seed"
                    value={jobConfig.config.process[0].sample.seed}
                    onChange={value => setJobConfig(value, 'config.process[0].sample.seed')}
                    placeholder="eg. 0"
                    min={0}
                    required
                  />
                  {modelArch?.additionalSections?.includes('sample.duration') && (
                    <NumberInput
                      label="Duration (seconds)"
                      value={jobConfig.config.process[0].sample.duration ?? 120}
                      onChange={value => setJobConfig(value, 'config.process[0].sample.duration')}
                      placeholder="eg. 120"
                      className="pt-2"
                      min={1}
                      required
                    />
                  )}
                  <Checkbox
                    label="Walk Seed"
                    className="pt-4 pl-2"
                    checked={jobConfig.config.process[0].sample.walk_seed}
                    onChange={value => setJobConfig(value, 'config.process[0].sample.walk_seed')}
                  />
                </div>
              )}
              <div>
                <FormGroup label="Advanced Sampling" className="pt-2">
                  <div>
                    <Checkbox
                      label="Skip First Sample"
                      className="pt-4"
                      checked={jobConfig.config.process[0].train.skip_first_sample || false}
                      onChange={value => {
                        setJobConfig(value, 'config.process[0].train.skip_first_sample');
                        // cannot do both, so disable the other
                        if (value) {
                          setJobConfig(false, 'config.process[0].train.force_first_sample');
                        }
                      }}
                    />
                  </div>
                  <div>
                    <Checkbox
                      label="Force First Sample"
                      className="pt-1"
                      checked={jobConfig.config.process[0].train.force_first_sample || false}
                      docKey={'train.force_first_sample'}
                      onChange={value => {
                        setJobConfig(value, 'config.process[0].train.force_first_sample');
                        // cannot do both, so disable the other
                        if (value) {
                          setJobConfig(false, 'config.process[0].train.skip_first_sample');
                        }
                      }}
                    />
                  </div>
                  <div>
                    <Checkbox
                      label="Disable Sampling"
                      className="pt-1"
                      checked={jobConfig.config.process[0].train.disable_sampling || false}
                      onChange={value => {
                        setJobConfig(value, 'config.process[0].train.disable_sampling');
                        // cannot do both, so disable the other
                        if (value) {
                          setJobConfig(false, 'config.process[0].train.force_first_sample');
                        }
                      }}
                    />
                  </div>
                </FormGroup>
              </div>
            </div>
            <div className="pt-2 mb-2 flex items-center justify-between">
              <label className="block text-xs text-gray-300">
                Sample Prompts ({jobConfig.config.process[0].sample.samples.length})
              </label>
              {modelArch?.additionalSections?.includes('ideogram_4_prompt') && (
                <button
                  type="button"
                  disabled={jobConfig.config.process[0].sample.samples.length === 0}
                  onClick={() => {
                    const sampleCfg = jobConfig.config.process[0].sample;
                    const items = sampleCfg.samples
                      .map((s, i) => ({
                        index: i,
                        prompt: s.prompt || '',
                        aspectRatio: toAspectRatio(s.width || sampleCfg.width, s.height || sampleCfg.height),
                      }))
                      .filter(it => it.prompt.trim() !== '');
                    if (items.length === 0) return;
                    openUpsamplePromptsModal(items, (index, newPrompt) => {
                      setJobConfig(newPrompt, `config.process[0].sample.samples[${index}].prompt`);
                    });
                  }}
                  className="px-3 py-1.5 text-sm bg-purple-600 hover:bg-purple-700 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded-md inline-flex items-center gap-2"
                >
                  <Wand2 className="w-4 h-4" />
                  Upsample Prompts
                </button>
              )}
            </div>
            {jobConfig.config.process[0].sample.samples.map((sample, i) => (
              <div key={i} className="rounded-lg pl-4 pr-1 mb-4 bg-gray-950">
                <div className="flex items-center space-x-2">
                  <div className="flex-1">
                    <div className="flex">
                      <div className="flex-1">
                        {modelArch?.sampleTags && taggedSampleArr && modelArchTagSections ? (
                          <>
                            <div className="pt-2 text-xs font-medium text-gray-300">Prompt {i + 1}</div>
                            {modelArchTagSections.map((sampleTagSection, sti) => (
                              <div key={sti} className="grid w-full lg:grid-flow-col lg:auto-cols-fr gap-4 mt-2">
                                {Object.entries(sampleTagSection).map(([tagKey, tag]) => (
                                  <div key={tagKey} className="mb-2">
                                    {tag.type === 'text' && (
                                      <TextInput
                                        label={tag.title}
                                        value={taggedSampleArr[i][tagKey] ?? ''}
                                        onChange={value => {
                                          let taggedSample = { ...taggedSampleArr[i] };
                                          taggedSample[tagKey] = value;
                                          setJobConfig(
                                            objToTags(taggedSample),
                                            `config.process[0].sample.samples[${i}].prompt`,
                                          );
                                        }}
                                        placeholder={`Enter ${tag.title.toLowerCase()}`}
                                      />
                                    )}
                                    {tag.type === 'multiline' && (
                                      <TextAreaInput
                                        label={tag.title}
                                        value={taggedSampleArr[i][tagKey] ?? ''}
                                        onChange={value => {
                                          let taggedSample = { ...taggedSampleArr[i] };
                                          taggedSample[tagKey] = value;
                                          setJobConfig(
                                            objToTags(taggedSample),
                                            `config.process[0].sample.samples[${i}].prompt`,
                                          );
                                        }}
                                        placeholder={`Enter ${tag.title.toLowerCase()}`}
                                      />
                                    )}
                                    {tag.type === 'number' && (
                                      <NumberInput
                                        label={tag.title}
                                        value={taggedSampleArr[i][tagKey] ?? ''}
                                        onChange={value => {
                                          let taggedSample = { ...taggedSampleArr[i] };
                                          taggedSample[tagKey] = value;
                                          setJobConfig(
                                            objToTags(taggedSample),
                                            `config.process[0].sample.samples[${i}].prompt`,
                                          );
                                        }}
                                        placeholder={`Enter ${tag.title.toLowerCase()}`}
                                      />
                                    )}
                                  </div>
                                ))}
                              </div>
                            ))}
                          </>
                        ) : (
                          <>
                            {modelArch?.hasMultiLinePrompts ? (
                              <TextAreaInput
                                label={`Prompt ${i + 1}`}
                                value={sample.prompt}
                                onChange={value => setJobConfig(value, `config.process[0].sample.samples[${i}].prompt`)}
                                placeholder="Enter prompt"
                                required
                                autoGrow
                              />
                            ) : (
                              <TextAreaInput
                                label={`Prompt ${i + 1}`}
                                value={sample.prompt}
                                onChange={value => setJobConfig(value, `config.process[0].sample.samples[${i}].prompt`)}
                                placeholder={isLlmModel ? 'blank = LLM Prompt' : 'Enter prompt'}
                                required={!isLlmModel}
                                rows={1}
                                autoGrow
                                singleLine
                              />
                            )}
                          </>
                        )}

                        {promptBoxFormat && (
                          <div className="mt-2">
                            <button
                              type="button"
                              onClick={() => {
                                const sampleCfg = jobConfig.config.process[0].sample;
                                openPromptBoxEditor({
                                  prompt: sample.prompt || '',
                                  aspectRatio: toAspectRatio(
                                    sample.width || sampleCfg.width,
                                    sample.height || sampleCfg.height,
                                  ),
                                  title: `Prompt #${i + 1}`,
                                  format: promptBoxFormat,
                                  onApply: newPrompt =>
                                    setJobConfig(newPrompt, `config.process[0].sample.samples[${i}].prompt`),
                                });
                              }}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md border border-gray-600 text-gray-300 hover:bg-gray-800 transition-colors"
                            >
                              <SquareDashed className="w-3.5 h-3.5" />
                              Edit caption &amp; boxes
                            </button>
                          </div>
                        )}

                        <div className="grid w-full lg:grid-flow-col lg:auto-cols-fr gap-4 mt-2">
                          {comfySampling && !isAudioModel && !isLlmModel && (
                            <SelectInput
                              label="Ratio"
                              value={sample.aspect_ratio ?? ''}
                              onChange={value => setPromptSize(i, 'aspect_ratio', value)}
                              options={[
                                { value: '', label: `${jobRatio === AUTO ? 'Auto' : jobRatio} (default)` },
                                ...ratioOptions,
                              ]}
                            />
                          )}
                          {comfySampling &&
                            !isAudioModel &&
                            !isLlmModel &&
                            (isRatio(sample.aspect_ratio) || (!sample.aspect_ratio && jobRatio !== AUTO)) && (
                              <SelectInput
                                label="Size"
                                value={sample.size ?? ''}
                                onChange={value => setPromptSize(i, 'size', value)}
                                options={[{ value: '', label: `${jobSize} (default)` }, ...sizeOptions]}
                              />
                            )}
                          {!isAudioModel && !isLlmModel && promptPixels(sample) && (
                            <TextInput
                              label={`Width`}
                              value={sample.width ? `${sample.width}` : ''}
                              onChange={value => {
                                // remove any non-numeric characters
                                value = value.replace(/\D/g, '');
                                if (value === '') {
                                  // remove the key from the config if empty
                                  let newConfig = objectCopy(jobConfig);
                                  if (newConfig.config.process[0].sample.samples[i]) {
                                    delete newConfig.config.process[0].sample.samples[i].width;
                                    setJobConfig(
                                      newConfig.config.process[0].sample.samples,
                                      'config.process[0].sample.samples',
                                    );
                                  }
                                } else {
                                  const intValue = parseInt(value);
                                  if (!isNaN(intValue)) {
                                    setJobConfig(intValue, `config.process[0].sample.samples[${i}].width`);
                                  } else {
                                    console.warn('Invalid width value:', value);
                                  }
                                }
                              }}
                              placeholder={`${jobConfig.config.process[0].sample.width} (default)`}
                            />
                          )}
                          {!isAudioModel && !isLlmModel && promptPixels(sample) && (
                            <TextInput
                              label={`Height`}
                              value={sample.height ? `${sample.height}` : ''}
                              onChange={value => {
                                // remove any non-numeric characters
                                value = value.replace(/\D/g, '');
                                if (value === '') {
                                  // remove the key from the config if empty
                                  let newConfig = objectCopy(jobConfig);
                                  if (newConfig.config.process[0].sample.samples[i]) {
                                    delete newConfig.config.process[0].sample.samples[i].height;
                                    setJobConfig(
                                      newConfig.config.process[0].sample.samples,
                                      'config.process[0].sample.samples',
                                    );
                                  }
                                } else {
                                  const intValue = parseInt(value);
                                  if (!isNaN(intValue)) {
                                    setJobConfig(intValue, `config.process[0].sample.samples[${i}].height`);
                                  } else {
                                    console.warn('Invalid height value:', value);
                                  }
                                }
                              }}
                              placeholder={`${jobConfig.config.process[0].sample.height} (default)`}
                            />
                          )}
                          {!isLlmModel && (
                            <TextInput
                              label={`Seed`}
                              value={sample.seed ? `${sample.seed}` : ''}
                              onChange={value => {
                                // remove any non-numeric characters
                                value = value.replace(/\D/g, '');
                                if (value === '') {
                                  // remove the key from the config if empty
                                  let newConfig = objectCopy(jobConfig);
                                  if (newConfig.config.process[0].sample.samples[i]) {
                                    delete newConfig.config.process[0].sample.samples[i].seed;
                                    setJobConfig(
                                      newConfig.config.process[0].sample.samples,
                                      'config.process[0].sample.samples',
                                    );
                                  }
                                } else {
                                  const intValue = parseInt(value);
                                  if (!isNaN(intValue)) {
                                    setJobConfig(intValue, `config.process[0].sample.samples[${i}].seed`);
                                  } else {
                                    console.warn('Invalid seed value:', value);
                                  }
                                }
                              }}
                              placeholder={`${jobConfig.config.process[0].sample.walk_seed ? jobConfig.config.process[0].sample.seed + i : jobConfig.config.process[0].sample.seed} (default)`}
                            />
                          )}
                          <TextInput
                            label={`LoRA Scale`}
                            value={sample.network_multiplier ? `${sample.network_multiplier}` : ''}
                            onChange={value => {
                              // remove any non-numeric, - or . characters
                              value = value.replace(/[^0-9.-]/g, '');
                              if (value === '') {
                                // remove the key from the config if empty
                                let newConfig = objectCopy(jobConfig);
                                if (newConfig.config.process[0].sample.samples[i]) {
                                  delete newConfig.config.process[0].sample.samples[i].network_multiplier;
                                  setJobConfig(
                                    newConfig.config.process[0].sample.samples,
                                    'config.process[0].sample.samples',
                                  );
                                }
                              } else {
                                // set it as a string
                                setJobConfig(value, `config.process[0].sample.samples[${i}].network_multiplier`);
                                return;
                              }
                            }}
                            placeholder={`1.0 (default)`}
                          />
                        </div>
                        {/* DUAL BUILD: this prompt's own LoRAs, on top of the Sample card's extra LoRAs (ComfyUI only) */}
                        {!!(
                          jobConfig.config.process[0].sample.comfy_sample ||
                          jobConfig.config.process[0].sample.comfy_workflow
                        ) && (
                          <div className="mt-2">
                            {!!sample.extra_loras?.length && (
                              <label className="block text-xs mb-1 text-gray-300">Prompt {i + 1} LoRAs</label>
                            )}
                            <ExtraLorasEditor
                              value={sample.extra_loras}
                              options={comfyLoras}
                              server={jobConfig.config.process[0].sample.comfy_server ?? ''}
                              addLabel={`Add LoRA to prompt ${i + 1}`}
                              className="max-w-2xl"
                              onChange={v => {
                                if (v.length) {
                                  setJobConfig(v, `config.process[0].sample.samples[${i}].extra_loras`);
                                  return;
                                }
                                const newSamples = objectCopy(jobConfig.config.process[0].sample.samples);
                                delete newSamples[i].extra_loras;
                                setJobConfig(newSamples, 'config.process[0].sample.samples');
                              }}
                            />
                          </div>
                        )}
                      </div>
                      {modelArch?.additionalSections?.includes('datasets.multi_control_paths') && (
                        <FormGroup label="Control Images" className="pt-2 ml-4">
                          <div className="grid grid-cols-1 md:grid-cols-3 gap-2 mt-2 mt-2">
                            {['ctrl_img_1', 'ctrl_img_2', 'ctrl_img_3'].map((ctrlKey, ctrl_idx) => (
                              <SampleControlImage
                                key={ctrlKey}
                                instruction={`Add Control Image ${ctrl_idx + 1}`}
                                className=""
                                src={sample[ctrlKey as keyof typeof sample] as string}
                                onNewImageSelected={imagePath => {
                                  if (!imagePath) {
                                    let newSamples = objectCopy(jobConfig.config.process[0].sample.samples);
                                    delete newSamples[i][ctrlKey as keyof typeof sample];
                                    setJobConfig(newSamples, 'config.process[0].sample.samples');
                                  } else {
                                    setJobConfig(imagePath, `config.process[0].sample.samples[${i}].${ctrlKey}`);
                                  }
                                }}
                              />
                            ))}
                          </div>
                        </FormGroup>
                      )}
                      {modelArch?.additionalSections?.includes('sample.ctrl_img') && (
                        <SampleControlImage
                          className="mt-6 ml-4"
                          instruction={isLlmModel ? 'Add Media' : undefined}
                          allowAudio={isLlmModel}
                          src={sample.ctrl_img}
                          onNewImageSelected={imagePath => {
                            if (!imagePath) {
                              let newSamples = objectCopy(jobConfig.config.process[0].sample.samples);
                              delete newSamples[i].ctrl_img;
                              setJobConfig(newSamples, 'config.process[0].sample.samples');
                            } else {
                              setJobConfig(imagePath, `config.process[0].sample.samples[${i}].ctrl_img`);
                            }
                          }}
                        />
                      )}
                    </div>
                    <div className="pb-4"></div>
                  </div>
                  <div>
                    <button
                      type="button"
                      onClick={() =>
                        setJobConfig(
                          jobConfig.config.process[0].sample.samples.filter((_, index) => index !== i),
                          'config.process[0].sample.samples',
                        )
                      }
                      className="rounded-full p-1 text-sm"
                    >
                      <X />
                    </button>
                  </div>
                </div>
              </div>
            ))}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() =>
                  setJobConfig(
                    [...jobConfig.config.process[0].sample.samples, { prompt: '' }],
                    'config.process[0].sample.samples',
                  )
                }
                className="flex-1 px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded-lg transition-colors"
              >
                Add Prompt
              </button>
              <button
                type="button"
                onClick={() => {
                  const samples = jobConfig.config.process[0].sample.samples;
                  openPromptLibrary(
                    texts =>
                      setJobConfig(
                        [...samples.filter(s => (s.prompt || '').trim() !== ''), ...texts.map(prompt => ({ prompt }))],
                        'config.process[0].sample.samples',
                      ),
                    samples.map(s => s.prompt || ''),
                  );
                }}
                className="px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded-lg transition-colors"
              >
                ★ Insert from library
              </button>
            </div>
          </Card>
        </div>

        {status === 'success' && <p className="text-green-500 text-center">Training saved successfully!</p>}
        {status === 'error' && <p className="text-red-500 text-center">Error saving training. Please try again.</p>}
      </form>
      <AddSingleImageModal />
    </>
  );
}
