// DUAL BUILD: every training name ever given, so the New Job "last: Lexi_v02" hint still knows a
// version after its job was deleted (a version is never handed out twice). Kept in Settings as a
// JSON list (JOB_NAME_HISTORY); the jobs that exist now count too.
import prisma from '@/server/prisma';

const KEY = 'JOB_NAME_HISTORY';

async function readHistory(): Promise<string[]> {
  const row = await prisma.settings.findFirst({ where: { key: KEY } });
  try {
    const list = JSON.parse(row?.value || '[]');
    return Array.isArray(list) ? list.map(String) : [];
  } catch {
    return [];
  }
}

export async function recordName(name: string) {
  const n = (name ?? '').trim();
  if (!n) return;
  const list = await readHistory();
  if (list.includes(n)) return;
  list.push(n);
  await prisma.settings.upsert({
    where: { key: KEY },
    update: { value: JSON.stringify(list) },
    create: { key: KEY, value: JSON.stringify(list) },
  });
}

export async function allNames(): Promise<string[]> {
  const jobs = await prisma.job.findMany({ select: { name: true } });
  return Array.from(new Set([...(await readHistory()), ...jobs.map(j => j.name)]));
}
