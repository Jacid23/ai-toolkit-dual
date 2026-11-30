import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/server/prisma';
import { moveJob } from '@/server/moveJob';
import { recordName } from '@/server/nameHistory';

// DUAL BUILD: POST { name } → rename a training that isn't running: its folder, every
// <name>_<step>.<ext> in it (LoRAs, thumbnails), the job, and the paths Compare keeps of its LoRAs
// (server/moveJob.ts, which Update Job uses too).
export async function POST(request: NextRequest, { params }: { params: Promise<{ jobID: string }> }) {
  const { jobID } = await params;
  const body = await request.json().catch(() => ({}));
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name) return NextResponse.json({ error: 'Not a usable folder name' }, { status: 400 });

  const job = await prisma.job.findUnique({ where: { id: jobID } });
  if (!job) return NextResponse.json({ error: 'Job not found' }, { status: 404 });

  const r = await moveJob(job, { name });
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  await recordName(r.name ?? name).catch(() => {});
  return NextResponse.json({ ok: true, name: r.name, folder: r.folder, ...(r.warning ? { error: r.warning } : {}) });
}
