import fs from 'node:fs';
import path from 'node:path';

export type ShutdownRequest = {
  serverPid: number;
  phase: 'requested' | 'waiting' | 'stopping' | 'error';
  training: number;
  other: number;
  message?: string;
};

const toolkitRoot = path.resolve(process.cwd(), '..');
const requestPath = path.join(toolkitRoot, '.dual_shutdown_request');

export function readShutdownRequest(): ShutdownRequest | null {
  try {
    return JSON.parse(fs.readFileSync(requestPath, 'utf8')) as ShutdownRequest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function writeShutdownRequest(request: ShutdownRequest) {
  const staged = `${requestPath}.${process.pid}.tmp`;
  fs.writeFileSync(staged, JSON.stringify(request));
  fs.renameSync(staged, requestPath);
}

export function clearShutdownRequest() {
  fs.rmSync(requestPath, { force: true });
}

export function commitShutdown() {
  // The launcher checks this existing flag after the worker and web server exit.
  fs.writeFileSync(path.join(toolkitRoot, '.dual_shutdown'), '1');
  clearShutdownRequest();
}

export function shutdownPending() {
  return readShutdownRequest() !== null;
}
