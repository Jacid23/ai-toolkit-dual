import { NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { GROUP_MARKER, resolveDataset } from '@/server/datasets';

// POST { name }: delete a dataset (its path under the Datasets folder). A group is deleted only
// when it's empty, so removing a group never takes datasets with it.
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { name } = body;
    const datasetPath = await resolveDataset(name);
    if (!datasetPath) {
      return NextResponse.json({ error: 'Invalid dataset name' }, { status: 400 });
    }

    // if folder doesnt exist, ignore
    if (!fs.existsSync(datasetPath)) {
      return NextResponse.json({ success: true });
    }

    if (body?.kind === 'group') {
      const left = fs.readdirSync(datasetPath).filter(n => n !== GROUP_MARKER);
      if (left.length) return NextResponse.json({ error: 'The group is not empty' }, { status: 409 });
    }

    // delete it and return success
    fs.rmSync(datasetPath, { recursive: true, force: true });
    return NextResponse.json({ success: true, removed: path.basename(datasetPath) });
  } catch (error) {
    return NextResponse.json({ error: 'Failed to delete dataset' }, { status: 500 });
  }
}
