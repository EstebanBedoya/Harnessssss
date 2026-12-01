import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { branchOf, listTeamStates, loadTeamState, orchDirs, teamsOf, worktreePath } from './team.mjs';
import { writeJson } from './store.mjs';
import { describeHolder, withGateLock } from './lock.mjs';
import { derivedTeamDeps } from './taskgraph.mjs';

// Tren de merges: solo el orquestador integra, en local y en orden de dependencias (`profile.teams.<t>.dependsOn`).
// Cada merge es --no-ff, el único conflicto que se resuelve solo es `.harness/backlog.json` (se unen las tareas de ambos lados)
// y después de cada merge corre el gate completo. Nunca hace push. Si algo falla, el tren se detiene y dice dónde.

const BACKLOG = '.harness/backlog.json';

const git = (cwd, args, opts = {}) => spawnSync('git', args, { cwd, encoding: 'utf8', ...opts });
const gitOk = (cwd, args) => {
  const r = git(cwd, args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || r.stdout || '').trim().split('\n')[0]}`);
  return r.stdout.trim();
};

// Orden topológico estable (alfabético entre iguales). Solo cuentan las dependencias que están en la lista.
export function orderTeams(names, profile, extraDeps = {}) {
  const teams = teamsOf(profile);
  const depsOf = (n) => [...new Set([...(teams[n]?.dependsOn || []), ...(extraDeps[n] || [])])];
  const left = new Set(names);
  const out = [];
  while (left.size) {
    const ready = [...left].sort().filter((n) => depsOf(n).filter((d) => left.has(d)).length === 0);
    if (!ready.length) throw new Error(`dependencias circulares entre equipos: ${[...left].sort().join(', ')}${Object.keys(extraDeps).length ? ' (incluye las deducidas de `harness deps`: revisa el grafo o integra por partes con --teams)' : ''}`);
    out.push(ready[0]);
    left.delete(ready[0]);
  }
  return out;
}

// Une dos versiones de backlog.json: todas las tareas de ambos lados. Si la misma tarea difiere, gana la que tiene más historial; empate = conflicto real.
export function mergeBacklogs(ours, theirs) {
  const tasks = { ...(ours.tasks || {}) };
  for (const [id, t] of Object.entries(theirs.tasks || {})) {
    const mine = tasks[id];
    if (!mine || JSON.stringify(mine) === JSON.stringify(t)) { tasks[id] = t; continue; }
    const a = mine.history?.length ?? 0; const b = t.history?.length ?? 0;
    if (a === b) throw new Error(`la tarea ${id} cambió distinto en ambas ramas con el mismo historial`);
    if (b > a) tasks[id] = t;
  }
  return { ...ours, ...theirs, tasks };
}

const conflicted = (root) => git(root, ['diff', '--name-only', '--diff-filter=U']).stdout.split('\n').filter(Boolean);

function resolveBacklogConflict(root) {
  const show = (stage) => { const r = git(root, ['show', `:${stage}:${BACKLOG}`]); return r.status === 0 ? JSON.parse(r.stdout) : { tasks: {} }; };
  const merged = mergeBacklogs(show(2), show(3));
  writeJson(join(root, BACKLOG), merged);
  gitOk(root, ['add', BACKLOG]);
}

// Qué impide integrar a este equipo ahora. Vacío = listo.
export function readiness(root, profile, team, { report }) {
  const why = [];
  const st = loadTeamState(root, team);
  if (!st) return [`el equipo ${team} no fue lanzado con \`harness team up\``];
  if (report?.status !== 'ready') why.push(`su reporte es ${report?.status ?? 'inexistente'}, no ready`);
  if (report?.gate !== 'pass') why.push(`su gate reportado es ${report?.gate ?? '—'}`);
  const wtBacklog = join(worktreePath(root, team), BACKLOG);
  if (existsSync(wtBacklog) && report?.task) {
    try {
      const t = JSON.parse(readFileSync(wtBacklog, 'utf8')).tasks?.[report.task];
      if (!t) why.push(`la tarea ${report.task} no está en su backlog`);
      else if (t.status !== 'done') why.push(`la tarea ${report.task} está ${t.status} en su backlog: solo el script la marca done`);
    } catch { why.push('su backlog es ilegible'); }
  }
  const wt = worktreePath(root, team);
  if (existsSync(wt) && git(wt, ['status', '--porcelain', '--untracked-files=no']).stdout.trim()) why.push('su worktree tiene cambios sin commitear');
  return why;
}

const readReport = (root, team) => { try { return JSON.parse(readFileSync(join(orchDirs(root).reports, `${team}.json`), 'utf8')); } catch { return null; } };

const isMerged = (root, integration, team) => git(root, ['merge-base', '--is-ancestor', branchOf(team), integration]).status === 0;

