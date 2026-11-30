import { NextRequest, NextResponse } from 'next/server';
import { readShutdownRequest, writeShutdownRequest } from '../../../../../cron/shutdownRequest';

function status() {
  const request = readShutdownRequest();
  if (request?.serverPid !== process.pid) return { phase: 'idle' };
  const { phase, training, other, message } = request;
  return { phase, training, other, message };
}

export function GET() {
  return NextResponse.json(status(), { headers: { 'Cache-Control': 'no-store' } });
}

export function POST(request: NextRequest) {
  const origin = request.headers.get('origin');
  const host = request.headers.get('host');
  if (!origin || !host || ![`http://${host}`, `https://${host}`].includes(origin)) {
    return NextResponse.json({ message: 'Open the AI Toolkit page to request shutdown.' }, { status: 403 });
  }
  try {
    const current = status();
    if (current.phase === 'idle' || current.phase === 'error') {
      writeShutdownRequest({ serverPid: process.pid, phase: 'requested', training: 0, other: 0 });
    }
    return NextResponse.json(status(), { status: 202 });
  } catch (error) {
    console.error('Could not request AI Toolkit shutdown:', error);
    return NextResponse.json({ message: 'Could not request shutdown. Try again.' }, { status: 500 });
  }
}
