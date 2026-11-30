import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import prisma from '@/server/prisma';
import { getDataRoot } from '@/server/settings';
import { promptImagesDir } from '@/server/promptLinks';

// DUAL BUILD: the Prompt Library's inbox. Image Prompt Helper's Batch "Send to aitk" exports a
// caption set into <data root>\prompt_inbox\<set>\: the images, one .txt caption per image and
// batch-manifest.json ({ id, created, config: { settings }, items: [{ relativePath, status,
// caption }] }). GET lists the sets waiting there; POST { set, group, picks } adds the picked
// captions to a group as prompts, each with its image as the prompt's picture, then moves the set
// to prompt_inbox\imported\ so it leaves the list (nothing is deleted).
const MANIFEST = 'batch-manifest.json';
const IMPORTED = 'imported';
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp'];

const inboxDir = async () => path.join(await getDataRoot(), 'prompt_inbox');

type InboxItem = { index: number; caption: string; image: string | null; file: string };
type InboxSet = { set: string; created: number; trigger: string; engine: string; items: InboxItem[] };

// a Qwen JSON caption is { caption, elements }: its caption is the prompt
const captionText = (raw: string) => {
  const t = String(raw ?? '').trim();
  if (t.startsWith('{')) {
    try {
      const v = JSON.parse(t);
      if (typeof v?.caption === 'string') return v.caption.trim();
    } catch {}
  }
  return t;
};

// a set is one folder directly in the inbox (never a path out of it)
const safeSet = (set: unknown) =>
  typeof set === 'string' && set && set !== IMPORTED && !set.startsWith('.') && !/[<>:"/\\|?*\x00-\x1f]/.test(set);

async function readSet(root: string, set: string): Promise<InboxSet | null> {
  const folder = path.join(root, set);
  let manifest: any;
  try {
    manifest = JSON.parse(await fs.promises.readFile(path.join(folder, MANIFEST), 'utf-8'));
  } catch {
    return null;
  }
  const settings = manifest?.config?.settings ?? {};
  const items: InboxItem[] = [];
  const list: any[] = Array.isArray(manifest?.items) ? manifest.items : [];
  for (let index = 0; index < list.length; index++) {
    const it = list[index];
    const caption = captionText(it?.caption);
    if (it?.status !== 'done' || !caption) continue;
    const rel = String(it?.relativePath ?? '');
    const image = path.resolve(folder, rel);
    const inside = image.startsWith(folder + path.sep) && IMAGE_EXTS.includes(path.extname(image).toLowerCase());
    const exists =
      inside &&
      (await fs.promises.access(image).then(
        () => true,
        () => false,
      ));
    items.push({ index, caption, image: exists ? image : null, file: rel });
  }
  const created = Number(manifest?.created) || (await fs.promises.stat(folder)).mtimeMs;
  return {
    set,
    created,
    trigger: settings.trigger_enabled ? String(settings.name_input ?? '').trim() : '',
    engine: String(manifest?.config?.engine ?? ''),
    items,
  };
}

export async function GET() {
  const root = await inboxDir();
  await fs.promises.mkdir(root, { recursive: true });
  const dirs = await fs.promises.readdir(root, { withFileTypes: true });
  const sets = (
    await Promise.all(dirs.filter(d => d.isDirectory() && safeSet(d.name)).map(d => readSet(root, d.name)))
  ).filter(Boolean) as InboxSet[];
  sets.sort((a, b) => b.created - a.created);
  return NextResponse.json({ folder: root, sets });
}

const nextOrder = async (group: string) => {
  const last: any = await prisma.savedPrompt.findFirst({
    where: { group } as any,
    orderBy: { sort_order: 'desc' } as any,
  });
  return (last?.sort_order ?? -1) + 1;
};

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const group = String(body?.group ?? '').trim();
  if (!safeSet(body?.set)) return NextResponse.json({ error: 'Not an inbox set' }, { status: 400 });
  if (!group) return NextResponse.json({ error: 'Pick the group these prompts go into' }, { status: 400 });
  const root = await inboxDir();
  const data = await readSet(root, body.set);
  if (!data) return NextResponse.json({ error: `${body.set} isn't in the inbox any more` }, { status: 404 });
  const picks = new Set<number>(Array.isArray(body?.picks) ? body.picks.map(Number) : data.items.map(i => i.index));
  const chosen = data.items.filter(i => picks.has(i.index));
  if (!chosen.length) return NextResponse.json({ error: 'Nothing picked to import' }, { status: 400 });

  const imagesDir = await promptImagesDir();
  await fs.promises.mkdir(imagesDir, { recursive: true });
  let added = 0;
  let skipped = 0;
  let order = await nextOrder(group);
  for (const item of chosen) {
    // the same text already in this group is the same prompt
    if (await prisma.savedPrompt.findFirst({ where: { text: item.caption, group } as any })) {
      skipped++;
      continue;
    }
    const name =
      item.caption
        .split(/[,.\n]/)[0]
        .trim()
        .slice(0, 40) || 'Prompt';
    const prompt = await prisma.savedPrompt.create({
      data: { name, text: item.caption, group, sort_order: order++ } as any,
    });
    if (item.image) {
      const dest = path.join(imagesDir, `${prompt.id}__${Date.now()}${path.extname(item.image).toLowerCase()}`);
      await fs.promises.copyFile(item.image, dest).catch(() => {});
    }
    added++;
  }

  // out of the list, kept under imported\ (a second copy of the same set gets a number)
  let moved: string | null = null;
  try {
    const importedRoot = path.join(root, IMPORTED);
    await fs.promises.mkdir(importedRoot, { recursive: true });
    let target = path.join(importedRoot, body.set);
    for (
      let n = 2;
      await fs.promises.access(target).then(
        () => true,
        () => false,
      );
      n++
    )
      target = path.join(importedRoot, `${body.set} (${n})`);
    await fs.promises.rename(path.join(root, body.set), target);
    moved = target;
  } catch {}

  return NextResponse.json({
    ok: true,
    added,
    skipped,
    moved,
    ...(moved ? {} : { error: `Imported, but ${body.set} couldn't be moved to imported\\ (is a file in it open?)` }),
  });
}
