// DUAL BUILD — training samples via ComfyUI.
// Drive the user's ComfyUI with an API-format workflow: swap in a checkpoint's LoRA (or none,
// for the baseline), each sample prompt and the job's Sample card settings, then
// save the images into the job's samples/ folder with aitk's naming so the training UI shows
// them. Used by the trainer at sample points and by Compare to fill in missing steps.
import fs from 'fs';
import path from 'path';
import type { Job } from '@prisma/client';
import prisma from '@/server/prisma';
import { jobMetaFolder } from '@/server/jobFolders';
import {
  analyzeWorkflow,
  buildPrompt,
  comfyErrorText,
  comfyFetch,
  comfyJson,
  getComfyUrl,
  comfyServerUrl,
  serverLabel,
  jobFolder,
  loadWorkflow,
  pointSaveAt,
  scanFolder,
  tiedWorkflow,
  withComfyUrl,
  workflowValues,
  checkpointStep,
} from '@/server/compare';
import { DEFAULT_COMPARE_SETTINGS, activeExtraLoras, type ExtraLora } from '@/utils/compare';
import { AUTO, DEFAULT_SIZE, isRatio, isSize, resolveSize } from '@/utils/aspectSize';
import { jobSamples } from '@/server/jobSamples';
import { refreshThumbnailsSoon } from '@/server/thumbnails';
import { LIVE_CLIENT_ID, LIVE_EXTRA_DATA, dropLive, ensureLive, releaseLive } from '@/server/comfyLive';

export class SampleError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

// ---------- samples sent to ComfyUI (Sample Queue page) ----------
//
// Every prompt aitk hands ComfyUI (the trainer's sample points and the regen queue alike) is
// listed here until its image lands, it fails, or it is cancelled, with the ComfyUI it went to,
// so the Sample Queue page can show it and cancel that one prompt. In memory: a restart of aitk
// forgets them (ComfyUI still renders what it holds).
export type InflightSample = {
  comfyId: string;
  jobId: string;
  jobName: string;
  step: number;
  idx: number;
  server: string; // the ComfyUI it was sent to
  source: 'trainer' | 'regen';
  at: number; // sent, ms
};
const gs = globalThis as any; // on globalThis so every route bundle sees the same lists
const inflight: Map<string, InflightSample> = (gs.__aitkInflightSamples ??= new Map());
const cancelledIds: Set<string> = (gs.__aitkCancelledSamples ??= new Set());

export const inflightSamples = () => Array.from(inflight.values());

