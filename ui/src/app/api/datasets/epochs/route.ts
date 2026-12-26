import { NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';

// Steps per epoch the way the trainer counts them (toolkit/data_loader.py, dataloader_mixins.py):
//  - a dataset with several folders or resolutions is one dataset per folder per resolution
//  - each is its files × num_repeats, doubled by Flip X and again by Flip Y
//  - with buckets (the default) every item goes to the bucket its size and resolution give, and each
//    bucket is batched on its own, its last batch padded to a full one: batches = Σ ceil(bucket / batch)
//    (Pool Datasets buckets them together, one pool per batch size); without buckets it's ceil(all items / batch)
//  - regularization datasets don't count: they have their own loader, and they take every other step,
//    so with one the main datasets advance on half the steps and an epoch takes twice as many
//  - a step draws gradient_accumulation batches
// Image sizes come from each folder's .aitk_size.npz (the trainer's own cache), else the file header.

// The trainer replaces each dataset's bucket_tolerance with the model's get_bucket_divisibility(), so
// bucket sizes are multiples of this (from each model class; models on the old StableDiffusion class:
// 16, flux/sd3: 32). A model missing here counts as 16 and the result is marked approximate.
const BUCKET_DIVISIBILITY: Record<string, number> = {
  anima: 32,
  boogu_image: 16,
  chroma: 32,
  chroma_radiance: 32,
  ernie_image: 32,
  fibo2: 16,
  flux2: 16,
  flux3: 16,
  flux_kontext: 16,
  'f-lite': 16,
  hidream: 16,
  hidream_o1: 32,
  ideogram4: 16,
  'ideogram4.6': 16,
  iris3b: 16,
  krea2: 16,
  ltx2: 32,
  'ltx2.3': 32,
  'ltx2.5': 32,
  mageflow: 16,
  mageflow_edit: 16,
  ming_image: 16,
  minimax_h3: 32,
  minimax_h3_ref2va: 32,
  minimax_h3_vsa: 32,
  minimax_h3_image: 32,
  p_h3_image: 32,
  moss_image: 16,
  ostris_mgit: 32,
  nucleus_image: 32,
  omnigen2: 16,
  prx_pixel: 16,
  qwen_image: 32,
  qwen_image_2: 32,
  wan21: 16,
  wan22_14b: 16,
  wan22_5b: 32,
  zeta_chroma: 32,
  zimage: 16,
  flex2: 16,
  qwen25_omni: 16,
  qwen38: 32,
  qwen35: 32,
  qwen4: 32,
  muse_glimmer: 28,
  sensenova_u16: 32,
  flux: 32,
  flex1: 32,
  sd3: 32,
  sd15: 16,
  sd1: 16,
  sd2: 16,
  sdxl: 16,
  ssd: 16,
  vega: 16,
  pixart: 16,
  pixart_sigma: 16,
};

// exact name, else the longest known name it extends (qwen_image_edit -> qwen_image)
function divisibilityFor(arch: string): number | null {
  const a = (arch || '').split(':')[0];
  if (a in BUCKET_DIVISIBILITY) return BUCKET_DIVISIBILITY[a];
  const base = Object.keys(BUCKET_DIVISIBILITY)
    .filter(k => a.startsWith(k + '_'))
    .sort((x, y) => y.length - x.length)[0];
  return base ? BUCKET_DIVISIBILITY[base] : null;
}

const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp'];
const VIDEO_EXT = ['.mp4', '.avi', '.mov', '.webm', '.mkv', '.wmv', '.m4v', '.flv'];

type DatasetIn = {
  folder_path?: string | string[];
  num_repeats?: number;
  resolution?: number | number[];
  flip_x?: boolean;
  flip_y?: boolean;
  is_reg?: boolean;
  batch_size?: number | null;
  buckets?: boolean;
  scale?: number;
  square_crop?: boolean;
};

type Media = { rel: string; full: string };

// the trainer's file list: os.walk, hidden dirs pruned, hidden files and _controls/ children skipped
async function listMedia(root: string, exts: string[]): Promise<Media[]> {
  const out: Media[] = [];
  const walk = async (dir: string, rel: string) => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs: Promise<void>[] = [];
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) subdirs.push(walk(path.join(dir, e.name), r));
      else if (e.isFile() && exts.includes(path.extname(e.name).toLowerCase()) && path.basename(dir) !== '_controls')
        out.push({ rel: r, full: path.join(dir, e.name) });
    }
    await Promise.all(subdirs);
  };
  await walk(root, '');
  return out;
}

