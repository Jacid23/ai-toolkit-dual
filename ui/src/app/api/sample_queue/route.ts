import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/server/prisma';
import {
  allRegenQueues,
  cancelRegenItems,
  cancelSample,
  clearRegenErrors,
  clearRegenQueue,
  inflightSamples,
  jobSamplePrompts,
  RegenItem,
} from '@/server/comfySamples';
import { comfyJson, getMainComfyUrl, serverLabel, withComfyUrl } from '@/server/compare';
import { liveFrame } from '@/server/comfyLive';

// DUAL BUILD: the Sample Queue page. Every training sample still to come, across all jobs:
// the regen queues' slots not yet sent ("waiting"), and every prompt aitk sent to a ComfyUI
// (trainer sample points and regen alike) with its place there ("queued" / "rendering").
// GET → { jobs, count }; GET ?count=1 → { count } only (the sidebar badge, no ComfyUI calls);
// GET ?live=1[&jobId=] → the prompts ComfyUI is rendering for us right now, with their step and
// live preview version (the job's Samples tab, no ComfyUI calls). Frames: /api/sample_queue/live.
// POST cancels: { comfyIds } sent prompts, { regen: [{ jobId, step, idx }] } waiting slots,
// { jobId, all: true } everything of one job, { all: true } everything; { clearErrors: jobId }.

type ItemState = 'waiting' | 'sending' | 'queued' | 'rendering' | 'finishing';
type Item = {
  key: string;
  step: number;
  idx: number;
  state: ItemState;
  position?: number; // place in ComfyUI's waiting line (1 = next)
  comfyId?: string;
  server: string;
  source: 'trainer' | 'regen';
  prompt?: string;
  progress?: { value: number; max: number }; // sampler steps, while rendering
  live?: number; // live preview version (0 = no frame yet)
};

const ORDER: Record<ItemState, number> = { rendering: 0, finishing: 1, queued: 2, sending: 3, waiting: 4 };

const count = () => inflightSamples().length + allRegenQueues().reduce((t, q) => t + q.pending.length, 0);

