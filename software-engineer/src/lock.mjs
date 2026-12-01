import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

// Un solo gate a la vez entre los worktrees de un repo: comparten lo que el gate usa (Postgres, Redis, puertos).
// El candado vive en el directorio git común, que todos los worktrees comparten; `mkdir` es atómico, así que no hace falta nada más.
// Un candado de un proceso muerto, o más viejo que el gate más largo permitido, se roba.
// Se espera con Atomics.wait porque el gate es síncrono (spawnSync).

export const GATE_LOCK_POLL_MS = 1000;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

export function lockDir(root) {
  const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: root, encoding: 'utf8' });
  if (r.status === 0 && r.stdout.trim()) {
    const common = r.stdout.trim();
    const abs = isAbsolute(common) ? common : resolve(root, common);
    let real = abs; try { real = realpathSync(abs); } catch { /* aún no existe */ }
    return join(real, 'harness-gate.lock');
  }
  return join(root, '.harness', 'gate.lock');
}

const readOwner = (dir) => { try { return JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8')); } catch { return null; } };

// Devuelve { ok:true, release, waitedMs } o { ok:false, holder, waitedMs } al agotar la espera.
export function acquire(dir, { waitMs = 600000, staleMs = 1800000, label = '', pollMs = GATE_LOCK_POLL_MS, now = Date.now, sleep = sleepSync, isAlive = alive, onWait = () => {} } = {}) {
  const start = now();
  let told = false;
  for (;;) {
    try {
      mkdirSync(join(dir, '..'), { recursive: true });
      mkdirSync(dir);
      const owner = { pid: process.pid, ts: now(), label };
      writeFileSync(join(dir, 'owner.json'), JSON.stringify(owner));
      return { ok: true, waitedMs: now() - start, release: () => { if (readOwner(dir)?.pid === process.pid) rmSync(dir, { recursive: true, force: true }); } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const holder = readOwner(dir);
    const dead = holder ? !isAlive(holder.pid) : true; // sin owner.json: se estaba creando; solo se roba si pasa mucho tiempo
    const old = holder ? now() - holder.ts > staleMs : false;
    if (holder ? dead || old : now() - start > pollMs * 3) { rmSync(dir, { recursive: true, force: true }); continue; }
    if (now() - start >= waitMs) return { ok: false, holder, waitedMs: now() - start };
    if (!told) { onWait(holder); told = true; }
    sleep(pollMs);
  }
}

// Corre `fn` con el candado. `gate.lock: false` en el perfil lo desactiva (un repo sin recursos compartidos).
export function withGateLock(root, profile, fn, opts = {}) {
  if (profile.gate?.lock === false) return { ran: true, result: fn(), waitedMs: 0 };
  const timeout = profile.gate?.timeoutMs ?? 600000;
  const lock = acquire(lockDir(root), { waitMs: profile.gate?.lockWaitMs ?? timeout, staleMs: timeout * 2 + 60000, ...opts });
  if (!lock.ok) return { ran: false, holder: lock.holder, waitedMs: lock.waitedMs };
  try { return { ran: true, result: fn(), waitedMs: lock.waitedMs }; } finally { lock.release(); }
}

export const describeHolder = (h) => (h ? `${h.label || 'otro gate'} (pid ${h.pid}, hace ${Math.round((Date.now() - h.ts) / 1000)} s)` : 'otro gate');