// one array of a numpy .npz (toolkit/size_database.py writes it with np.savez: a zip, nothing compressed)
function npzArrays(b: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) return out;
  let at = b.readUInt32LE(end + 16);
  for (let n = b.readUInt16LE(end + 10); n > 0; n--) {
    if (b.readUInt32LE(at) !== 0x02014b50 || b.readUInt16LE(at + 10) !== 0) throw new Error('unsupported npz');
    const size = b.readUInt32LE(at + 24);
    const nameLen = b.readUInt16LE(at + 28);
    const local = b.readUInt32LE(at + 42);
    const name = b.toString('utf8', at + 46, at + 46 + nameLen).replace(/\.npy$/, '');
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const npy = b.subarray(start, start + size);
    // npy: magic (6), version (2), header length (2 bytes in v1, 4 after), header, data
    const header = npy[6] === 1 ? 10 + npy.readUInt16LE(8) : 12 + npy.readUInt32LE(8);
    out.set(name, npy.subarray(header));
    at += 46 + nameLen + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
  }
  return out;
}

// .aitk_size.npz keys are the path with the dataset folder cut off ("\sub\img.png"); match on a normalized form
async function readSizeCache(root: string): Promise<Map<string, [number, number]>> {
  const map = new Map<string, [number, number]>();
  try {
    const db = npzArrays(await fs.promises.readFile(path.join(root, '.aitk_size.npz')));
    const width = db.get('width')!; // int32 columns, one row per NUL-joined name
    const height = db.get('height')!;
    const names = db.get('names')!.toString('utf8').split('\0');
    if (width.length !== names.length * 4 || height.length !== names.length * 4) return map;
    names.forEach((k, i) => {
      const w = width.readInt32LE(i * 4);
      const h = height.readInt32LE(i * 4);
      if (w > 0 && h > 0) map.set(normKey(k), [w, h]);
    });
  } catch {}
  return map;
}
const normKey = (k: string) => k.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();

// width/height from the file header, EXIF rotation applied like the trainer's exif_transpose (jpeg)
async function readImageSize(file: string): Promise<[number, number] | null> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(file, 'r');
    const size = (await fh.stat()).size;
    let buf = Buffer.alloc(Math.min(size, 256 * 1024));
    await fh.read(buf, 0, buf.length, 0);
    let dims = parseSize(buf);
    if (dims === undefined && buf.length < size) {
      // a jpeg whose frame header sits past a big EXIF/thumbnail block
      buf = Buffer.alloc(size);
      await fh.read(buf, 0, size, 0);
      dims = parseSize(buf);
    }
    return dims ?? null;
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

// undefined = header not found in this buffer, null = not a format we read
function parseSize(b: Buffer): [number, number] | null | undefined {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = b.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
    if (chunk === 'VP8L') {
      const bits = b.readUInt32LE(21);
      return [1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff)];
    }
    if (chunk === 'VP8 ') return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let orientation = 1;
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = b.readUInt16BE(i + 2);
      if (marker === 0xe1 && b.toString('ascii', i + 4, i + 8) === 'Exif') orientation = exifOrientation(b, i + 10) ?? 1;
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        const h = b.readUInt16BE(i + 5);
        const w = b.readUInt16BE(i + 7);
        return orientation >= 5 && orientation <= 8 ? [h, w] : [w, h];
      }
      i += 2 + len;
    }
    return undefined;
  }
  return null;
}

