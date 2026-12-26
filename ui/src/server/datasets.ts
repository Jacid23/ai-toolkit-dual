// DUAL BUILD: datasets in folders of any depth under the Datasets folder. A dataset is named by its
// path relative to that folder, always with '/' ('Krea2/Lexi/A_l3xi_36'; a top-level one is just
// its folder name, as before). A folder holding images is a dataset (its subfolders are part of it:
// the trainer reads a dataset recursively); a folder holding only folders is a group. An empty
// folder is a new dataset, unless it carries the group marker (made by "New group").
import fs from 'fs';
import path from 'path';
import { getDatasetsRoot } from '@/server/settings';

export const GROUP_MARKER = '.aitk_group';
const MAX_DEPTH = 8;
const MEDIA = /\.(jpe?g|png|webp|bmp|gif|tiff?|avif|jxl|mp4|mov|avi|mkv|webm|wmv|m4v|flv|mp3|wav|flac|ogg|m4a)$/i;
// hidden folders (.thumbs, .zips) and the trainer's caches (_latent_cache, ...) are never datasets
const SKIP_DIR = (name: string) => name.startsWith('.') || /^_.*cache/i.test(name);

export type DatasetEntry = { path: string; images: number };
export type DatasetTree = { datasets: DatasetEntry[]; groups: string[] };

const toRel = (root: string, abs: string) => path.relative(root, abs).split(path.sep).join('/');

// a dataset's (or group's) folder from its relative path; null when it isn't inside the Datasets
// folder (traversal, an absolute path elsewhere, the root itself). An absolute path inside the
// Datasets folder is accepted too (a job's folder_path).
export async function resolveDataset(rel: string): Promise<string | null> {
  if (typeof rel !== 'string' || !rel.trim()) return null;
  const root = path.resolve(await getDatasetsRoot());
  const abs = path.resolve(root, rel.trim());
  if (abs === root || !abs.startsWith(root + path.sep)) return null;
  return abs;
}

// a folder's relative path under the Datasets folder ('' when it isn't inside it)
export async function datasetRelOf(abs: string): Promise<string> {
  const root = path.resolve(await getDatasetsRoot());
  const full = path.resolve(abs);
  return full.startsWith(root + path.sep) ? toRel(root, full) : '';
}

// what an entry is, following symlinks (and Windows junctions); a broken link is neither
async function entryKind(dir: string, e: fs.Dirent): Promise<'dir' | 'file' | null> {
  if (e.isDirectory()) return 'dir';
  if (e.isFile()) return 'file';
  if (!e.isSymbolicLink()) return null;
  const stat = await fs.promises.stat(path.join(dir, e.name)).catch(() => null);
  return stat?.isDirectory() ? 'dir' : stat?.isFile() ? 'file' : null;
}

export async function scanDatasets(): Promise<DatasetTree> {
  const root = path.resolve(await getDatasetsRoot());
  await fs.promises.mkdir(root, { recursive: true }).catch(() => {});
  const out: DatasetTree = { datasets: [], groups: [] };
  // parents: the real paths of the folders above, so a link back up the tree isn't walked in circles
  const walk = async (dir: string, depth: number, parents: string[]) => {
    const real = await fs.promises.realpath(dir).catch(() => dir);
    if (parents.includes(real)) return;
    const found = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
    const entries = await Promise.all(found.map(async e => ({ name: e.name, kind: await entryKind(dir, e) })));
    const images = entries.filter(e => e.kind === 'file' && MEDIA.test(e.name) && !e.name.startsWith('.')).length;
    const subdirs = entries.filter(e => e.kind === 'dir' && !SKIP_DIR(e.name));
    const marked = entries.some(e => e.kind === 'file' && e.name === GROUP_MARKER);
    if (dir !== root) {
      if (images > 0 || (!subdirs.length && !marked)) {
        out.datasets.push({ path: toRel(root, dir), images });
        return; // a dataset's subfolders are part of it
      }
      out.groups.push(toRel(root, dir));
    }
    if (depth >= MAX_DEPTH) return;
    await Promise.all(subdirs.map(d => walk(path.join(dir, d.name), depth + 1, [...parents, real])));
  };
  await walk(root, 0, []);
  const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  out.datasets.sort((a, b) => byName(a.path, b.path));
  out.groups.sort(byName);
  return out;
}

// a folder name typed by the user: no separators or characters Windows refuses, no dots at the ends
export const cleanFolderName = (name: string) =>
  String(name ?? '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '');