const defaultGate = (root, profile) => {
  if (!profile.gate?.cmd) return { pass: false, tail: 'sin gate configurado (gate.cmd)' };
  const cmd = [profile.gate.cmd, profile.gate.typecheckCmd].filter(Boolean).join(' && ');
  const locked = withGateLock(root, profile, () => spawnSync(cmd, { cwd: root, shell: true, encoding: 'utf8', timeout: profile.gate.timeoutMs }), { label: `merge-train ${root}`, onWait: (h) => console.error(`gate: esperando a ${describeHolder(h)}…`) });
  if (!locked.ran) return { pass: false, tail: `gate ocupado: ${describeHolder(locked.holder)}` };
  const r = locked.result;
  return { pass: r.status === 0, tail: `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').slice(-15).join('\n') };
};

// Prevé conflictos sin tocar nada (git ≥ 2.38). null = no se pudo saber.
export function predictConflicts(root, integration, team) {
  const r = git(root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', integration, branchOf(team)]);
  if (r.status === 0) return [];
  if (r.status === 1) return r.stdout.split('\n').slice(1).filter((l) => l && !l.startsWith('CONFLICT')).filter(Boolean);
  return null;
}

export function mergeTrain(root, profile, { teams = null, dryRun = false, runGate = defaultGate, stamp = () => new Date().toISOString() } = {}) {
  const integration = profile.git?.integration || 'main';
  const cur = gitOk(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (cur !== integration) throw new Error(`hay que estar en la rama de integración (${integration}); estás en ${cur}`);
  if (git(root, ['status', '--porcelain', '--untracked-files=no']).stdout.trim()) throw new Error('el árbol tiene cambios sin commitear: commitea o guarda antes de integrar');

  const candidates = (teams?.length ? teams : listTeamStates(root).filter((s) => !['merged', 'closed'].includes(s.status)).map((s) => s.team));
  const graphDeps = derivedTeamDeps(root); // tareas de un equipo que van después de las de otro
  const order = orderTeams(candidates, profile, graphDeps);
  const steps = [];
  const plan = order.map((team) => {
    const deps = [...new Set([...(teamsOf(profile)[team]?.dependsOn || []), ...(graphDeps[team] || [])])];
    const pending = deps.filter((d) => !order.includes(d) && !isMerged(root, integration, d));
    const why = [...readiness(root, profile, team, { report: readReport(root, team) }), ...pending.map((d) => `depende de ${d}, que aún no está integrado`)];
    return { team, branch: branchOf(team), blocked: why, conflicts: dryRun && !why.length ? predictConflicts(root, integration, team) : undefined };
  });
  if (dryRun) return { integration, dryRun: true, order, plan, merged: [], stopped: null };

  for (const p of plan) {
    if (p.blocked.length) return { integration, order, plan, merged: steps, stopped: { team: p.team, reason: 'not-ready', detail: p.blocked } };
    const before = gitOk(root, ['rev-parse', 'HEAD']);
    const m = git(root, ['merge', '--no-ff', '-m', `merge: team ${p.team}`, p.branch]);
    if (m.status !== 0) {
      const files = conflicted(root);
      let solved = false;
      if (files.length && files.every((f) => f === BACKLOG)) {
        try { resolveBacklogConflict(root); gitOk(root, ['commit', '--no-edit', '-q']); solved = true; } catch (e) { git(root, ['merge', '--abort']); return { integration, order, plan, merged: steps, stopped: { team: p.team, reason: 'conflict', detail: [`backlog.json: ${e.message}`], before } }; }
      }
      if (!solved) {
        git(root, ['merge', '--abort']);
        return { integration, order, plan, merged: steps, stopped: { team: p.team, reason: 'conflict', detail: files.length ? files : [(m.stderr || m.stdout).trim().split('\n')[0]], before } };
      }
    }
    const g = runGate(root, profile);
    if (!g.pass) return { integration, order, plan, merged: steps, stopped: { team: p.team, reason: 'gate-failed', detail: [g.tail], before, note: `el merge de ${p.team} quedó hecho en local; para deshacerlo: git reset --hard ${before}` } };
    const st = loadTeamState(root, p.team);
    if (st) writeJson(join(orchDirs(root).teams, `${p.team}.json`), { ...st, status: 'merged', mergedAt: stamp(), updatedAt: stamp() });
    steps.push({ team: p.team, sha: gitOk(root, ['rev-parse', '--short', 'HEAD']), rebase: order.filter((o) => o !== p.team && !steps.some((s) => s.team === o)) });
  }
  return { integration, order, plan, merged: steps, stopped: null };
}

export function formatTrain(r) {
  const L = [`${r.dryRun ? 'Simulación' : 'Tren'} sobre ${r.integration}: ${r.order.join(' → ') || '(sin equipos)'}`];
  for (const p of r.plan) {
    const flags = [...p.blocked.map((b) => `✗ ${b}`), p.conflicts?.length ? `⚠ conflictos previstos: ${p.conflicts.join(', ')}` : '', p.conflicts === null ? '(conflictos: no se pudo prever)' : ''].filter(Boolean);
    L.push(`  ${p.team.padEnd(12)} ${flags.length ? flags.join('; ') : 'listo'}`);
  }
  for (const s of r.merged) L.push(`merge ok  ${s.team} → ${s.sha}${s.rebase.length ? `   · avisa a ${s.rebase.join(', ')}: rebase antes de su próxima tarea` : ''}`);
  if (r.stopped) {
    L.push(`DETENIDO en ${r.stopped.team}: ${r.stopped.reason}`);
    for (const d of r.stopped.detail) L.push(`  ${d}`);
    if (r.stopped.note) L.push(`  ${r.stopped.note}`);
  } else if (!r.dryRun && r.merged.length) L.push('Nada se empujó: el push es del usuario.');
  return L.join('\n');
}
