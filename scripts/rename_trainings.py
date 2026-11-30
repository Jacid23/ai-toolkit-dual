"""DUAL BUILD: give existing trainings the new names and checkpoint numbering, from a list you edit.

New names are <what you type>_<settings code>, e.g. Lexi_v03_RK8814_A4Sig (the code is built from the
job's own config, the same way New Job builds it: ui/src/utils/loraName.ts), and checkpoints are
numbered in step order: Lexi_v03_RK8814_A4Sig_01.safetensors, _02 … (the step stays inside each file).

  1. python scripts\\rename_trainings.py --make-list names.csv
       every training, with a guessed new start in the first column (character + version, versions
       counted per character in the order the trainings were made). Fix what it got wrong; empty the
       first column of any training to leave alone.
  2. python scripts\\rename_trainings.py --apply names.csv --dry-run      (shows what would change)
     python scripts\\rename_trainings.py --apply names.csv
       renames each training's folder, its checkpoints (with their .webp thumbnails, LoRA Manager
       .metadata.json and any other files of the same name), the job, and the paths Compare keeps,
       and remembers the new name for New Job's version hint. The database is backed up first.
       Nothing is deleted. A running or queued job, or a name already taken, is skipped.
"""
import argparse
import csv
import json
import os
import re
import sqlite3
import struct
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.environ.get('AITK_DB_PATH') or os.path.join(ROOT, 'aitk_db.db')
BUSY = ('running', 'queued', 'stopping')
HISTORY_KEY = 'JOB_NAME_HISTORY'

# --- settings code (keep in step with ui/src/utils/loraName.ts) --------------------------------
OPTIMIZERS = {'adafactor': 'AF', 'adam': 'AD', 'adamw': 'AW', 'adamw8bit': 'AW8', 'automagic': 'A1',
              'automagic2': 'A2', 'automagic3': 'A3', 'automagic4': 'A4', 'prodigyopt': 'P', 'prodigy': 'P',
              'prodigy8bit': 'P8'}
TIMESTEPS = {'sigmoid': 'Sig', 'linear': 'Lin', 'shift': 'Shf', 'weighted': 'Wtd'}


def _cap(s):
    return s[:1].upper() + s[1:] if s else ''