function exifOrientation(b: Buffer, tiff: number): number | null {
  try {
    const le = b.toString('ascii', tiff, tiff + 2) === 'II';
    const u16 = (o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
    const u32 = (o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
    const ifd = tiff + u32(tiff + 4);
    const n = u16(ifd);
    for (let k = 0; k < n; k++) {
      const e = ifd + 2 + k * 12;
      if (u16(e) === 0x0112) return u16(e + 8);
    }
  } catch {}
  return null;
}

// toolkit/buckets.py get_bucket_for_image_size
function bucketFor(width: number, height: number, resolution: number, divisibility: number): [number, number] {
  const total = width * height;
  const maxPixels = resolution * resolution;
  const target = Math.min(total, maxPixels);
  const scaler = Math.sqrt(target / total);
  const wRaw = (width * scaler) / divisibility;
  const hRaw = (height * scaler) / divisibility;
  const cands: [number, number][] = [
    [Math.floor(wRaw) * divisibility, Math.floor(hRaw) * divisibility],
    [Math.floor(wRaw) * divisibility, Math.ceil(hRaw) * divisibility],
    [Math.ceil(wRaw) * divisibility, Math.floor(hRaw) * divisibility],
    [Math.ceil(wRaw) * divisibility, Math.ceil(hRaw) * divisibility],
  ];
  let capped = cands.filter(([w, h]) => w > 0 && h > 0 && w * h <= maxPixels);
  if (!capped.length)
    capped = [[Math.max(divisibility, Math.floor(wRaw) * divisibility), Math.max(divisibility, Math.floor(hRaw) * divisibility)]];
  // min() keeps the first of equal distances
  let best = capped[0];
  for (const c of capped) if (Math.abs(c[0] * c[1] - target) < Math.abs(best[0] * best[1] - target)) best = c;
  return best;
}

type Split = { cfg: DatasetIn; folder: string; resolution: number };

// config_modules.preprocess_dataset_raw_config: one dataset per folder, then per resolution
function splitDatasets(list: DatasetIn[]): Split[] {
  const out: Split[] = [];
  for (const cfg of list) {
    const folders = (Array.isArray(cfg.folder_path) ? cfg.folder_path : [cfg.folder_path]).filter(
      (f): f is string => typeof f === 'string' && !!f.trim(),
    );
    const resList = Array.isArray(cfg.resolution) ? cfg.resolution : [cfg.resolution ?? 512];
    for (const folder of folders) for (const r of resList) out.push({ cfg, folder, resolution: Number(r) || 512 });
  }
  return out;
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const datasets: DatasetIn[] = Array.isArray(body?.datasets) ? body.datasets : [];
    const batchSize = Math.max(1, Number(body?.batch_size) || 1);
    const gradAccum = Math.max(1, Number(body?.gradient_accumulation) || 1);
    const totalSteps = Math.max(0, Math.floor(Number(body?.total_steps) || 0));
    const maxEpochs = Math.min(500, Math.max(1, Number(body?.max_epochs) || 80));
    const pool = !!body?.pool_datasets;
    const exts = body?.is_video ? [...VIDEO_EXT, ...IMAGE_EXT] : IMAGE_EXT;
    const knownDiv = divisibilityFor(String(body?.arch ?? ''));
    const divisibility = knownDiv ?? 16;

    const splits = splitDatasets(datasets);
    const media = new Map<string, Promise<{ files: Media[]; cache: Map<string, [number, number]> }>>();
    const scan = (folder: string) => {
      if (!media.has(folder))
        media.set(
          folder,
          Promise.all([listMedia(folder, exts), readSizeCache(folder)]).then(([files, cache]) => ({ files, cache })),
        );
      return media.get(folder)!;
    };
    const sizes = new Map<string, [number, number] | null>();
    const sizeOf = async (f: Media, cache: Map<string, [number, number]>) => {
      const hit = cache.get(normKey(f.rel));
      if (hit) return hit;
      if (!sizes.has(f.full)) sizes.set(f.full, await readImageSize(f.full));
      return sizes.get(f.full)!;
    };

    let unknownSizes = 0;
    let totalImages = 0;
    let hasReg = false;
    const counted = new Set<string>();
    const perDataset: Array<{ folder_path: string; resolution: number; is_reg: boolean; items: number; batches: number }> = [];
    // bucket key -> items, one map per batched dataset (when pooled: one per batch size)
    const pools = new Map<number, Map<string, number>>();
    let unbucketedItems = 0;
    let mainBatches = 0;
    const mainSplits = splits.filter(s => !s.cfg.is_reg);
    const usePool = pool && mainSplits.length > 1;

    for (const s of splits) {
      const { files, cache } = await scan(s.folder);
      if (s.cfg.is_reg) {
        if (files.length) hasReg = true;
        perDataset.push({ folder_path: s.folder, resolution: s.resolution, is_reg: true, items: files.length, batches: 0 });
        continue;
      }
      if (!counted.has(s.folder)) {
        counted.add(s.folder);
        totalImages += files.length;
      }
      const copies = Math.max(1, Math.floor(Number(s.cfg.num_repeats) || 1)) * (s.cfg.flip_x ? 2 : 1) * (s.cfg.flip_y ? 2 : 1);
      const items = files.length * copies;
      const dsBatch = s.cfg.batch_size ? Math.max(1, Number(s.cfg.batch_size)) : batchSize;
      if (s.cfg.buckets === false) {
        unbucketedItems += items;
        perDataset.push({ folder_path: s.folder, resolution: s.resolution, is_reg: false, items, batches: 0 });
        continue;
      }
      const tol = divisibility;
      const scale = Number(s.cfg.scale) || 1;
      const buckets = (usePool && pools.get(dsBatch)) || new Map<string, number>();
      if (usePool) pools.set(dsBatch, buckets);
      for (const f of files) {
        let key: string;
        if (s.cfg.square_crop) key = `${s.resolution}x${s.resolution}`;
        else {
          const wh = await sizeOf(f, cache);
          if (!wh) {
            unknownSizes++;
            key = `?${s.resolution}`;
          } else {
            const [w, h] = bucketFor(Math.floor(wh[0] * scale), Math.floor(wh[1] * scale), s.resolution, tol);
            key = `${w}x${h}`;
          }
        }
        buckets.set(key, (buckets.get(key) ?? 0) + copies);
      }
      if (!usePool) {
        let batches = 0;
        for (const n of buckets.values()) batches += Math.ceil(n / dsBatch);
        mainBatches += batches;
        perDataset.push({ folder_path: s.folder, resolution: s.resolution, is_reg: false, items, batches });
      } else perDataset.push({ folder_path: s.folder, resolution: s.resolution, is_reg: false, items, batches: 0 });
    }
    for (const [size, buckets] of pools) for (const n of buckets.values()) mainBatches += Math.ceil(n / size);
    // without buckets the loader batches every dataset's items together
    if (unbucketedItems) mainBatches += Math.ceil(unbucketedItems / batchSize);

    // steps for one epoch of the main datasets; a reg dataset takes every other step
    const stepsPer = (mainBatches / gradAccum) * (hasReg ? 2 : 1);
    const epochs: number[] = [];
    if (mainBatches > 0) {
      for (let e = 1; e <= maxEpochs; e++) {
        const step = Math.ceil((e * mainBatches) / gradAccum) * (hasReg ? 2 : 1);
        if (totalSteps && step > totalSteps) break;
        epochs.push(step);
      }
    }

    return NextResponse.json({
      steps_per_epoch: Math.round(stepsPer * 10) / 10,
      total_images: totalImages,
      batches_per_epoch: mainBatches,
      has_reg: hasReg,
      unknown_sizes: unknownSizes,
      // bucket sizes guessed: a model the table doesn't know, at a batch size where buckets matter
      approximate: knownDiv === null && mainBatches > 0 && batchSize > 1,
      per_dataset: perDataset,
      epochs,
    });
  } catch (error) {
    console.error('Error computing epochs:', error);
    return NextResponse.json({ error: 'Failed to compute epochs' }, { status: 500 });
  }
}
