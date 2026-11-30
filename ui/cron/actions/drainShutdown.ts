import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import prisma from '../prisma';
import { TOOLKIT_ROOT } from '../paths';
import { isPidAlive } from './reapDeadJobs';
import { clearShutdownRequest, commitShutdown, readShutdownRequest, writeShutdownRequest } from '../shutdownRequest';

type JobProcess = { pid: number; training: boolean };
const execFileAsync = promisify(execFile);
let draining: { serverPid: number; jobs: JobProcess[] } | undefined;

async function windowsJobPids(): Promise<Set<number>> {
  const script =
    `$jobs = @(Get-CimInstance Win32_Process -Filter "Name = 'python.exe' OR Name = 'pythonw.exe'" |` +
    ' Select-Object ProcessId,CommandLine); ConvertTo-Json -InputObject $jobs -Compress';
  const { stdout } = await execFileAsync(
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 8000 },
  );
  const entrypoint = path.join(TOOLKIT_ROOT, 'run.py').toLowerCase();
  const processes: Array<{ ProcessId: number; CommandLine?: string }> = JSON.parse(stdout);
  return new Set(processes.filter(process => {
    const command = process.CommandLine?.toLowerCase() ?? '';
    return command.includes(entrypoint) && command.includes('\\config\\.job_config.json');
  }).map(process => process.ProcessId));
}

async function prepareJobs(): Promise<JobProcess[]> {
  const windowsPids = process.platform === 'win32' ? await windowsJobPids() : null;
  const jobs = await prisma.job.findMany({
    where: windowsPids ? { pid: { in: [...windowsPids] } } : { pid: { not: null }, status: { in: ['running', 'stopping'] } },
    select: { id: true, job_type: true, pid: true, status: true, stop: true, return_to_queue: true },
  });
  if (windowsPids && [...windowsPids].some(pid => !jobs.some(job => job.pid === pid) && isPidAlive(pid))) {
    throw new Error('A running AI Toolkit process has no matching job record. Check active jobs and retry Shutdown.');
  }

  const liveJobs: JobProcess[] = [];
  for (const job of jobs) {
    if (job.pid === null || !isPidAlive(job.pid)) continue;
    const training = job.job_type === 'train';
    liveJobs.push({ pid: job.pid, training });
    if (job.stop || job.return_to_queue || !['running', 'stopping'].includes(job.status)) continue;
    await prisma.job.updateMany({
      where: { id: job.id, pid: job.pid, status: { in: ['running', 'stopping'] } },
      data: training ? { stop_at_checkpoint: true } : { stop: true },
    });
  }
  return liveJobs;
}

/** Runs between queue ticks so every detached launch has finished recording its PID. */
export default async function drainShutdown(): Promise<boolean> {
  const request = readShutdownRequest();
  if (!request) return false;
  if (!isPidAlive(request.serverPid)) {
    clearShutdownRequest();
    draining = undefined;
    return true;
  }
  if (request.phase === 'error') return true;

  try {
    if (draining?.serverPid !== request.serverPid) {
      draining = { serverPid: request.serverPid, jobs: await prepareJobs() };
    }
    draining.jobs = draining.jobs.filter(job => isPidAlive(job.pid));
    const training = draining.jobs.filter(job => job.training).length;
    const other = draining.jobs.length - training;
    if (training || other) {
      if (request.phase !== 'waiting' || request.training !== training || request.other !== other) {
        writeShutdownRequest({ ...request, phase: 'waiting', training, other });
      }
      return true;
    }

    if (request.phase !== 'stopping') {
      await prisma.queue.updateMany({ where: { is_running: true }, data: { is_running: false } });
      writeShutdownRequest({ ...request, phase: 'stopping', training: 0, other: 0 });
      return true;
    }
    commitShutdown();
    process.exit(0);
  } catch (error) {
    draining = undefined;
    const message = error instanceof Error ? error.message : 'AI Toolkit could not finish shutdown.';
    console.error('AI Toolkit shutdown:', error);
    writeShutdownRequest({ ...request, phase: 'error', message });
    return true;
  }
}
