// DUAL BUILD: rename a training and/or change its save location, files included. A job's folder is
// <save location>\<job name>, so changing either one in the database alone loses the folder. This
// moves the folder to its new place, renames every <old name>_* / <old name>.* file in it (LoRAs,
// thumbnails, LoRA Manager's .metadata.json) and points Compare's paths at them, then saves the job.
// Used by Rename (the job's menu) and by Update Job (the edit form). The folder goes first, so a file
// another program holds open stops it before anything changed.
import path from 'path';
import fs from 'fs';
import { Job } from '@prisma/client';
import prisma from '@/server/prisma';
import { getTrainingFolder } from '@/server/settings';
import { clearRootsCache, jobOutputFolder, META_DIR } from '@/server/jobFolders';
import { BUSY, folderExists, folderMapper, remapComparePaths } from '@/server/relocateJobs';

const BAD_NAME = /[<>:"/\\|?*\x00-\x1f]/;
const CROSS_DRIVE =
  "Can't move the folder to another drive from here. Move it in Explorer, then use Rescan locations on the Completed page.";

// why a training name can't be its folder's name, or null when it can. Spaces at either end are
// refused too: Windows keeps a leading space in a folder name, which reads as a different folder
export const nameProblem = (name: string): string | null => {
  if (!name.trim()) return 'The training needs a name';
  if (name !== name.trim()) return `Remove the space at the start or end of "${name}"`;
  if (BAD_NAME.test(name)) return `"${name}" can't contain < > : " / \\ | ? *`;
  if (name.endsWith('.')) return `"${name}" can't end with a dot`;
  if (name.toLowerCase() === META_DIR) return `"${name}" is the name of the folder a job keeps its files in`;
  return null;
};

export type MoveResult =
  | { ok: true; name: string; folder: string | null; warning?: string }
  | { ok: false; status: number; error: string };

// the folder a save location value puts output folders in ('' or not absolute = the Training Folder)
const rootFor = async (saveLocation: string) =>
  path.isAbsolute(saveLocation.trim()) ? path.resolve(saveLocation.trim()) : await getTrainingFolder();

// would `to` move this job's folder? (a new name, or a save location that resolves elsewhere)
export async function moveNeeded(job: Job, to: { name: string; saveLocation: string }): Promise<boolean> {
  const from = await jobOutputFolder(job);
  return path.join(await rootFor(to.saveLocation), to.name) !== from;
}

// the name is used exactly as given (the job saves it untrimmed, so a name with a leading space is a
// folder with a leading space); Rename trims what you type before it gets here
export async function moveJob(job: Job, to: { name?: string; saveLocation?: string }): Promise<MoveResult> {
  const oldName = job.name;
  const name = to.name ?? oldName;
  const problem = name !== oldName ? nameProblem(name) : null;
  if (problem) return { ok: false, status: 400, error: problem };

  const oldFolder = await jobOutputFolder(job);
  const newRoot = to.saveLocation === undefined ? path.dirname(oldFolder) : await rootFor(to.saveLocation);
  const newFolder = path.join(newRoot, name);
  if (newFolder === oldFolder && name === oldName) return { ok: true, name, folder: null };

  if (BUSY.includes(job.status)) return { ok: false, status: 409, error: 'Stop the job before renaming or moving it' };
  if (name !== oldName) {
    const other = await prisma.job.findUnique({ where: { name } });
    if (other && other.id !== job.id) return { ok: false, status: 409, error: `A job named "${name}" already exists` };
  }

  const hasFolder = await folderExists(oldFolder);
  if (hasFolder) {
    // a different folder already there (not just this one with other letter case) is never merged into
    const sameFolder = newFolder.toLowerCase() === oldFolder.toLowerCase();
    if (
      !sameFolder &&
      (await fs.promises.access(newFolder).then(
        () => true,
        () => false,
      ))
    )
      return { ok: false, status: 409, error: `${newFolder} already exists` };
    // a folder can only be renamed in place on its own drive; say so before making anything there
    if (path.parse(newFolder).root.toLowerCase() !== path.parse(oldFolder).root.toLowerCase())
      return { ok: false, status: 409, error: CROSS_DRIVE };
    try {
      await fs.promises.mkdir(newRoot, { recursive: true });
      await fs.promises.rename(oldFolder, newFolder);
    } catch (e: any) {
      const error =
        e?.code === 'EXDEV'
          ? CROSS_DRIVE
          : `Couldn't move the folder (is a file in it open in another program?): ${e?.message ?? e}`;
      return { ok: false, status: 500, error };
    }
  }

  // <old>_<step>.safetensors, its .webp thumbnail and .metadata.json, any other <old>_* / <old>.* file
  const { mapPath, mapDeep, renameFile } = folderMapper(oldFolder, newFolder, oldName, name);
  const failed: string[] = [];
  if (hasFolder && name !== oldName) {
    for (const f of await fs.promises.readdir(newFolder)) {
      const t = renameFile(f);
      if (t !== f)
        await fs.promises.rename(path.join(newFolder, f), path.join(newFolder, t)).catch(() => failed.push(f));
    }
  }

  const cfg = JSON.parse(job.job_config);
  if (cfg?.config) cfg.config.name = name;
  const proc = cfg?.config?.process?.[0];
  if (proc && to.saveLocation !== undefined) proc.save_location = to.saveLocation;
  await prisma.$transaction(async tx => {
    await tx.job.update({
      where: { id: job.id },
      data: { name, job_config: JSON.stringify(cfg), updated_at: job.updated_at },
    });
    await remapComparePaths(tx, oldFolder, mapPath, mapDeep);
  });
  clearRootsCache();

  return {
    ok: true,
    name,
    folder: hasFolder ? newFolder : null,
    ...(failed.length ? { warning: `Renamed, but these files kept the old name: ${failed.join(', ')}` } : {}),
  };
}
