import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/server/prisma';

// DUAL BUILD: finish a stopped training early. Only the status changes; the checkpoints already
// saved are the result. total_steps drops to the step reached, so progress reads 100%, the
// samples preview counts that step as final, and the job does not offer to resume (editing the
// job to add steps raises total_steps again, which re-enables resume).
export async function POST(request: NextRequest, { params }: { params: Promise<{ jobID: string }> }) {
  const { jobID } = await params;
  const job = await prisma.job.findUnique({ where: { id: jobID } });
  if (!job) return NextResponse.json({ error: 'Job not found' }, { status: 404 });
  if (job.job_type !== 'train' || !['stopped', 'error'].includes(job.status)) {
    return NextResponse.json({ error: 'Only a stopped training can be marked completed' }, { status: 400 });
  }

  const updated = await prisma.job.update({
    where: { id: jobID },
    data: {
      status: 'completed',
      stop: false,
      pid: null,
      total_steps: job.step,
      info: `Marked completed at step ${job.step}`,
    },
  });
  console.log(`Job ${jobID} marked as completed at step ${job.step}`);
  return NextResponse.json(updated);
}
