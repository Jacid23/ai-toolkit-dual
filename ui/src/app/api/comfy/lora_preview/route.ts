import fs from 'fs';
import path from 'path';
import { NextRequest, NextResponse } from 'next/server';
import { comfyFetch, comfyJson, comfyServerUrl, withComfyUrl } from '@/server/compare';

// DUAL BUILD: a LoRA's preview image (its same-name sidecar image) for the LoRA pickers. ComfyUI
// says where each LoRA is: /experiment/models/loras (file + which LoRA folder) and
// /experiment/models (the folders). The sidecar is read straight from that folder when this machine
// can reach it; ComfyUI's own preview route refuses files behind a symlinked folder (e.g. a LoRA
// library linked in from the NAS), so it's only asked when the folder isn't reachable from here
// (a ComfyUI on another machine).
// GET ?name=<name in ComfyUI's LoRA list>&server=<'' | 'main' | 'later' | address> → the image, or 404;
// &video=1 → its video sidecar instead (Civitai previews that are only an .mp4), or 404.
// Fetched by plain <img> tags, so it passes with the read key like /api/img.

type Hit = { body: Uint8Array | null; type: string; at: number };
type LoraIndex = { files: Map<string, { name: string; pathIndex: number }>; folders: string[] };
const gs = globalThis as any;
const index: Map<string, { at: number } & LoraIndex> = (gs.__aitkLoraIndex2 ??= new Map());
const images: Map<string, Hit> = (gs.__aitkLoraPreviews ??= new Map());
const MAX_IMAGES = 600; // the browser keeps them too (Cache-Control), so this only has to cover a session
const INDEX_TTL = 5 * 60 * 1000;
const MISS_TTL = 5 * 60 * 1000;

const norm = (s: string) => s.replace(/\\/g, '/').toLowerCase();

const loading: Map<string, Promise<LoraIndex>> = (gs.__aitkLoraIndexLoading2 ??= new Map());

// a picker opening asks for dozens of thumbnails at once: one listing serves them all
async function loraIndex(url: string): Promise<LoraIndex> {
  const hit = index.get(url);
  if (hit && Date.now() - hit.at < INDEX_TTL) return hit;
  let p = loading.get(url);
  if (!p) {
    p = (async () => {
      const [list, kinds]: [any[], any[]] = await withComfyUrl(url, () =>
        Promise.all([
          comfyJson('/experiment/models/loras', { timeoutMs: 20000 }),
          comfyJson('/experiment/models', { timeoutMs: 20000 }),
        ]),
      );
      const files = new Map<string, { name: string; pathIndex: number }>();
      for (const f of Array.isArray(list) ? list : [])
        if (typeof f?.name === 'string') files.set(norm(f.name), { name: f.name, pathIndex: Number(f.pathIndex) || 0 });
      const folders: string[] =
        (Array.isArray(kinds) ? kinds : []).find((k: any) => k?.name === 'loras')?.folders ?? [];
      const out = { files, folders };
      index.set(url, { at: Date.now(), ...out });
      return out;
    })().finally(() => loading.delete(url));
    loading.set(url, p);
  }
  return p;
}

// the same-name sidecars ComfyUI and LoRA Manager use, best first
const SIDECARS: [string, string][] = [
  ['.webp', 'image/webp'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.preview.webp', 'image/webp'],
  ['.preview.png', 'image/png'],
  ['.preview.jpg', 'image/jpeg'],
  ['.preview.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
];
const VIDEO_SIDECARS: [string, string][] = [
  ['.mp4', 'video/mp4'],
  ['.preview.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.preview.webm', 'video/webm'],
];

// null = the folder isn't reachable from this machine (ask ComfyUI); a miss = no sidecar
async function fromDisk(folder: string | undefined, name: string, video: boolean): Promise<Hit | null> {
  if (!folder || !fs.existsSync(folder)) return null;
  const root = path.resolve(folder);
  const base = path.resolve(root, name.replace(/\\/g, '/').replace(/\.[^./]+$/, ''));
  if (!base.startsWith(root + path.sep)) return { body: null, type: '', at: Date.now() };
  for (const [ext, type] of video ? VIDEO_SIDECARS : SIDECARS) {
    const body = await fs.promises.readFile(base + ext).catch(() => null);
    if (body) return { body: new Uint8Array(body), type, at: Date.now() };
  }
  return { body: null, type: '', at: Date.now() };
}

const reply = (hit: Hit) =>
  hit.body
    ? new NextResponse(new Uint8Array(hit.body), {
        headers: { 'Content-Type': hit.type, 'Cache-Control': 'private, max-age=3600' },
      })
    : new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'private, max-age=300' } });

export async function GET(request: NextRequest) {
  const name = request.nextUrl.searchParams.get('name') ?? '';
  if (!name) return new NextResponse(null, { status: 400 });
  let url: string;
  try {
    url = await comfyServerUrl(request.nextUrl.searchParams.get('server'));
  } catch {
    return new NextResponse(null, { status: 404 });
  }
  const video = request.nextUrl.searchParams.get('video') === '1';
  const key = `${url}|${video ? 'v' : 'i'}|${norm(name)}`;
  const cached = images.get(key);
  if (cached && (cached.body || Date.now() - cached.at < MISS_TTL)) {
    images.delete(key); // most recently used goes last
    images.set(key, cached);
    return reply(cached);
  }

  let hit: Hit = { body: null, type: '', at: Date.now() };
  try {
    const { files, folders } = await loraIndex(url);
    const file = files.get(norm(name));
    const local = file ? await fromDisk(folders[file.pathIndex], file.name, video) : null;
    if (local) hit = local;
    else if (file && !video) {
      const rel = file.name.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
      const res = await withComfyUrl(url, () =>
        comfyFetch(`/experiment/models/preview/loras/${file.pathIndex}/${rel}`, { timeoutMs: 15000 }),
      );
      if (res.ok)
        hit = {
          body: new Uint8Array(await res.arrayBuffer()),
          type: res.headers.get('content-type') || 'image/webp',
          at: Date.now(),
        };
    }
  } catch {
    // ComfyUI unreachable: no thumbnail, and don't remember the miss
    return new NextResponse(null, { status: 404 });
  }
  // videos are big: the browser keeps those (Cache-Control), this only remembers that there is one
  images.set(key, hit.body && video ? { ...hit, body: null, at: 0 } : hit);
  while (images.size > MAX_IMAGES) images.delete(images.keys().next().value as string);
  return reply(hit);
}
