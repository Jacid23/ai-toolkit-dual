import { NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import prisma from '@/server/prisma';
import { getDatasetsRoot } from '@/server/settings';
import { resolveDataset } from '@/server/datasets';

// DUAL BUILD: POST { path, group } → move a dataset (or a whole group) into another group ('' = the
// Datasets folder itself). Its captions, prompt link and caches move with it (they're inside it),
// and every job whose config points into it is pointed at the new place, so clone/resume still work.
// Refused while a job using it is running or queued.
export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const from = await resolveDataset(String(body?.path ?? ''));
  if (!from || !fs.existsSync(from)) return NextResponse.json({ error: 'Dataset not found' }, { status: 404 });
  const group = String(body?.group ?? '').trim();
  const parent = group ? await resolveDataset(group) : path.resolve(await getDatasetsRoot());
  if (!parent || !fs.existsSync(parent)) return NextResponse.json({ error: 'Group not found' }, { status: 404 });
  const to = path.join(parent, path.basename(from));
  if (to === from) return NextResponse.json({ ok: true, path: body.path });
  if (to.startsWith(from + path.sep))
    return NextResponse.json({ error: "Can't move a group into itself" }, { status: 400 });
  if (fs.existsSync(to))
    return NextResponse.json({ error: `${path.basename(from)} already exists there` }, { status: 409 });

  // a path inside the moved folder, re-rooted at its new place (case-insensitive on Windows)
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const mapPath = (p: string) => {
    if (typeof p !== 'string' || !p) return p;
    const full = path.resolve(p);
    if (norm(full) === norm(from)) return to;
    if (!norm(full).startsWith(norm(from + path.sep))) return p;
    return path.join(to, full.slice(from.length + 1));
  };
  const mapDeep = (v: any): any =>
    typeof v === 'string'
      ? /^[a-zA-Z]:[\\/]|^[\\/]/.test(v)
        ? mapPath(v)
        : v
      : Array.isArray(v)
        ? v.map(mapDeep)
        : v && typeof v === 'object'
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapDeep(x)]))
          : v;

  const jobs = await prisma.job.findMany({
    select: { id: true, name: true, status: true, job_config: true, updated_at: true },
  });
  const using = jobs
    .map(j => ({ j, next: JSON.stringify(mapDeep(JSON.parse(j.job_config))) }))
    .filter(({ j, next }) => next !== JSON.stringify(JSON.parse(j.job_config)));
  const busy = using.find(({ j }) => ['running', 'queued', 'stopping'].includes(j.status));
  if (busy)
    return NextResponse.json({ error: `${busy.j.name} is ${busy.j.status} with it: stop it first` }, { status: 409 });

  try {
    await fs.promises.rename(from, to);
  } catch (e: any) {
    return NextResponse.json(
      { error: `Couldn't move it (is a file in it open somewhere?): ${e?.message ?? e}` },
      { status: 500 },
    );
  }
  // a job's dates are its history: re-pointing its dataset doesn't touch them
  for (const { j, next } of using)
    await prisma.job.update({ where: { id: j.id }, data: { job_config: next, updated_at: j.updated_at } });

  const root = path.resolve(await getDatasetsRoot());
  return NextResponse.json({
    ok: true,
    path: path.relative(root, to).split(path.sep).join('/'),
    jobsUpdated: using.length,
  });
}
