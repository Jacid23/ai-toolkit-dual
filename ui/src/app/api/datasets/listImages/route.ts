import { NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getDatasetsRoot } from '@/server/settings';
import { resolveDataset } from '@/server/datasets';

export async function POST(request: Request) {
  const datasetsPath = await getDatasetsRoot();
  const body = await request.json();
  const { datasetName } = body;
  if (typeof datasetName !== 'string' || datasetName.trim() === '') {
    return NextResponse.json({ error: 'Invalid dataset name' }, { status: 400 });
  }
  // dual build: a dataset at any depth (its path under the Datasets folder), never outside it
  const datasetFolder = await resolveDataset(datasetName);
  if (!datasetFolder) {
    return NextResponse.json({ error: 'Invalid dataset name' }, { status: 400 });
  }

  try {
    // Check if folder exists
    try {
      await fs.promises.access(datasetFolder);
    } catch {
      return NextResponse.json({ error: `Folder '${datasetName}' not found` }, { status: 404 });
    }

    // Find all images recursively
    const imageFiles = await findImagesRecursively(datasetFolder);

    // Sort server-side so the client doesn't have to sort large lists
    imageFiles.sort((a, b) => a.localeCompare(b));

    // Send a single shared root plus each file's sub-path, rather than repeating the full
    // absolute path (and an "img_path" key) on every entry. The root carries the trailing
    // OS separator so the client rebuilds the native path with a plain concat (root + subPath),
    // keeping correct paths on Windows, macOS, and Linux without any separator logic client-side.
    const root = datasetFolder + path.sep;
    const result = imageFiles.map(imgPath => imgPath.slice(root.length));

    // DUAL BUILD: sent uncompressed. Next (15.5.31) drops a route's own Content-Encoding header, so a
    // body compressed here reaches the browser as unreadable bytes.
    return NextResponse.json({ root, images: result });
  } catch (error) {
    console.error('Error finding images:', error);
    return NextResponse.json({ error: 'Failed to process request' }, { status: 500 });
  }
}

/**
 * Recursively finds all image files in a directory and its subdirectories
 * @param dir Directory to search
 * @returns Array of absolute paths to image files
 */
async function findImagesRecursively(dir: string, visited: Set<string> = new Set()): Promise<string[]> {
  // realpath guard so symlink cycles can't recurse forever
  const real = await fs.promises.realpath(dir).catch(() => dir);
  if (visited.has(real)) return [];
  visited.add(real);

  const imageExtensions = ['.png', '.jpg', '.jpeg', '.webp', '.mp4', '.avi', '.mov', '.mkv', '.wmv', '.m4v', '.flv', '.mp3', '.wav', '.flac', '.ogg'];
  let results: string[] = [];

  // withFileTypes avoids a separate stat per entry — a big win on large datasets.
  // Async readdir yields between directories so other requests aren't blocked.
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });

  const subdirs: string[] = [];
  for (const entry of entries) {
    const name = entry.name;
    if (name.startsWith('.')) continue;
    const itemPath = path.join(dir, name);

    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      // follow symlinks; broken links are skipped
      const stat = await fs.promises.stat(itemPath).catch(() => null);
      isDir = !!stat?.isDirectory();
      isFile = !!stat?.isFile();
    }

    if (isDir) {
      if (name === '_controls') continue;
      subdirs.push(itemPath);
    } else if (isFile) {
      const ext = path.extname(name).toLowerCase();
      if (imageExtensions.includes(ext)) {
        results.push(itemPath);
      }
    }
  }

  // Recurse into subdirectories concurrently.
  const nested = await Promise.all(subdirs.map(subdir => findImagesRecursively(subdir, visited)));
  for (const list of nested) {
    results = results.concat(list);
  }

  return results;
}
