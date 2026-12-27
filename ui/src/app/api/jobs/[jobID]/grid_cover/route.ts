import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/server/prisma';

// DUAL BUILD: the training's cover in the Completed page's grid view: a sample slot
// { step, idx }, kept in the job's config as aitk_cover (the trainer ignores it). A slot, not a
// file, so a regenerated sample stays the cover. GET → { cover }. POST { step, idx } sets it,
// POST { clear: true } goes back to the default (the thumbnail prompt at the newest step).
// A job's dates are its history, so this doesn't touch updated_at.
const coverOf = (job_config: string) => {
  try {
    const c = JSON.parse(job_config)?.aitk_cover;
    return c && Number.isInteger(c.step) && Number.isInteger(c.idx) ? { step: c.step, idx: c.idx } : null;
  } catch {
    return null;
  }
};

export async function GET(_request: NextRequest, { params }: { params: Promise<{ jobID: string }> }) {
  const { jobID } = await params;
  const job = await prisma.job.findUnique({ where: { id: jobID } });
  if (!job) return NextResponse.json({ error: 'Job not found' }, { status: 404 });
  return NextResponse.json({ cover: coverOf(job.job_config) });
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ jobID: string }> }) {
  const { jobID } = await params;
  const body = await request.json().catch(() => ({}));
  const job = await prisma.job.findUnique({ where: { id: jobID } });
  if (!job) return NextResponse.json({ error: 'Job not found' }, { status: 404 });

  const cfg = JSON.parse(job.job_config);
  if (body?.clear === true) {
    delete cfg.aitk_cover;
  } else {
    const step = Number(body?.step);
    const idx = Number(body?.idx);
    if (!Number.isInteger(step) || step < 0 || !Number.isInteger(idx) || idx < 0)
      return NextResponse.json({ error: 'step and idx must be a sample slot' }, { status: 400 });
    cfg.aitk_cover = { step, idx };
  }
  await prisma.job.update({
    where: { id: jobID },
    data: { job_config: JSON.stringify(cfg), updated_at: job.updated_at },
  });
  return NextResponse.json({ ok: true, cover: coverOf(JSON.stringify(cfg)) });
}
