// DUAL BUILD: datasets live in folders of any depth; a dataset is named by its path under the
// Datasets folder with '/' ('Krea2/Lexi/A_l3xi_36'), which is also its page address.

// the dataset page of a dataset path (each folder encoded on its own)
export const datasetHref = (rel: string) => `/datasets/${rel.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`;

const norm = (p: string) => p.replace(/[\\/]+/g, '/').replace(/\/+$/, '');

// a dataset's path under the Datasets folder from its absolute folder (a job's folder_path or a
// caption job's job_ref); its last folder name when it isn't inside the Datasets folder
export const datasetRelOfPath = (folder: string, datasetsRoot: string) => {
  const f = norm(folder);
  const root = norm(datasetsRoot);
  if (root && f.toLowerCase().startsWith(root.toLowerCase() + '/')) return f.slice(root.length + 1);
  return f.split('/').pop() || f;
};