def _quarter(v):
    try:
        n = float(v)
    except (TypeError, ValueError):
        return '0'
    if n <= 0 or n % 4:
        return '0'
    return str(int(n // 4))


def settings_code(proc):
    model = 'T' if 'turbo' in str((proc.get('model') or {}).get('arch') or '') else 'R'
    n = proc.get('network') or {}
    t = str(n.get('type') or 'lora').lower()
    net = 'K' if t == 'lokr' else 'L' if t == 'lora' else _cap(t)[:1]
    dtype = '8' if '32' in str((proc.get('save') or {}).get('dtype') or '') else '4'
    alpha = n.get('linear_alpha') if n.get('linear_alpha') is not None else n.get('linear')
    digits = f"{_quarter(n.get('linear'))}{_quarter(alpha)}{_quarter(n.get('lokr_factor'))}{dtype}"
    train = proc.get('train') or {}
    opt_name = str(train.get('optimizer') or '').lower()
    ts_name = str(train.get('timestep_type') or '').lower()
    return f"{model}{net}{digits}_{OPTIMIZERS.get(opt_name, _cap(opt_name)[:3])}{TIMESTEPS.get(ts_name, _cap(ts_name)[:3])}"


# --- a training's folder and checkpoints ---------------------------------------------------------
def job_folder(db, name, cfg):
    loc = str(((cfg.get('config') or {}).get('process') or [{}])[0].get('save_location') or '').strip()
    if not os.path.isabs(loc):
        row = db.execute("SELECT value FROM Settings WHERE key='TRAINING_FOLDER'").fetchone()
        loc = row[0] if row and row[0] else os.path.join(ROOT, 'output')
    return os.path.join(loc, name)


def checkpoint_step(path):
    """The step a LoRA holds: its training_info metadata, else a step in its name (4+ digits)."""
    try:
        with open(path, 'rb') as fh:
            n = struct.unpack('<Q', fh.read(8))[0]
            if 0 < n < 100 * 1024 * 1024:
                meta = json.loads(fh.read(n)).get('__metadata__') or {}
                step = json.loads(meta.get('training_info') or '{}').get('step')
                if isinstance(step, int):
                    return step
    except Exception:
        pass
    m = re.search(r'_(\d{4,})\.safetensors$', path)
    return int(m.group(1)) if m else None


def plan_files(folder, old, new):
    """[(old file, new file)] for a training folder: checkpoints renumbered _01, _02 … in step order
    (each with its same-named .webp / .metadata.json / … files), any other <old>_* / <old>.* file
    just takes the new name."""
    names = os.listdir(folder) if os.path.isdir(folder) else []
    ckpt_re = re.compile(r'^' + re.escape(old) + r'(_\d+)?\.safetensors$')
    ckpts = []
    for f in names:
        m = ckpt_re.match(f)
        if m:
            step = checkpoint_step(os.path.join(folder, f))
            # the final save (no number) sorts after a checkpoint of the same step
            ckpts.append((step if step is not None else 1 << 40, 1 if m.group(1) is None else 0, f))
    ckpts.sort()
    moves, done = [], set()
    for i, (_, _, f) in enumerate(ckpts, 1):
        stem, new_stem = f[: -len('.safetensors')], f'{new}_{i:02d}'
        for g in names:
            if g == f or g.startswith(stem + '.'):
                moves.append((g, new_stem + g[len(stem):]))
                done.add(g)
    for g in names:
        if g not in done and (g.startswith(old + '_') or g.startswith(old + '.')) and old != new:
            moves.append((g, new + g[len(old):]))
    return [(a, b) for a, b in moves if a != b]


# --- guesses for the list ------------------------------------------------------------------------
PREFIX = re.compile(r'^(?:A\d*\$?sig[_ ]+|A2sig[_ ]+|A\s*-\s*)', re.I)


def guess_character(name):
    n = re.sub(r'_copy$', '', name)
    m = re.search(r'[_ -]v(\d+)', n, re.I)
    head = n[: m.start()] if m else n
    head = PREFIX.sub('', head)
    head = re.split(r'\s+-\s+', head)[0]  # 'US - FRL3232…' style: the part before the settings
    head = re.sub(r'[_ -]+(?:F?[RT]?L?K?[-_]?\d[\d.\-]*)$', '', head)  # trailing settings code
    head = re.sub(r'[\s.-]+', '_', head).strip('_')
    return head or n


def make_list(db, out):
    rows = db.execute("SELECT id, name, status, created_at, job_config FROM Job WHERE job_type='train' "
                      "ORDER BY created_at").fetchall()
    counter = {}
    lines = []
    for jid, name, status, created, cfg in rows:
        cfg = json.loads(cfg)
        proc = ((cfg.get('config') or {}).get('process') or [{}])[0]
        character = guess_character(name)
        counter[character.lower()] = counter.get(character.lower(), 0) + 1
        start = f'{character}_v{counter[character.lower()]:02d}'
        folder = job_folder(db, name, cfg)
        n_ckpt = len([f for f in os.listdir(folder) if f.endswith('.safetensors')]) if os.path.isdir(folder) else 0
        lines.append({
            'new_start': start,
            'current_name': name,
            'settings_code': settings_code(proc),
            'made': time.strftime('%Y-%m-%d', time.localtime(created / 1000)) if isinstance(created, (int, float)) else str(created)[:10],
            'status': status,
            'loras': n_ckpt,
            'folder': folder,
        })
    with open(out, 'w', newline='', encoding='utf-8-sig') as fh:
        w = csv.DictWriter(fh, fieldnames=list(lines[0].keys()) if lines else ['new_start', 'current_name'])
        w.writeheader()
        w.writerows(lines)
    print(f'{len(lines)} trainings written to {out}')
    print('Edit the new_start column (character_vNN); empty it to leave a training alone. The settings')
    print('code is added after it. Then run with --apply.')


# --- apply ---------------------------------------------------------------------------------------
def remap_compare(db, old_folder, new_folder, file_map):
    def map_path(p):
        if not isinstance(p, str):
            return p
        if os.path.normcase(p) == os.path.normcase(old_folder):
            return new_folder
        prefix = old_folder + os.sep
        if not os.path.normcase(p).startswith(os.path.normcase(prefix)):
            return p
        rest = p[len(prefix):]
        return os.path.join(new_folder, rest if os.sep in rest else file_map.get(rest, rest))

    def map_deep(v):
        if isinstance(v, str):
            return map_path(v)
        if isinstance(v, list):
            return [map_deep(x) for x in v]
        if isinstance(v, dict):
            return {k: map_deep(x) for k, x in v.items()}
        return v

    n = 0
    for cid, lora, image in db.execute('SELECT id, lora_path, image_path FROM CompareCell').fetchall():
        nl, ni = map_path(lora), map_path(image)
        if nl != lora or ni != image:
            db.execute('UPDATE CompareCell SET lora_path=?, image_path=? WHERE id=?', (nl, ni, cid))
            n += 1
    needle = json.dumps(old_folder)[1:-1]
    for cmp_id, data in db.execute('SELECT id, data FROM Comparison').fetchall():
        if needle in data:
            db.execute('UPDATE Comparison SET data=? WHERE id=?', (json.dumps(map_deep(json.loads(data))), cmp_id))
            n += 1
    return n


def record_name(db, name):
    row = db.execute('SELECT value FROM Settings WHERE key=?', (HISTORY_KEY,)).fetchone()
    try:
        names = json.loads(row[0]) if row else []
    except Exception:
        names = []
    if name not in names:
        names.append(name)
        if row:
            db.execute('UPDATE Settings SET value=? WHERE key=?', (json.dumps(names), HISTORY_KEY))
        else:
            db.execute('INSERT INTO Settings (key, value) VALUES (?, ?)', (HISTORY_KEY, json.dumps(names)))


def apply(db, path, dry):
    with open(path, newline='', encoding='utf-8-sig') as fh:
        rows = [r for r in csv.DictReader(fh) if (r.get('new_start') or '').strip()]
    taken = {r[0] for r in db.execute('SELECT name FROM Job')}
    wanted = {}
    failed = 0
    for r in rows:
        old = r['current_name']
        job = db.execute('SELECT id, status, job_config FROM Job WHERE name=?', (old,)).fetchone()
        if not job:
            print(f'SKIP {old}: no job with that name')
            continue
        jid, status, cfg_text = job
        cfg = json.loads(cfg_text)
        proc = ((cfg.get('config') or {}).get('process') or [{}])[0]
        start = r['new_start'].strip().rstrip('_')
        if re.search(r'[<>:"/\\|?*]', start):
            print(f'SKIP {old}: "{start}" has a character a folder name can\'t')
            failed += 1
            continue
        new = f'{start}_{settings_code(proc)}'
        if status in BUSY:
            print(f'SKIP {old}: it is {status}')
            failed += 1
            continue
        if new != old and (new in taken or new.lower() in wanted):
            print(f'SKIP {old}: "{new}" is already taken')
            failed += 1
            continue
        wanted[new.lower()] = old
        old_folder = job_folder(db, old, cfg)
        new_folder = os.path.join(os.path.dirname(old_folder), new)
        has_folder = os.path.isdir(old_folder)
        if has_folder and new != old and os.path.exists(new_folder) and os.path.normcase(new_folder) != os.path.normcase(old_folder):
            print(f'SKIP {old}: {new_folder} already exists')
            failed += 1
            continue
        moves = plan_files(old_folder, old, new) if has_folder else []
        print(f'== {old}\n   -> {new}' + ('' if has_folder else '   (no folder: job only)'))
        for a, b in moves:
            if a.endswith('.safetensors'):
                print(f'      {a} -> {b}')
        print(f'      + {sum(1 for a, _ in moves if not a.endswith(".safetensors"))} thumbnail / metadata files')
        if dry:
            continue
        # files first (two passes, so a new name never meets an old one), then the folder; a rename
        # that fails (a file open in another program) puts back everything done for this training
        done = []
        try:
            # no leading dot: the NAS marks dot-named files hidden and the flag sticks after the rename back
            tmp = [(a, f'renaming-{i}-{b}', b) for i, (a, b) in enumerate(moves)]
            for a, t, _ in tmp:
                os.rename(os.path.join(old_folder, a), os.path.join(old_folder, t))
                done.append((a, t))
            for a, t, b in tmp:
                os.rename(os.path.join(old_folder, t), os.path.join(old_folder, b))
                done[done.index((a, t))] = (a, b)
            if has_folder and new != old:
                # LoRA Manager (ComfyUI) opens freshly renamed LoRAs to read them, which blocks the
                # folder rename for a few seconds; wait it out
                for attempt in range(20):
                    try:
                        os.rename(old_folder, new_folder)
                        break
                    except PermissionError:
                        if attempt == 19:
                            raise
                        time.sleep(1.5)
        except OSError as e:
            for a, now in reversed(done):
                try:
                    os.rename(os.path.join(old_folder, now), os.path.join(old_folder, a))
                except OSError:
                    print(f'   could not put back {now} -> {a}')
            print(f'   FAILED (left as it was): {e} (is a file open in another program?)')
            failed += 1
            continue
        if isinstance(cfg.get('config'), dict):
            cfg['config']['name'] = new
        db.execute('BEGIN IMMEDIATE')
        db.execute('UPDATE Job SET name=?, job_config=? WHERE id=?', (new, json.dumps(cfg), jid))
        n = remap_compare(db, old_folder, new_folder, dict(moves))
        record_name(db, new)
        db.execute('COMMIT')
        taken.discard(old)
        taken.add(new)
        if n:
            print(f'   Compare: {n} saved path(s) updated')
    return failed


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument('--make-list', metavar='CSV')
    g.add_argument('--apply', metavar='CSV')
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()
    db = sqlite3.connect(DB_PATH, timeout=30)
    db.isolation_level = None
    if args.make_list:
        make_list(db, args.make_list)
        return
    if not args.dry_run:
        backup = os.path.splitext(DB_PATH)[0] + time.strftime('.backup-%Y%m%d-%H%M%S-rename.db')
        with sqlite3.connect(backup) as out:
            db.backup(out)
        print(f'database backed up to {backup}')
    sys.exit(1 if apply(db, args.apply, args.dry_run) else 0)


if __name__ == '__main__':
    main()
