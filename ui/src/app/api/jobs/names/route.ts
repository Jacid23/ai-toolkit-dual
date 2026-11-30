import { NextResponse } from 'next/server';
import { allNames } from '@/server/nameHistory';

// DUAL BUILD: every training name ever used (existing jobs + deleted ones), for New Job's
// "last: Lexi_v02" version hint
export async function GET() {
  return NextResponse.json({ names: await allNames() });
}
