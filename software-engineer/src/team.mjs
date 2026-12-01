import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { installAgents, installRoleSkills } from './init.mjs';
import { dirs, writeJson } from './store.mjs';

// Equipos de planners: el orquestador (sesión principal, dueño del conocimiento del proyecto) lanza un planner por equipo,
// cada uno en su worktree y su rama. El estado vive en archivos (nada en la conversación) para poder reiniciar al orquestador.
//
//   <root>/.harness/orchestrator/POLICY.md          reglas preaprobadas y lo que siempre se pregunta
//   <root>/.harness/orchestrator/briefs/<team>.md   el encargo de cada equipo
//   <root>/.harness/orchestrator/teams/<team>.json  estado del equipo (worktree, rama, panel de Herdr)
//   <root>/.harness/orchestrator/reports/<team>.json último reporte estructurado del planner + historial
//   <worktree>/.harness/team.json                   a qué equipo pertenece ese worktree y dónde está el orquestador

export const TEAM_STATUSES = ['working', 'ready', 'blocked', 'idle'];
export const MAX_TEAMS_DEFAULT = 3; // más equipos convierten al orquestador en cuello de botella

const now = () => new Date().toISOString();

export const orchDirs = (root) => {
  const base = join(root, '.harness', 'orchestrator');
  return { base, policy: join(base, 'POLICY.md'), briefs: join(base, 'briefs'), teams: join(base, 'teams'), reports: join(base, 'reports'), decisions: join(base, 'decisions.md') };
};

export const worktreePath = (root, team) => join(`${resolve(root)}-wt`, team);
export const agentName = (team) => `planner-${team}`;
export const branchOf = (team) => `team/${team}`;

const TEAM_NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;

const readJson = (f, fallback = null) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return fallback; } };

export function defaultPolicy() {
  return `# Política del orquestador

Reglas que los planners de equipo aplican sin preguntar. Todo lo que no esté aquí sube al orquestador con \`harness team report --status blocked\`.

## Se decide solo (queda registrado en decisions.md)
- Diseño interno del equipo, orden de sus tareas, detalles de implementación.
- Rutas T2 dentro de las carpetas del equipo, con revisión independiente.

## Sube al orquestador
- Cambios al contrato compartido (esquema, OpenAPI, paquetes compartidos): el orquestador avisa a los demás equipos.
- Tocar carpetas de otro equipo.
- Cualquier decisión que cambie el alcance de la tarea.

## Siempre se pregunta al usuario
- push, deploy, merge a la rama de integración, gastos nuevos, borrar datos.

## Reglas fijas
- Cada equipo trabaja solo en su worktree y su rama; commits convencionales; sin push.
- Los resultados se escriben en archivos y se reportan con \`harness team report\`; al orquestador le llega una línea con la referencia.
- Un equipo que depende de otro apila su rama sobre la del otro y lo dice en el reporte.
`;
}

export function teamsOf(profile) {
  return profile.teams && typeof profile.teams === 'object' ? profile.teams : {};
}

export const maxTeams = (profile) => profile.orchestrator?.maxTeams ?? MAX_TEAMS_DEFAULT;

export function loadTeamState(root, team) {
  return readJson(join(orchDirs(root).teams, `${team}.json`));
}

export function listTeamStates(root) {
  const d = orchDirs(root).teams;
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => f.endsWith('.json')).sort().map((f) => readJson(join(d, f))).filter(Boolean);
}

