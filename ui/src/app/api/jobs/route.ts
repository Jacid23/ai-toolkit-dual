import { NextResponse } from 'next/server';
import prisma from '@/server/prisma';
import { isMac } from '@/helpers/basic';
import { cached } from '@/server/apiCache';
import { moveJob, moveNeeded, nameProblem } from '@/server/moveJob';
import { recordName } from '@/server/nameHistory';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');
  const job_ref = searchParams.get('job_ref');
  const job_type = searchParams.get('job_type');
  const only_active = searchParams.get('only_active');

  try {
    if (id) {
      const job = await prisma.job.findUnique({
        where: { id },
      });
      return NextResponse.json(job);
    }
    if (job_ref) {
      const job = await prisma.job.findFirst({
        where: { job_ref },
        orderBy: { updated_at: 'desc' },
      });
      return NextResponse.json(job);
    }

    const where: any = {};
    if (job_type) {
      where.job_type = job_type;
    }
    if (only_active === 'true') {
      where.status = { in: ['running', 'queued', 'stopping'] };
      const jobs = await cached(
        'jobs-active',
        () =>
          prisma.job.findMany({
            where,
            orderBy: { created_at: 'desc' },
          }),
        5000,
        { job_type },
      );
      return NextResponse.json({ jobs: jobs });
    }

    const jobs = await prisma.job.findMany({
      where,
      orderBy: { created_at: 'desc' },
    });
    return NextResponse.json({ jobs: jobs });
  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: 'Failed to fetch training data' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { id, job_config } = body;
    let name = body.name;
    let gpu_ids: string = body.gpu_ids;

    if (isMac()) {
      gpu_ids = 'mps';
    }

    const extra: any = {};
    if ('job_ref' in body) {
      extra['job_ref'] = body.job_ref;
    }

    if ('job_type' in body) {
      extra['job_type'] = body.job_type;
    }

    // DUAL BUILD: a training's name is its folder's name. Spaces at either end are dropped (the form
    // and the config get the trimmed name), and a name Windows can't use as a folder is refused
    const existing = id ? await prisma.job.findUnique({ where: { id } }) : null;
    const jobType = existing?.job_type ?? body.job_type ?? 'train';
    if (jobType === 'train' && typeof name === 'string') {
      name = name.trim();
      if (job_config?.config) job_config.config.name = name;
      const problem = nameProblem(name);
      if (problem) return NextResponse.json({ error: problem }, { status: 400 });
    }

    if (id) {
      // DUAL BUILD: a new name or save location moves the job's folder (and renames its files) with
      // it first, the way Rename does, so the job never loses its folder
      if (existing && existing.job_type === 'train' && typeof name === 'string') {
        const v = job_config?.config?.process?.[0]?.save_location;
        // a job from before names were trimmed (a leading space) is moved to its trimmed name here
        const to = { name, saveLocation: typeof v === 'string' ? v : '' };
        if (await moveNeeded(existing, to)) {
          const r = await moveJob(existing, to);
          if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
        }
      }
      // DUAL BUILD: changing a training's steps resets total_steps to them, so a job marked completed
      // early (total_steps = the step it reached) can resume once more steps are added
      const stepsOf = (cfg: any) => Number(cfg?.config?.process?.[0]?.train?.steps) || 0;
      let oldSteps = 0;
      try {
        oldSteps = existing ? stepsOf(JSON.parse(existing.job_config)) : 0;
      } catch {}
      const newSteps = stepsOf(job_config);
      if (existing?.job_type === 'train' && existing.total_steps != null && newSteps && newSteps !== oldSteps) {
        extra['total_steps'] = newSteps;
      }
      // Update existing training
      const training = await prisma.job.update({
        where: { id },
        data: {
          name,
          gpu_ids,
          job_config: JSON.stringify(job_config),
          ...extra,
        },
      });
      // dual build: remembered for the New Job version hint, even after the job is deleted
      if (training.job_type === 'train') await recordName(training.name).catch(() => {});
      return NextResponse.json(training);
    } else {
      // find the highest queue position and add 1000
      const highestQueuePosition = await prisma.job.aggregate({
        _max: {
          queue_position: true,
        },
      });
      const newQueuePosition = (highestQueuePosition._max.queue_position || 0) + 1000;

      // Create new training
      const training = await prisma.job.create({
        data: {
          name,
          gpu_ids,
          job_config: JSON.stringify(job_config),
          queue_position: newQueuePosition,
          ...extra,
        },
      });
      // dual build: remembered for the New Job version hint, even after the job is deleted
      if (training.job_type === 'train') await recordName(training.name).catch(() => {});
      return NextResponse.json(training);
    }
  } catch (error: any) {
    if (error.code === 'P2002') {
      // Handle unique constraint violation, 409=Conflict
      return NextResponse.json({ error: 'Job name already exists' }, { status: 409 });
    }
    console.error(error);
    // Handle other errors
    return NextResponse.json({ error: 'Failed to save training data' }, { status: 500 });
  }
}
