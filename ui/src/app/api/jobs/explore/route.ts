import { NextRequest, NextResponse } from 'next/server';
import path from 'path';
import fs from 'fs';
import prisma from '@/server/prisma';
import { getTrainingFolder } from '@/server/settings';
import { jobOutputFolder, jobRootOf } from '@/server/jobFolders';
import { thumbnailPromptOf } from '@/server/thumbnails';

// DUAL BUILD: what the Jobs explorer shows beside each training that only its folder knows:
// its group (the folder it saves in, relative to the Training Folder), its LoRAs (count, size,
// first and newest file time), whether it has samples, and its cover image for the grid view.
export type JobFileInfo = {
  group: string; // 'Krea2/Lexi'; '' = straight in the Training Folder; an outside folder = its full path
  folderExists: boolean;
  loras: number;
  size: number;
  firstLora: number | null;
  lastLora: number | null;
  ckptSize: number | null; // one LoRA's size (the newest checkpoint)
  hasSamples: boolean;
  cover: string | null; // the grid view's image: the picked cover sample, else the default one
  coverPicked: boolean; // the job has a cover of its own (aitk_cover)
};

const SAMPLE = /^(\d+)__(\d+)_(\d+)\.(png|jpe?g|webp)$/i;

// The cover is a sample slot { step, idx } (aitk_cover), never a file name: a regenerated sample
// gets a new file name, and the cover follows it. No cover picked (or its slot has no image any
// more): the thumbnail prompt's sample at the newest trained step, else the newest step's first.
function coverOf(job: { job_config: string }, folder: string, names: string[]) {
  const newest = new Map<string, { ts: number; name: string }>();
  const steps = new Set<number>();
  for (const n of names) {
    const m = n.match(SAMPLE);
    if (!m) continue;
    const ts = parseInt(m[1], 10);
    const step = parseInt(m[2], 10);
    const k = `${step}:${parseInt(m[3], 10)}`;
    steps.add(step);
    if (!newest.has(k) || newest.get(k)!.ts < ts) newest.set(k, { ts, name: n });
  }
  const at = (step: number, idx: number) => {
    const hit = newest.get(`${step}:${idx}`);
    return hit ? path.join(folder, hit.name) : null;
  };
  let picked: any = null;
  try {
    picked = JSON.parse(job.job_config)?.aitk_cover ?? null;
  } catch {}
  if (picked && Number.isInteger(picked.step) && Number.isInteger(picked.idx)) {
    const p = at(picked.step, picked.idx);
    if (p) return { cover: p, coverPicked: true };
  }
  const sorted = Array.from(steps).sort((a, b) => b - a);
  const thumb = thumbnailPromptOf(job);
  for (const step of sorted.filter(s => s > 0)) {
    const p = at(step, thumb);
    if (p) return { cover: p, coverPicked: false };
  }
  if (!sorted.length) return { cover: null, coverPicked: false };
  const first = Array.from(newest.keys())
    .map(k => k.split(':').map(Number))
    .filter(([s]) => s === sorted[0])
    .sort((a, b) => a[1] - b[1])[0];
  return { cover: at(first[0], first[1]), coverPicked: false };
}
let cache: { at: number; data: Record<string, JobFileInfo> } | null = null;

async function infoOf(job: { name: string; job_config: string }, trainingFolder: string): Promise<JobFileInfo> {
  const root = await jobRootOf(job);
  const rel = path.relative(trainingFolder, root);
  const group = !rel ? '' : rel.startsWith('..') || path.isAbsolute(rel) ? root : rel.split(path.sep).join('/');
  const folder = await jobOutputFolder(job);
  const out: JobFileInfo = {
    group,
    folderExists: false,
    loras: 0,
    size: 0,
    firstLora: null,
    lastLora: null,
    ckptSize: null,
    hasSamples: false,
    cover: null,
    coverPicked: false,
  };
  let newest = -1;
  const names = await fs.promises.readdir(folder).catch(() => null);
  if (!names) return out;
  out.folderExists = true;
  await Promise.all(
    names
      .filter(n => n.toLowerCase().endsWith('.safetensors'))
      .map(async n => {
        const st = await fs.promises.stat(path.join(folder, n)).catch(() => null);
        if (!st) return;
        out.loras += 1;
        out.size += st.size;
        out.firstLora = out.firstLora === null ? st.mtimeMs : Math.min(out.firstLora, st.mtimeMs);
        out.lastLora = out.lastLora === null ? st.mtimeMs : Math.max(out.lastLora, st.mtimeMs);
        if (st.mtimeMs > newest) {
          newest = st.mtimeMs;
          out.ckptSize = st.size;
        }
      }),
  );
  const samplesFolder = path.join(folder, 'config', 'samples');
  const samples = await fs.promises.readdir(samplesFolder).catch(() => [] as string[]);
  out.hasSamples = samples.some(n => SAMPLE.test(n));
  Object.assign(out, coverOf(job, samplesFolder, samples));
  return out;
}

// ?fresh=1 skips the cache (after a rescan moved jobs)
export async function GET(request: NextRequest) {
  const fresh = request.nextUrl.searchParams.get('fresh') === '1';
  if (!fresh && cache && Date.now() - cache.at < 15000) return NextResponse.json({ jobs: cache.data });
  const trainingFolder = await getTrainingFolder();
  const jobs = await prisma.job.findMany({
    where: { job_type: 'train' },
    select: { id: true, name: true, job_config: true },
  });
  const data: Record<string, JobFileInfo> = {};
  await Promise.all(jobs.map(async j => (data[j.id] = await infoOf(j, trainingFolder))));
  cache = { at: Date.now(), data };
  return NextResponse.json({ jobs: data });
}