const git = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || r.stdout || '').trim().split('\n')[0]}`);
  return r.stdout.trim();
};

const branchExists = (root, branch) => spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: root }).status === 0;

// Crea el worktree del equipo (o reutiliza el que ya existe) y lo deja listo para el harness: perfil, agentes y marca de equipo.
export function prepareWorktree(root, profile, team, { base = null } = {}) {
  const wt = worktreePath(root, team);
  const branch = branchOf(team);
  let created = false;
  if (!existsSync(wt)) {
    mkdirSync(dirname(wt), { recursive: true });
    if (branchExists(root, branch)) git(root, ['worktree', 'add', wt, branch]);
    else git(root, ['worktree', 'add', wt, '-b', branch, ...(base ? [base] : [])]);
    created = true;
  }
  // `.harness/` puede no estar versionado: el worktree necesita el mismo perfil que el proyecto.
  const wtProfile = dirs(wt).profile;
  if (!existsSync(wtProfile) && existsSync(dirs(root).profile)) {
    mkdirSync(dirname(wtProfile), { recursive: true });
    copyFileSync(dirs(root).profile, wtProfile);
  }
  if (existsSync(wtProfile)) {
    installAgents(wt, { profile, name: basename(root) });
    installRoleSkills(wt, profile);
  }
  writeJson(join(wt, '.harness', 'team.json'), { team, orchestratorRoot: resolve(root), branch });
  return { worktree: wt, branch, created };
}

export function initialPrompt(root, team, profile) {
  const o = orchDirs(root);
  const spec = teamsOf(profile)[team] || {};
  const own = (spec.paths || []).length ? `Tus carpetas: ${spec.paths.join(', ')}. No toques otras.` : 'Define con el orquestador qué carpetas son tuyas antes de editar.';
  return [
    `Eres el planner del equipo "${team}" (rama ${branchOf(team)}, worktree ${worktreePath(root, team)}). Trabajas para el orquestador del proyecto, que es dueño del conocimiento y del contrato.`,
    `Lee primero ${o.policy} y tu brief ${join(o.briefs, `${team}.md`)}.`,
    own,
    'Usa el harness normal dentro de tu worktree: `harness task add / next / exec <id>`.',
    'Reporta con `harness team report --status working|ready|blocked --task <id> --gate pass|fail --note "<una línea>"` (nunca pegues contenido: referencias). Lo que no esté en la política es una decisión del orquestador: repórtala como blocked y espera.',
  ].join('\n');
}

// Lanza uno o varios equipos. `hd` es el módulo de Herdr (inyectable); con `useHerdr:false` solo prepara worktree, estado y prompt.
export function teamUp(root, profile, names, { hd = null, useHerdr = true, base = null, briefText = null } = {}) {
  const known = teamsOf(profile);
  for (const n of names) {
    if (!TEAM_NAME.test(n)) throw new Error(`nombre de equipo inválido: ${n} (minúsculas, números y guiones)`);
    if (!known[n]) throw new Error(`equipo desconocido: ${n}. Defínelo en profile.teams (p. ej. \`harness config set teams.${n}.paths '["apps/${n}"]'\`)`);
  }
  const active = listTeamStates(root).filter((s) => s.status !== 'closed').map((s) => s.team);
  const total = new Set([...active, ...names]).size;
  if (total > maxTeams(profile)) throw new Error(`máximo ${maxTeams(profile)} equipos a la vez (hay ${active.length} activos); cierra uno o sube orchestrator.maxTeams`);
  if (useHerdr && !hd?.inHerdr()) throw new Error('hay que correrlo dentro de Herdr (HERDR_ENV=1); o usa --no-herdr para solo preparar el worktree');

  const o = orchDirs(root);
  for (const d of [o.base, o.briefs, o.teams, o.reports]) mkdirSync(d, { recursive: true });
  if (!existsSync(o.policy)) writeFileSync(o.policy, defaultPolicy());

  const results = [];
  for (const team of names) {
    const brief = join(o.briefs, `${team}.md`);
    if (!existsSync(brief)) writeFileSync(brief, briefText?.[team] ?? briefText?.['*'] ?? `# Brief — ${team}\n\n(El orquestador escribe aquí el encargo del equipo antes de lanzarlo.)\n`);
    const prev = loadTeamState(root, team);
    const wt = prepareWorktree(root, profile, team, { base });
    const state = { team, agent: agentName(team), ...wt, paths: teamsOf(profile)[team].paths || [], pane: prev?.pane ?? null, status: 'launching', startedAt: prev?.startedAt ?? now(), updatedAt: now() };
    const prompt = initialPrompt(root, team, profile);
    if (useHerdr) {
      const pane = hd.splitPane(wt.worktree);
      hd.startAgent(state.agent, 'claude', pane);
      hd.promptAsync(state.agent, prompt);
      state.pane = pane;
      state.status = 'working';
    } else {
      state.prompt = prompt;
    }
    writeJson(join(o.teams, `${team}.json`), state);
    results.push(state);
  }
  return results;
}

// Reporte estructurado de un planner. Lo escribe donde lo lee el orquestador (el worktree sabe dónde está).
export function writeReport(cwd, { status, task = null, gate = null, note = '', team = null, verdict = null }) {
  if (!TEAM_STATUSES.includes(status)) throw new Error(`status inválido: ${status} (${TEAM_STATUSES.join('|')})`);
  if (gate && !['pass', 'fail'].includes(gate)) throw new Error('gate: pass|fail');
  const mark = readJson(join(cwd, '.harness', 'team.json'));
  const t = team || mark?.team;
  const orchRoot = mark?.orchestratorRoot || cwd;
  if (!t) throw new Error('no sé de qué equipo eres: corre esto dentro de un worktree creado por `harness team up` o pasa --team');
  const file = join(orchDirs(orchRoot).reports, `${t}.json`);
  const cur = readJson(file, { team: t, history: [] });
  const entry = { ts: now(), status, task, gate, verdict, note: String(note).slice(0, 300) };
  const next = { team: t, ...entry, branch: mark?.branch ?? branchOf(t), history: [...(cur.history || []), entry].slice(-50) };
  writeJson(file, next);
  const st = loadTeamState(orchRoot, t);
  if (st) writeJson(join(orchDirs(orchRoot).teams, `${t}.json`), { ...st, status, updatedAt: entry.ts });
  return next;
}

export function teamStatus(root) {
  const o = orchDirs(root);
  return listTeamStates(root).map((s) => {
    const r = readJson(join(o.reports, `${s.team}.json`));
    return { team: s.team, agent: s.agent, branch: s.branch, status: s.status, task: r?.task ?? null, gate: r?.gate ?? null, note: r?.note ?? '', updatedAt: r?.ts ?? s.updatedAt };
  });
}

export function formatTeams(rows) {
  if (!rows.length) return 'sin equipos. `harness team up <equipo…>` los lanza (se definen en profile.teams).';
  const w = Math.max(...rows.map((r) => r.team.length), 6);
  return rows.map((r) => `${r.team.padEnd(w)}  ${String(r.status).padEnd(9)} ${String(r.task ?? '—').padEnd(16)} gate:${String(r.gate ?? '—').padEnd(5)} ${r.branch}${r.note ? `  · ${r.note}` : ''}`).join('\n');
}
