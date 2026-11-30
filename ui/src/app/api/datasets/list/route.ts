import { NextRequest, NextResponse } from 'next/server';
import { scanDatasets } from '@/server/datasets';

// DUAL BUILD: every dataset at any depth, named by its path under the Datasets folder
// ('Krea2/Lexi/A_l3xi_36'). ?tree=1 also returns the group folders (with their image counts).
export async function GET(request: NextRequest) {
  try {
    const tree = await scanDatasets();
    if (request.nextUrl.searchParams.get('tree')) return NextResponse.json(tree);
    return NextResponse.json(tree.datasets.map(d => d.path));
  } catch (error) {
    return NextResponse.json({ error: 'Failed to fetch datasets' }, { status: 500 });
  }
}
