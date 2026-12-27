import { NextRequest, NextResponse } from 'next/server';
import { liveFrame } from '@/server/comfyLive';

// DUAL BUILD: the latest live preview frame of a sample prompt ComfyUI is rendering for us.
// GET ?id=<ComfyUI prompt id>[&v=<version>] → the image; 404 when there's no frame (yet / any more).
// Fetched by plain <img> tags, so it passes with the read key like /api/img.
export async function GET(request: NextRequest) {
  const id = request.nextUrl.searchParams.get('id') ?? '';
  const f = id ? liveFrame(id) : null;
  if (!f?.frame) return new NextResponse(null, { status: 404 });
  return new NextResponse(new Uint8Array(f.frame), {
    headers: { 'Content-Type': f.mime, 'Cache-Control': 'no-store' },
  });
}