// Cancel one sent prompt: drop it from ComfyUI's queue, or stop it if it's the one rendering
// (only when it is ours; never someone else's render). Its batch then lets it go quietly.
export async function cancelSample(comfyId: string): Promise<boolean> {
  const it = inflight.get(comfyId);
  if (!it) return false;
  cancelledIds.add(comfyId);
  // a regen slot leaves its step's batch too, so neither page still shows it as on its way
  const rq = (gs.__aitkRegenQueues as Map<string, RegenState> | undefined)?.get(it.jobId)?.current;
  if (it.source === 'regen' && rq && rq.step === it.step) rq.indices = rq.indices.filter(i => i !== it.idx);
  const post = (pathname: string, body: any) =>
    comfyFetch(pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  await withComfyUrl(it.server, async () => {
    const q = await comfyJson('/queue').catch(() => null);
    const running = (q?.queue_running ?? []).some((e: any) => e?.[1] === comfyId);
    if (running) await post('/interrupt', { prompt_id: comfyId });
    else await post('/queue', { delete: [comfyId] });
  }).catch(() => {});
  return true;
}

const procOf = (job: Job): any => {
  try {
    return JSON.parse(job.job_config)?.config?.process?.[0] ?? {};
  } catch {
    return {};
  }
};

// the training UI reads samples from <training folder>/<job>/samples
export const samplesFolderOf = async (job: Job) => path.join(await jobMetaFolder(job), 'samples');

// The ComfyUI this job's training samples render on (Sample card → ComfyUI: default, or the
// exact address picked). No fallback: one that isn't in Settings any more is an error.
export async function jobComfyUrl(job: Job): Promise<string> {
  try {
    return await comfyServerUrl(procOf(job)?.sample?.comfy_server);
  } catch (e: any) {
    throw new SampleError(e?.message ?? String(e));
  }
}

// The sample workflow is the one tied to the ComfyUI rendering (Settings), nothing else: no
// per-job pick, no borrowing another ComfyUI's. Missing = an error that says which ComfyUI.
async function loadSampleWorkflow(): Promise<{ workflow: string; api: any }> {
  const workflow = await tiedWorkflow();
  if (!workflow) {
    const name = (await serverLabel(await getComfyUrl())) ?? 'this ComfyUI';
    throw new SampleError(`No sample workflow set for ${name} (Settings).`);
  }
  try {
    return { workflow, api: await loadWorkflow(workflow) };
  } catch (e: any) {
    throw new SampleError(`Workflow "${workflow}": ${e?.message ?? e}`);
  }
}

// [trigger]/[name] become the trigger word, as the internal sampler does
export function jobSamplePrompts(job: Job): string[] {
  const proc = procOf(job);
  const trigger: string = proc?.trigger_word ?? '';
  return (proc?.sample?.samples ?? [])
    .map((x: any) => x?.prompt)
    .filter((p: any) => typeof p === 'string' && p.trim())
    .map((p: string) => p.replace(/\[(trigger|name)\]/g, trigger));
}

// The job's Sample card drives ComfyUI: size/steps/guidance/seed/neg from the card itself,
// model/TE/VAE/sampler/scheduler/strength from its ComfyUI section. Blank = workflow's own.
function jobComfySettings(job: Job): Record<string, any> {
  const sample = procOf(job)?.sample ?? {};
  const c = sample.comfy ?? {};
  const out: Record<string, any> = {};
  const num = (v: any) => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? undefined : Number(v));
  const set = (k: string, v: any) => {
    if (v !== undefined && v !== null && v !== '') out[k] = v;
  };
  set('width', num(sample.width) || undefined);
  set('height', num(sample.height) || undefined);
  // the job decides the size: its ratio + size, or 'auto' = its width × height (never the workflow's own)
  out.aspectRatio = isRatio(sample.aspect_ratio) ? sample.aspect_ratio : AUTO;
  out.sizePreset = isSize(sample.size) ? sample.size : DEFAULT_SIZE;
  set('steps', num(sample.sample_steps) || undefined);
  set('cfg', num(sample.guidance_scale));
  set('seed', num(sample.seed));
  set('neg', typeof sample.neg === 'string' && sample.neg.trim() ? sample.neg : undefined);
  for (const k of ['model', 'te', 'vae', 'sampler', 'scheduler']) set(k, typeof c[k] === 'string' ? c[k] : undefined);
  set('strength', num(c.strength));
  const extras = activeExtraLoras(c.extra_loras);
  if (extras.length) out.extraLoras = extras;
  return out;
}

// A prompt's own LoRAs ride along with the job's extra LoRAs; one in both lists takes the
// prompt's strength.
function withPromptLoras(job: ExtraLora[] | undefined, prompt: any): ExtraLora[] | undefined {
  const own = activeExtraLoras(prompt);
  if (!own.length) return job;
  const names = new Set(own.map(l => l.name));
  return [...(job ?? []).filter(l => !names.has(l.name)), ...own];
}

// dual build: a checkpoint's step comes from inside it (names are _01, _02 …)
const stepFromCheckpoint = async (file: string): Promise<number> => (await checkpointStep(file)) ?? 0;

async function latestCheckpoint(folder: string): Promise<string | null> {
  const entries = await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  const safes = entries.filter(e => e.isFile() && e.name.endsWith('.safetensors')).map(e => path.join(folder, e.name));
  if (!safes.length) return null;
  const stats = await Promise.all(safes.map(async f => ({ f, t: (await fs.promises.stat(f)).mtimeMs })));
  stats.sort((a, b) => b.t - a.t);
  return stats[0].f;
}

