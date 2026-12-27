// DUAL BUILD: training names. The user types the start (character and version, e.g. 'Lexi_v03');
// AITK appends a short code of the job's real settings, so the name can't drift from what trained:
//
//   Lexi_v03_RK8814_A4Sig      (checkpoints by epoch: Lexi_v03_RK8814_A4Sig_02, _05, …)
//            │││││└ save dtype: 4 = fp16 (and bf16), 8 = fp32
//            ││││└ LoKr factor as in the config ÷4 (0 = auto, or not a whole number)
//            │││└ alpha ÷4
//            ││└ linear ÷4
//            │└ network: K = LoKr, L = LoRA
//            └ model: R = Raw, T = Turbo
//   A4Sig: optimizer (A4 = automagic4 …) + timestep type (Sig = sigmoid …)

const OPTIMIZERS: Record<string, string> = {
  adafactor: 'AF',
  adam: 'AD',
  adamw: 'AW',
  adamw8bit: 'AW8',
  automagic: 'A1',
  automagic2: 'A2',
  automagic3: 'A3',
  automagic4: 'A4',
  automagic5: 'A5',
  prodigyopt: 'P',
  prodigy: 'P',
  prodigy8bit: 'P8',
};
const TIMESTEPS: Record<string, string> = { sigmoid: 'Sig', linear: 'Lin', shift: 'Shf', weighted: 'Wtd' };

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : '');

// a value ÷4 as written in the name: a whole number, else 0 (auto / unset / not a multiple of 4)
const quarter = (v: any) => {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) return '0';
  const q = n / 4;
  return Number.isInteger(q) ? String(q) : '0';
};

// the settings code of a job's process config: 'RK8814_A4Sig'
export function settingsCode(proc: any): string {
  const model = String(proc?.model?.arch ?? '').includes('turbo') ? 'T' : 'R';
  const type = String(proc?.network?.type ?? 'lora').toLowerCase();
  const net = type === 'lokr' ? 'K' : type === 'lora' ? 'L' : cap(type).slice(0, 1);
  const n = proc?.network ?? {};
  const dtype = /32/.test(String(proc?.save?.dtype ?? '')) ? '8' : '4';
  const digits = `${quarter(n.linear)}${quarter(n.linear_alpha ?? n.linear)}${quarter(n.lokr_factor)}${dtype}`;
  const optName = String(proc?.train?.optimizer ?? '').toLowerCase();
  const opt = OPTIMIZERS[optName] ?? cap(optName).slice(0, 3);
  const tsName = String(proc?.train?.timestep_type ?? '').toLowerCase();
  const ts = TIMESTEPS[tsName] ?? cap(tsName).slice(0, 3);
  return `${model}${net}${digits}_${opt}${ts}`;
}

// a name's settings code at its end ('_RK8814_A4Sig'), as this file writes it
const CODE_AT_END = /_[RT][A-Z]\d{4,8}_[A-Za-z0-9]+$/;

// the part the user typed: the name without its settings code
export const nameBase = (name: string) => (name ?? '').replace(CODE_AT_END, '');

// the full name: what the user typed + the settings code ('' while nothing is typed)
export const fullName = (base: string, proc: any) => {
  const b = (base ?? '').trim().replace(/_+$/, '');
  return b ? `${b}_${settingsCode(proc)}` : '';
};

// "last: Lexi_v02": the highest version used for this character (the part before the first
// underscore) among names ever used; null when there's none
export function lastVersion(typed: string, names: string[]): string | null {
  const character = (typed ?? '').split('_')[0].trim().toLowerCase();
  if (!character) return null;
  let best: { v: number; text: string } | null = null;
  for (const name of names) {
    const m = name.match(/^([^_]+)_v(\d+)/i);
    if (!m || m[1].toLowerCase() !== character) continue;
    const v = parseInt(m[2], 10);
    if (!best || v > best.v) best = { v, text: `${m[1]}_v${m[2]}` };
  }
  return best?.text ?? null;
}
