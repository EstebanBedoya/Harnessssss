import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { acquire } from './lock.mjs';
import { orchDirs, teamsOf } from './team.mjs';

// Registro de decisiones del orquestador: `decisions.jsonl` es la fuente (una línea por decisión) y `decisions.md` es su vista legible.
// Lo escribe el orquestador, o un planner de equipo desde su worktree (el registro vive en la carpeta del orquestador).
//
// Lo que la política reserva al usuario (push, deploy, merge a la rama de integración, gasto nuevo, borrar datos) solo se registra
// con `--by user`: el registro lo exige para que nadie lo anote como "aprobado" sin decirlo. Es un registro, no una autenticación:
// no puede comprobar que el usuario de verdad lo dijo.

export const KINDS = ['contract', 't2', 'scope', 'design', 'dependency', 'other', 'push', 'deploy', 'merge', 'spend', 'delete-data'];
export const USER_ONLY = ['push', 'deploy', 'merge', 'spend', 'delete-data'];
export const STATUSES = ['approved', 'proposed', 'rejected'];

const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const jsonl = (root) => join(orchDirs(root).base, 'decisions.jsonl');

// Un worktree de equipo escribe en el registro del orquestador.
export function resolveContext(cwd) {
  const mark = readJson(join(cwd, '.harness', 'team.json'));
  return { root: mark?.orchestratorRoot ? resolve(mark.orchestratorRoot) : resolve(cwd), team: mark?.team ?? null };
}

export function readDecisions(root) {
  const f = jsonl(root);
  if (!existsSync(f)) return [];
  return readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

export function renderMarkdown(rows) {
  const L = ['# Decisiones', '', 'Generado desde `decisions.jsonl` (`harness decision add|list`); no se edita a mano.', ''];
  for (const d of [...rows].reverse()) {
    L.push(`## ${d.id} · ${d.ts.slice(0, 10)} · ${d.team ?? 'orquestador'} · ${d.kind} · ${d.status} (${d.by})`, '', d.decision, '');
    L.push(`- Por qué: ${d.why}`);
    if (d.alternative) L.push(`- Alternativa descartada: ${d.alternative}`);
    if (d.ref) L.push(`- Referencia: ${d.ref}`);
    if (d.notify?.length) L.push(`- Avisar a: ${d.notify.join(', ')}`);
    L.push('');
  }
  return `${L.join('\n').trimEnd()}\n`;
}

export function addDecision(cwd, profile, { decision, why, alternative = null, kind = 'other', status = 'approved', by = null, team = null, ref = null, stamp = () => new Date().toISOString() }) {
  const ctx = resolveContext(cwd);
  if (!decision || !String(decision).trim()) throw new Error('falta --decision');
  if (!why || !String(why).trim()) throw new Error('falta --why: una decisión sin motivo no sirve dentro de seis meses');
  if (!KINDS.includes(kind)) throw new Error(`kind inválido: ${kind} (${KINDS.join('|')})`);
  if (!STATUSES.includes(status)) throw new Error(`status inválido: ${status} (${STATUSES.join('|')})`);
  const who = by || (ctx.team ? `planner:${ctx.team}` : 'orchestrator');
  if (USER_ONLY.includes(kind) && who !== 'user') throw new Error(`"${kind}" es del usuario, no del orquestador ni de un planner: pregúntale y regístralo con --by user`);
  const t = team || ctx.team;
  if (t && !teamsOf(profile)[t]) throw new Error(`equipo desconocido: ${t}`);

  const o = orchDirs(ctx.root);
  mkdirSync(o.base, { recursive: true });
  const lock = acquire(join(o.base, 'decisions.lock'), { waitMs: 10000, staleMs: 60000, label: 'decision add' });
  if (!lock.ok) throw new Error('el registro está ocupado por otro proceso; reintenta');
  try {
    const rows = readDecisions(ctx.root);
    const id = `D${String(rows.length + 1).padStart(3, '0')}`;
    // Un cambio de contrato afecta a todos los demás equipos: queda dicho quién debe enterarse.
    const notify = kind === 'contract' && status === 'approved' ? Object.keys(teamsOf(profile)).filter((x) => x !== t) : [];
    const row = { id, ts: stamp(), team: t, kind, status, by: who, decision: String(decision).trim(), why: String(why).trim(), ...(alternative ? { alternative: String(alternative).trim() } : {}), ...(ref ? { ref } : {}), ...(notify.length ? { notify } : {}) };
    appendFileSync(jsonl(ctx.root), `${JSON.stringify(row)}\n`);
    writeFileSync(o.decisions, renderMarkdown([...rows, row]));
    return row;
  } finally { lock.release(); }
}

export function listDecisions(cwd, { team = null, kind = null, status = null, limit = null } = {}) {
  const rows = readDecisions(resolveContext(cwd).root).filter((d) => (!team || d.team === team) && (!kind || d.kind === kind) && (!status || d.status === status));
  return limit ? rows.slice(-limit) : rows;
}

export function formatDecisions(rows) {
  if (!rows.length) return 'sin decisiones registradas.';
  return rows.map((d) => `${d.id}  ${d.ts.slice(0, 10)}  ${String(d.team ?? '—').padEnd(10)} ${d.kind.padEnd(10)} ${d.status.padEnd(9)} ${d.decision}${d.notify?.length ? `  → avisar a ${d.notify.join(', ')}` : ''}`).join('\n');
}
