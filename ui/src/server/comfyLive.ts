// DUAL BUILD — live previews of training samples while ComfyUI renders them.
//
// ComfyUI streams a sampler's denoising preview (and its step progress) over its websocket, to
// the client that queued the prompt. aitk queues every sample prompt under its own client id with
// a per-prompt preview method, keeps one websocket open to each ComfyUI that has samples of ours
// in flight, and holds the latest frame + step of each prompt here for the Sample Queue page and
// the job's Samples tab. Nothing in the workflow is needed (no preview node); with no websocket
// the samples render exactly as before, just without a preview. In memory only.

export type LiveFrame = {
  value: number; // sampler step done
  max: number; // sampler steps
  frame: Buffer | null;
  mime: string;
  version: number; // bumps on every new frame (cache-busts the <img>)
  at: number;
};

type Conn = { ws: WebSocket; ready: Promise<boolean>; running: string | null; retry?: ReturnType<typeof setTimeout> };

const gs = globalThis as any; // every route bundle shares the same sockets and frames
export const LIVE_CLIENT_ID: string = (gs.__aitkLiveClientId ??= `aitk-${Math.random().toString(36).slice(2, 10)}`);
const conns: Map<string, Conn> = (gs.__aitkLiveConns ??= new Map());
const frames: Map<string, LiveFrame> = (gs.__aitkLiveFrames ??= new Map());
const wanted: Map<string, () => boolean> = (gs.__aitkLiveWanted ??= new Map());

// taesd when the ComfyUI has the model's tiny decoder (models/vae_approx), else ComfyUI falls
// back to latent2rgb by itself
export const LIVE_EXTRA_DATA = { preview_method: 'taesd' };

const PREVIEW_IMAGE = 1; // ComfyUI BinaryEventTypes.PREVIEW_IMAGE: [event u32][format u32: 1 jpeg, 2 png][bytes]

export const liveFrame = (comfyId: string) => frames.get(comfyId) ?? null;
export const dropLive = (comfyId: string) => void frames.delete(comfyId);

const entry = (id: string): LiveFrame => {
  let f = frames.get(id);
  if (!f) frames.set(id, (f = { value: 0, max: 0, frame: null, mime: 'image/jpeg', version: 0, at: Date.now() }));
  f.at = Date.now();
  return f;
};

// frames nobody collected (aitk lost track of the prompt) go after 15 minutes
const prune = () => {
  const old = Date.now() - 15 * 60 * 1000;
  for (const [id, f] of Array.from(frames)) if (f.at < old) frames.delete(id);
};

const wsUrl = (server: string) =>
  `${server.replace(/^http/i, 'ws').replace(/\/+$/, '')}/ws?clientId=${encodeURIComponent(LIVE_CLIENT_ID)}`;

function connect(server: string): Conn {
  const ws = new WebSocket(wsUrl(server));
  ws.binaryType = 'arraybuffer';
  let settle: (ok: boolean) => void = () => {};
  const ready = new Promise<boolean>(r => (settle = r));
  const conn: Conn = { ws, ready, running: null };
  const timer = setTimeout(() => settle(false), 3000);
  ws.addEventListener('open', () => {
    clearTimeout(timer);
    settle(true);
  });
  ws.addEventListener('message', ev => {
    try {
      if (typeof ev.data === 'string') {
        const m = JSON.parse(ev.data);
        const d = m?.data ?? {};
        if (m?.type === 'executing') {
          conn.running = d.node == null ? null : (d.prompt_id ?? conn.running);
        } else if (m?.type === 'execution_start') {
          conn.running = d.prompt_id ?? conn.running;
        } else if (m?.type === 'progress' && d.prompt_id) {
          conn.running = d.prompt_id;
          const f = entry(d.prompt_id);
          f.value = Number(d.value) || 0;
          f.max = Number(d.max) || 0;
        }
        return;
      }
      const buf = Buffer.from(ev.data as ArrayBuffer);
      if (buf.length < 8 || buf.readUInt32BE(0) !== PREVIEW_IMAGE || !conn.running) return;
      const f = entry(conn.running);
      f.mime = buf.readUInt32BE(4) === 2 ? 'image/png' : 'image/jpeg';
      f.frame = buf.subarray(8);
      f.version++;
      prune();
    } catch {}
  });
  const gone = () => {
    clearTimeout(timer);
    settle(false);
    if (conns.get(server) !== conn) return;
    conns.delete(server);
    // still rendering samples there: come back (a ComfyUI restart, a dropped connection)
    if (wanted.get(server)?.()) conn.retry = setTimeout(() => ensureLive(server).catch(() => {}), 3000);
  };
  ws.addEventListener('close', gone);
  ws.addEventListener('error', gone);
  return conn;
}

// Open (or reuse) the websocket to this ComfyUI before queuing on it, so the first frames aren't
// missed. stillWanted says whether samples of ours are still in flight there: the socket closes
// once none are. Never throws; false = no live previews this time.
export async function ensureLive(server: string, stillWanted?: () => boolean): Promise<boolean> {
  if (typeof WebSocket === 'undefined') return false;
  const url = server.replace(/\/+$/, '');
  if (stillWanted) wanted.set(url, stillWanted);
  let c = conns.get(url);
  if (!c || c.ws.readyState === WebSocket.CLOSING || c.ws.readyState === WebSocket.CLOSED) {
    try {
      c = connect(url);
    } catch {
      return false;
    }
    conns.set(url, c);
  }
  return c.ready;
}

// After a batch: close sockets with nothing of ours left to watch
export function releaseLive() {
  for (const [url, c] of Array.from(conns)) {
    if (wanted.get(url)?.()) continue;
    conns.delete(url);
    if (c.retry) clearTimeout(c.retry);
    try {
      c.ws.close();
    } catch {}
  }
}
