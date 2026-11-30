import { NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getDatasetsRoot } from '@/server/settings';
import { GROUP_MARKER, cleanFolderName, resolveDataset } from '@/server/datasets';

// POST { name, group?, kind? }: a new dataset (or, kind 'group', a group folder) inside the group
// path given ('' = the Datasets folder itself). Returns its path under the Datasets folder.
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const kind = body?.kind === 'group' ? 'group' : 'dataset';
    // a dataset name is cleaned as it always was (lower case, specials to _); a group keeps its name
    const name =
      kind === 'group'
        ? cleanFolderName(body?.name)
        : String(body?.name ?? '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_');
    if (!name || name === '_') return NextResponse.json({ error: 'Name is required' }, { status: 400 });

    const group = String(body?.group ?? '').trim();
    const parent = group ? await resolveDataset(group) : path.resolve(await getDatasetsRoot());
    if (!parent) return NextResponse.json({ error: 'Invalid group' }, { status: 400 });
    const folder = path.join(parent, name);

    if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });
    // an empty group folder would otherwise read as a new, empty dataset
    if (kind === 'group') fs.writeFileSync(path.join(folder, GROUP_MARKER), '');

    return NextResponse.json({ success: true, name: group ? `${group}/${name}` : name, kind });
  } catch (error) {
    return NextResponse.json({ error: 'Failed to create dataset' }, { status: 500 });
  }
}