const liveOf = (comfyId: string) => {
  const f = liveFrame(comfyId);
  return f ? { progress: f.max ? { value: f.value, max: f.max } : undefined, live: f.frame ? f.version : 0 } : {};
};

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  if (params.get('count') === '1') return NextResponse.json({ count: count() });
  if (params.get('live') === '1') {
    const jobId = params.get('jobId');
    const items = inflightSamples()
      .filter(s => (!jobId || s.jobId === jobId) && liveFrame(s.comfyId))
      .map(s => ({
        comfyId: s.comfyId,
        jobId: s.jobId,
        jobName: s.jobName,
        step: s.step,
        idx: s.idx,
        ...liveOf(s.comfyId),
      }));
    return NextResponse.json({ items });
  }

  const inflight = inflightSamples();
  const regen = allRegenQueues();
  const main = await getMainComfyUrl();

  // where each sent prompt is in its ComfyUI right now
  const servers = Array.from(new Set([...inflight.map(i => i.server), main]));
  const where = new Map<string, { state: 'rendering' | 'queued'; position?: number }>();
  const serverInfo: Record<string, { label: string; reachable: boolean; others: number }> = {};
  const ours = new Set(inflight.map(i => i.comfyId));
  await Promise.all(
    servers.map(async url => {
      const label = (await serverLabel(url).catch(() => null)) ?? url;
      try {
        const q = await withComfyUrl(url, () => comfyJson('/queue', { timeoutMs: 3000 }));
        for (const e of q?.queue_running ?? []) where.set(e?.[1], { state: 'rendering' });
        const pending = [...(q?.queue_pending ?? [])].sort((a: any, b: any) => Number(a?.[0]) - Number(b?.[0]));
        pending.forEach((e: any, i: number) => where.set(e?.[1], { state: 'queued', position: i + 1 }));
        const all = [...(q?.queue_running ?? []), ...pending];
        serverInfo[url] = { label, reachable: true, others: all.filter((e: any) => !ours.has(e?.[1])).length };
      } catch {
        serverInfo[url] = { label, reachable: false, others: 0 };
      }
    }),
  );

  const ids = Array.from(new Set([...inflight.map(i => i.jobId), ...regen.map(r => r.jobId)]));
  const jobs = await prisma.job.findMany({ where: { id: { in: ids } } });
  const byId = new Map(jobs.map(j => [j.id, j]));
  const prompts = new Map(jobs.map(j => [j.id, jobSamplePrompts(j)]));

  const groups = new Map<string, { jobId: string; jobName: string; items: Item[]; errors: string[] }>();
  const group = (jobId: string, name?: string) => {
    let g = groups.get(jobId);
    if (!g) groups.set(jobId, (g = { jobId, jobName: byId.get(jobId)?.name ?? name ?? jobId, items: [], errors: [] }));
    return g;
  };

  for (const s of inflight) {
    const w = where.get(s.comfyId);
    // gone from ComfyUI's queue but not landed yet: its image is being picked up
    const state: ItemState = w?.state ?? (serverInfo[s.server]?.reachable === false ? 'queued' : 'finishing');
    group(s.jobId, s.jobName).items.push({
      key: `c:${s.comfyId}`,
      step: s.step,
      idx: s.idx,
      state,
      position: w?.position,
      comfyId: s.comfyId,
      server: s.server,
      source: s.source,
      prompt: prompts.get(s.jobId)?.[s.idx],
      ...(state === 'rendering' || state === 'finishing' ? liveOf(s.comfyId) : {}),
    });
  }
  for (const r of regen) {
    const g = group(r.jobId);
    g.errors = r.errors;
    // the step the queue is on: slots not sent to ComfyUI yet
    const c = r.current;
    if (c)
      for (const idx of c.indices) {
        if (c.done.includes(idx)) continue;
        if (inflight.some(s => s.jobId === r.jobId && s.step === c.step && s.idx === idx)) continue;
        g.items.push({
          key: `s:${c.step}:${idx}`,
          step: c.step,
          idx,
          state: 'sending',
          server: c.server ?? main,
          source: 'regen',
          prompt: prompts.get(r.jobId)?.[idx],
        });
      }
    for (const p of r.pending)
      g.items.push({
        key: `w:${p.step}:${p.idx}`,
        step: p.step,
        idx: p.idx,
        state: 'waiting',
        server: p.server ?? main,
        source: 'regen',
        prompt: prompts.get(r.jobId)?.[p.idx],
      });
  }

  const out = Array.from(groups.values())
    .filter(g => g.items.length || g.errors.length)
    .map(g => ({
      ...g,
      items: g.items.sort(
        (a, b) =>
          ORDER[a.state] - ORDER[b.state] || (a.position ?? 0) - (b.position ?? 0) || a.step - b.step || a.idx - b.idx,
      ),
    }))
    .sort((a, b) => {
      const best = (g: typeof a) => Math.min(...g.items.map(i => ORDER[i.state]), 9);
      return best(a) - best(b) || a.jobName.localeCompare(b.jobName);
    });

  return NextResponse.json({
    jobs: out,
    servers: Object.entries(serverInfo).map(([url, s]) => ({ url, ...s, main: url === main })),
    count: count(),
  });
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  let cancelled = 0;

  if (typeof body?.clearErrors === 'string') {
    clearRegenErrors(body.clearErrors);
    return NextResponse.json({ ok: true });
  }

  const sent = async (pred: (s: ReturnType<typeof inflightSamples>[number]) => boolean) => {
    for (const s of inflightSamples().filter(pred)) if (await cancelSample(s.comfyId)) cancelled++;
  };

  if (body?.all === true && typeof body?.jobId === 'string') {
    cancelled += clearRegenQueue(body.jobId); // waiting first, so nothing new is sent meanwhile
    await sent(s => s.jobId === body.jobId);
  } else if (body?.all === true) {
    for (const r of allRegenQueues()) cancelled += clearRegenQueue(r.jobId);
    await sent(() => true);
  } else {
    if (Array.isArray(body?.regen)) {
      const byJob = new Map<string, RegenItem[]>();
      for (const it of body.regen) {
        const jobId = String(it?.jobId ?? '');
        const step = Number(it?.step);
        const idx = Number(it?.idx);
        if (!jobId || !Number.isInteger(step) || !Number.isInteger(idx)) continue;
        byJob.set(jobId, [...(byJob.get(jobId) ?? []), { step, idx }]);
      }
      for (const [jobId, items] of Array.from(byJob)) cancelled += cancelRegenItems(jobId, items);
    }
    if (Array.isArray(body?.comfyIds)) {
      const want = new Set(body.comfyIds.map(String));
      await sent(s => want.has(s.comfyId));
    }
  }
  return NextResponse.json({ ok: true, cancelled });
}