// Can a sample run right now on the ComfyUI in scope? Reachable + its workflow loads and analyzes.
export async function checkSampleReady() {
  const url = await getComfyUrl();
  try {
    await comfyJson('/system_stats', { timeoutMs: 4000 });
  } catch {
    throw new SampleError(`${(await serverLabel(url)) ?? 'ComfyUI'} not reachable at ${url}`, 503);
  }
  const { workflow, api } = await loadSampleWorkflow();
  try {
    await analyzeWorkflow(api);
  } catch (e: any) {
    throw new SampleError(`Workflow "${workflow}": ${e?.message ?? e}`);
  }
  return { workflow };
}

export interface RenderOpts {
  checkpoint?: string | null; // a LoRA file; omitted = newest checkpoint, else base model
  base?: boolean; // force the base model (no LoRA)
  step?: number;
  prompts?: string[];
  strength?: number;
  seed?: number;
  timeoutMin?: number;
  indices?: number[]; // render only these prompt slots (default: all)
  onSaved?: (idx: number, file: string) => void | Promise<void>; // each image as it lands
  source?: 'trainer' | 'regen'; // who asked, for the Sample Queue page (default trainer)
}

export async function renderTrainingSamples(job: Job, opts: RenderOpts) {
  const samplesFolder = await samplesFolderOf(job);

  // The trainer sends the checkpoint it just saved at this step. Without one, use the newest
  // checkpoint labeled with that checkpoint's own step; with none at all (baseline before the
  // first save) render the base model with no LoRA.
  let checkpoint: string | null = null;
  let step = Number(opts.step) || 0;
  if (opts.checkpoint) {
    checkpoint = opts.checkpoint;
    step = step || (await stepFromCheckpoint(opts.checkpoint));
  } else if (!opts.base) {
    checkpoint = await latestCheckpoint(await jobFolder(job));
    if (checkpoint) step = (await stepFromCheckpoint(checkpoint)) || step;
  }

  const trigger: string = procOf(job)?.trigger_word ?? '';
  const prompts = (opts.prompts?.length ? opts.prompts : jobSamplePrompts(job)).map(p =>
    p.replace(/\[(trigger|name)\]/g, trigger),
  );
  if (!prompts.length) throw new SampleError('No prompts to sample');

  let api: any, map: any, s: any;
  try {
    let workflow: string;
    ({ workflow, api } = await loadSampleWorkflow());
    map = await analyzeWorkflow(api);
    const wv = await workflowValues(api, map); // the workflow's own values fill anything the job leaves blank
    s = { ...DEFAULT_COMPARE_SETTINGS, ...wv, ...jobComfySettings(job), workflow };
    if (opts.strength != null) s.strength = Number(opts.strength);
    if (opts.seed != null) s.seed = Number(opts.seed);
  } catch (e: any) {
    throw new SampleError(`Workflow error: ${e?.message ?? e}`);
  }

  // per-prompt overrides from the job's sample list, and walk seed, as the internal sampler does
  const sample = procOf(job)?.sample ?? {};
  const items: any[] = sample.samples ?? [];
  const cellSettings = (i: number) => {
    const it = items[i] ?? {};
    const seed = it.seed ?? s.seed;
    // a prompt's own ratio / size (blank = the job's); its width × height only count on 'auto'
    const aspectRatio = isRatio(it.aspect_ratio) || it.aspect_ratio === AUTO ? it.aspect_ratio : s.aspectRatio;
    const sizePreset = isSize(it.size) ? it.size : s.sizePreset;
    const px = resolveSize(aspectRatio, sizePreset, it.width || s.width, it.height || s.height);
    return {
      ...s,
      seed: opts.seed == null && sample.walk_seed ? Number(seed) + i : Number(seed),
      aspectRatio,
      sizePreset,
      width: px.width,
      height: px.height,
      steps: it.sample_steps || s.steps,
      cfg: it.guidance_scale ?? s.cfg,
      neg: it.neg || s.neg,
      extraLoras: withPromptLoras(s.extraLoras, it.extra_loras),
    };
  };

  // submit one job per prompt (slot numbers stay the prompt's own, so seed/size/name match a full batch)
  const order = opts.indices?.length
    ? Array.from(new Set(opts.indices)).filter(i => Number.isInteger(i) && i >= 0 && i < prompts.length)
    : prompts.map((_, i) => i);
  if (!order.length) throw new SampleError('No prompt for that sample slot (were prompts removed?)');
  await fs.promises.mkdir(samplesFolder, { recursive: true });
  const stepTag = String(step).padStart(9, '0');
  // name by submission time + prompt index (not download time) to keep prompt order in the batch
  const batchTs = Date.now();
  // file: where a "Save for BasementUI" saver writes the image itself (null = download it after)
  const submitted: { idx: number; comfyId: string; file: string | null }[] = [];
  const errors: string[] = [];
  const server = await getComfyUrl();
  // live previews: listen before queuing so the first frames aren't missed (renders fine without)
  await ensureLive(server, () => inflightSamples().some(s => s.server === server));
  for (const i of order) {
    try {
      const prompt = await buildPrompt(api, map, { loraPath: checkpoint, prompt: prompts[i] }, cellSettings(i));
      const name = `${batchTs + i}__${stepTag}_${i}`;
      const direct = pointSaveAt(prompt, path.dirname(samplesFolder), path.basename(samplesFolder), name);
      const file = direct ? path.join(samplesFolder, `${name}.webp`) : null;
      const res = await comfyFetch('/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, client_id: LIVE_CLIENT_ID, extra_data: LIVE_EXTRA_DATA }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j?.prompt_id) throw new Error(comfyErrorText(j) || `/prompt HTTP ${res.status}`);
      submitted.push({ idx: i, comfyId: j.prompt_id, file });
      inflight.set(j.prompt_id, {
        comfyId: j.prompt_id,
        jobId: job.id,
        jobName: job.name,
        step,
        idx: i,
        server,
        source: opts.source ?? 'trainer',
        at: Date.now(),
      });
    } catch (e: any) {
      errors.push(`prompt ${i}: ${e?.message ?? e}`);
    }
  }
  if (!submitted.length) throw new SampleError(`ComfyUI rejected all prompts: ${errors.join('; ')}`, 502);

  const saved: string[] = [];
  const remaining = new Map(submitted.map(x => [x.comfyId, x]));
  let cancelled = 0;
  // a prompt leaves the batch (and the Sample Queue page) once it landed, failed or was cancelled
  const drop = (comfyId: string) => {
    remaining.delete(comfyId);
    inflight.delete(comfyId);
    cancelledIds.delete(comfyId);
    dropLive(comfyId);
  };
  // cancelled on the Sample Queue page and gone from ComfyUI without an image: not an error
  const dropIfCancelled = (comfyId: string) => {
    if (!cancelledIds.has(comfyId)) return false;
    drop(comfyId);
    cancelled++;
    return true;
  };
  const landed = async (comfyId: string, idx: number, file: string) => {
    saved.push(file);
    drop(comfyId);
    await opts.onSaved?.(idx, file);
    refreshThumbnailsSoon(job, idx);
  };
  try {
    if (submitted.some(x => x.file)) {
      // ComfyUI writes the files itself: wait as long as it still holds the job (no download, and
      // if aitk restarts meanwhile the images still land), giving up only when ComfyUI drops it,
      // reports an error, or stays unreachable.
      const capMs = Date.now() + 1000 * 60 * 60 * 6;
      const lastSize = new Map<string, number>();
      let unreachableSince = 0;
      while (remaining.size && Date.now() < capMs) {
        // queue first, then the files: a job gone from the queue has finished writing its file
        let queued: Set<string> | null = null;
        try {
          const q = await comfyJson('/queue');
          queued = new Set([...(q?.queue_running ?? []), ...(q?.queue_pending ?? [])].map((e: any) => e?.[1]));
          unreachableSince = 0;
        } catch {
          unreachableSince ||= Date.now();
          if (Date.now() - unreachableSince > 1000 * 60 * 10) {
            for (const [comfyId, { idx }] of Array.from(remaining)) {
              if (!dropIfCancelled(comfyId)) errors.push(`job ${idx}: ComfyUI unreachable for 10 min`);
              drop(comfyId);
            }
            break;
          }
        }
        for (const [comfyId, { idx, file }] of Array.from(remaining)) {
          try {
            if (!file) {
              errors.push(`job ${idx}: no Save for BasementUI node to write the image`);
              drop(comfyId);
              continue;
            }
            const st = await fs.promises.stat(file).catch(() => null);
            const inQueue = !queued || queued.has(comfyId);
            if (st && st.size > 0) {
              // done once ComfyUI let go of the job, or the file stopped growing
              if (!inQueue || lastSize.get(comfyId) === st.size) await landed(comfyId, idx, file);
              else lastSize.set(comfyId, st.size);
              continue;
            }
            if (inQueue) continue; // still queued / rendering, or ComfyUI briefly unreachable
            if (dropIfCancelled(comfyId)) continue;
            const h = (await comfyJson(`/history/${comfyId}`))?.[comfyId];
            const err = (h?.status?.messages ?? []).find((m: any) => m?.[0] === 'execution_error')?.[1];
            errors.push(
              `job ${idx}: ` +
                (err
                  ? `ComfyUI error in ${err.node_type ?? 'a node'}: ${err.exception_message ?? ''}`.trim()
                  : h
                    ? `ComfyUI finished but wrote no ${path.basename(file)}`
                    : 'ComfyUI dropped the job (restarted?)'),
            );
            drop(comfyId);
          } catch (e: any) {
            errors.push(`job ${idx}: ${e?.message ?? e}`);
            drop(comfyId);
          }
        }
        if (remaining.size) await new Promise(res => setTimeout(res, 2000));
      }
      return {
        ok: saved.length > 0,
        checkpoint,
        step,
        saved,
        pending: remaining.size,
        cancelled: cancelled || undefined,
        errors: errors.length ? errors : undefined,
      };
    }

    // no direct saver in the workflow: poll for completion + pull the images into samples/ (bounded)
    const deadlineMs = Date.now() + 1000 * 60 * Math.min(20, Number(opts.timeoutMin) || 10);
    while (remaining.size && Date.now() < deadlineMs) {
      for (const [comfyId, { idx }] of Array.from(remaining)) {
        try {
          const h = (await comfyJson(`/history/${comfyId}`))?.[comfyId];
          // cancelled: deleted from the queue (never gets a history) or stopped mid-render
          if ((!h || h.status?.status_str === 'error') && dropIfCancelled(comfyId)) continue;
          if (!h) continue; // still queued or running
          if (h.status?.status_str === 'error') {
            errors.push(`job ${idx}: ComfyUI reported an error`);
            drop(comfyId);
            continue;
          }
          const images = Object.values<any>(h.outputs ?? {}).flatMap(o => o?.images ?? []);
          const pick = images.find(im => im.type === 'output') ?? images[0];
          if (!pick) {
            if (h.status?.completed) drop(comfyId);
            continue;
          }
          const qs = new URLSearchParams({
            filename: pick.filename,
            subfolder: pick.subfolder ?? '',
            type: pick.type ?? 'output',
          });
          const r = await comfyFetch(`/view?${qs}`, { timeoutMs: 60000 });
          if (!r.ok) throw new Error(`/view HTTP ${r.status}`);
          const ext = path.extname(pick.filename) || '.png';
          const file = path.join(samplesFolder, `${batchTs + idx}__${stepTag}_${idx}${ext}`);
          await fs.promises.writeFile(file, Buffer.from(await r.arrayBuffer()));
          await landed(comfyId, idx, file);
        } catch (e: any) {
          errors.push(`job ${idx}: ${e?.message ?? e}`);
          drop(comfyId);
        }
      }
      if (remaining.size) await new Promise(res => setTimeout(res, 2000));
    }

    return {
      ok: saved.length > 0,
      checkpoint,
      step,
      saved,
      pending: remaining.size,
      cancelled: cancelled || undefined,
      errors: errors.length ? errors : undefined,
    };
  } finally {
    // whatever is left (timed out, the call failed) leaves the Sample Queue page with the batch
    for (const { comfyId } of submitted) {
      inflight.delete(comfyId);
      cancelledIds.delete(comfyId);
      dropLive(comfyId);
    }
    releaseLive();
  }
}

// ---------- regen queue (sample grid / viewer → Regenerate, Compare → Fill) ----------
//
// One queue per job, worked in the background (it keeps going when the page closes). Items are
// single sample slots { step, idx }; a slot already queued or rendering is not added twice, and
// the slots of one step render together against the checkpoint saved at that step, with the
// job's current prompts and Sample card settings. Each new image replaces the old image(s) of
// its own slot as soon as it is saved, so nothing else for that step is touched.

export type RegenItem = { step: number; idx: number };
// server: the ComfyUI to render on (null = the main one, Settings → ComfyUI Address)
type RegenState = {
  pending: (RegenItem & { server?: string | null })[];
  current: { step: number; indices: number[]; done: number[]; server: string | null } | null;
  errors: string[];
  version: number; // bumps on every saved image, so pages know to reload the grid
  running: boolean;
};

// on globalThis so every route bundle sees the same queues
const g = globalThis as any;
const regenQueues: Map<string, RegenState> = (g.__aitkRegenQueues ??= new Map());
const regenState = (jobId: string): RegenState => {
  let q = regenQueues.get(jobId);
  if (!q) regenQueues.set(jobId, (q = { pending: [], current: null, errors: [], version: 0, running: false }));
  return q;
};

const SAMPLE_FILE_RE = /__(\d+)_(\d+)\.[a-z0-9]+$/i;
const slotKey = (step: number, idx: number) => `${step}:${idx}`;

export function regenStatus(jobId: string) {
  const q = regenState(jobId);
  return {
    running: q.running,
    current: q.current,
    pending: q.pending.map(({ step, idx }) => ({ step, idx })),
    errors: q.errors,
    version: q.version,
  };
}

export const isBackfilling = (jobId: string) => {
  const q = regenQueues.get(jobId);
  return !!q && (q.running || q.pending.length > 0);
};

export function enqueueRegen(job: Job, items: RegenItem[], server?: string | null) {
  const q = regenState(job.id);
  const busy = new Set(q.pending.map(p => slotKey(p.step, p.idx)));
  for (const i of q.current?.indices ?? []) if (!q.current!.done.includes(i)) busy.add(slotKey(q.current!.step, i));
  let added = 0;
  for (const it of items) {
    if (!Number.isInteger(it.step) || it.step < 0 || !Number.isInteger(it.idx) || it.idx < 0) continue;
    const k = slotKey(it.step, it.idx);
    if (busy.has(k)) continue;
    busy.add(k);
    q.pending.push({ step: it.step, idx: it.idx, server: server ?? null });
    added++;
  }
  if (added) void runRegenQueue(job.id);
  return added;
}

export function clearRegenQueue(jobId: string) {
  const q = regenState(jobId);
  const n = q.pending.length;
  q.pending = [];
  q.errors = [];
  return n;
}

// drop these slots from the job's queue before they are sent (a slot already sent to ComfyUI is
// cancelled with cancelSample instead)
export function cancelRegenItems(jobId: string, items: RegenItem[]) {
  const q = regenState(jobId);
  const drop = new Set(items.map(i => slotKey(i.step, i.idx)));
  const before = q.pending.length;
  q.pending = q.pending.filter(p => !drop.has(slotKey(p.step, p.idx)));
  return before - q.pending.length;
}

// every job's regen queue that has anything in it (Sample Queue page)
export function allRegenQueues() {
  return Array.from(regenQueues.entries())
    .filter(([, q]) => q.running || q.pending.length || q.errors.length)
    .map(([jobId, q]) => ({
      jobId,
      pending: q.pending.map(({ step, idx, server }) => ({ step, idx, server: server ?? null })),
      current: q.current,
      errors: q.errors,
    }));
}

export function clearRegenErrors(jobId: string) {
  regenState(jobId).errors = [];
}

async function runRegenQueue(jobId: string) {
  const q = regenState(jobId);
  if (q.running) return;
  q.running = true;
  try {
    while (q.pending.length) {
      const { step, server = null } = q.pending[0];
      const batch = q.pending.filter(p => p.step === step && (p.server ?? null) === server);
      q.pending = q.pending.filter(p => !batch.includes(p));
      const indices = Array.from(new Set(batch.map(p => p.idx))).sort((a, b) => a - b);
      q.current = { step, indices, done: [], server };
      try {
        // re-read the job so prompt / setting edits made since queueing are used
        const job = await prisma.job.findUnique({ where: { id: jobId } });
        if (!job) throw new Error('job was deleted');
        const result = await withComfyUrl(server, () =>
          renderSlots(job, step, indices, idx => {
            q.current?.done.push(idx);
            q.version++;
          }),
        );
        for (const e of result.errors ?? []) q.errors.push(`step ${step.toLocaleString()}: ${e}`);
      } catch (e: any) {
        q.errors.push(`step ${step.toLocaleString()}: ${e?.message ?? e}`);
      }
      q.errors = q.errors.slice(-10);
      q.current = null;
    }
  } finally {
    q.running = false;
    q.current = null;
  }
}

// render the given slots of one step; each saved image replaces its slot's older file(s)
async function renderSlots(job: Job, step: number, indices: number[], onSlotDone: (idx: number) => void) {
  const { files } = await scanFolder(await jobFolder(job)).catch(() => ({ files: [] as any[] }));
  const hit = files.find(f => f.step === step);
  if (!hit && step !== 0)
    throw new SampleError(`No checkpoint for step ${step.toLocaleString()} (was it deleted?)`, 404);
  const samplesFolder = await samplesFolderOf(job);
  return renderTrainingSamples(job, {
    checkpoint: hit?.path ?? null,
    base: !hit,
    step,
    indices,
    source: 'regen',
    onSaved: async (idx, file) => {
      const names = await fs.promises.readdir(samplesFolder).catch(() => [] as string[]);
      const old = names.filter(n => {
        const m = n.match(SAMPLE_FILE_RE);
        return m && parseInt(m[1], 10) === step && parseInt(m[2], 10) === idx && path.join(samplesFolder, n) !== file;
      });
      await Promise.all(old.map(n => fs.promises.rm(path.join(samplesFolder, n), { force: true })));
      onSlotDone(idx);
    },
  });
}

// Every sample slot that should have an image but doesn't: each prompt at each checkpoint still
// on disk. The step-0 baseline is never counted as missing (it's optional). While the job is
// running, its newest checkpoint is left out (the trainer's own sample for it is on the way),
// unless the job defers its samples (Sample card → "Sample later"), where nothing is coming.
export async function missingSamples(job: Job) {
  const count = jobSamplePrompts(job).length;
  const { files } = await scanFolder(await jobFolder(job)).catch(() => ({ files: [] as any[] }));
  const steps: number[] = files.filter(f => f.step !== null && f.step !== 0).map(f => f.step as number);
  const deferred = !!procOf(job)?.sample?.defer_samples;
  if (job.status === 'running' && !deferred && steps.length) steps.splice(steps.indexOf(Math.max(...steps)), 1);

  const have = new Set((await jobSamples(job)).map(s => slotKey(s.step, s.idx)));
  const missing: RegenItem[] = [];
  for (const step of steps)
    for (let idx = 0; idx < count; idx++) if (!have.has(slotKey(step, idx))) missing.push({ step, idx });
  return {
    missing,
    checkpointSteps: files.filter(f => f.step !== null).map(f => f.step as number),
    promptCount: count,
  };
}
