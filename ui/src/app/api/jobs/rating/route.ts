import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/server/prisma';

// DUAL BUILD: a training's star rating (1–5), kept in the job's config as aitk_rating beside
// aitk_tags (the trainer ignores it). POST { ids, rating } sets it on every job; rating 0 clears
// it. A job's dates are its history, so rating doesn't touch updated_at.
export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const ids: string[] = Array.isArray(body?.ids) ? body.ids.map(String) : [];
  if (!ids.length) return NextResponse.json({ error: 'ids is required' }, { status: 400 });
  const rating = Number(body?.rating);
  if (!Number.isInteger(rating) || rating < 0 || rating > 5)
    return NextResponse.json({ error: 'rating must be 0–5' }, { status: 400 });

  const jobs = await prisma.job.findMany({ where: { id: { in: ids } } });
  for (const job of jobs) {
    const cfg = JSON.parse(job.job_config);
    if (rating) cfg.aitk_rating = rating;
    else delete cfg.aitk_rating;
    await prisma.job.update({
      where: { id: job.id },
      data: { job_config: JSON.stringify(cfg), updated_at: job.updated_at },
    });
  }
  return NextResponse.json({ ok: true, updated: jobs.length });
}
