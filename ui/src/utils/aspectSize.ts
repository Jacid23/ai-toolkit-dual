// DUAL BUILD: sample size as aspect ratio + size (1k / 2k / 4k), the way the "Aspect Ratio Size
// Selector" node (comfyui-utils-nodes, AspectRatioSizeNodeOfUtils) picks it: a base resolution per
// ratio times the size's multiplier, rounded down to a multiple of 16. 'auto' = the width × height
// given. Shared by the job form and the server (no server imports here). The keys are the node's
// own option values, so they go into a workflow's selector node as they are.

export const ASPECT_RATIOS: Record<string, [number, number]> = {
  '1:1': [1024, 1024],
  '1:2': [704, 1408],
  '3:5': [768, 1280],
  '5:3': [1280, 768],
  '2:1': [1408, 704],
  '3:1': [1728, 576],
  '1:3': [576, 1728],
  '2:3': [832, 1216],
  '3:2': [1216, 832],
  '3:4': [896, 1152],
  '4:3': [1152, 896],
  '9:16': [768, 1344],
  '16:9': [1344, 768],
  '9:21': [640, 1536],
  '21:9': [1536, 640],
};

export const SIZE_MULTIPLIERS: Record<string, number> = { '1k': 1, '2k': 2, '4k': 4 };

export const AUTO = 'auto';
export const DEFAULT_SIZE = '1k';
export const DIVISIBLE_BY = 16;

export const isRatio = (v: any): v is string => typeof v === 'string' && v in ASPECT_RATIOS;
export const isSize = (v: any): v is string => typeof v === 'string' && v in SIZE_MULTIPLIERS;

const snap = (v: number, by: number) => Math.max(by, Math.floor(v / by) * by);

// The pixels a ratio + size come to; 'auto' (or no ratio) = width × height as given.
export function resolveSize(
  ratio: string | undefined | null,
  size: string | undefined | null,
  width: number,
  height: number,
  divisibleBy: number = DIVISIBLE_BY,
): { width: number; height: number } {
  if (!isRatio(ratio)) return { width, height };
  const [w, h] = ASPECT_RATIOS[ratio];
  const m = SIZE_MULTIPLIERS[isSize(size) ? size : DEFAULT_SIZE];
  return divisibleBy > 1
    ? { width: snap(w * m, divisibleBy), height: snap(h * m, divisibleBy) }
    : { width: Math.floor(w * m), height: Math.floor(h * m) };
}
