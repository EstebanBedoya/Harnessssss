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
  } else {
    // Un worktree ajeno (otra rama) no se adopta en silencio: el planner trabajaría sobre trabajo que no es del equipo.
    const r = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: wt, encoding: 'utf8' });
    const cur = r.status === 0 ? r.stdout.trim() : null;
    if (cur !== branch) throw new Error(`${wt} ya existe y ${cur ? `está en la rama ${cur}` : 'no es un worktree de git'}, no en ${branch}: usa otro nombre de equipo, o cambia de rama / quita ese worktree tú`);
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
  const active = listTeamStates(root).filter((s) => !['closed', 'merged'].includes(s.status)).map((s) => s.team);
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

// ---------- Supervisor: eventos tipados en vez de oler markdown ----------
//
// Cada vuelta compara el estado de cada equipo (su reporte y su agente en Herdr) con la vuelta anterior y emite eventos:
//   ready          el equipo reporta `ready` (atender: revisar y mergear)
//   blocked        el equipo reporta `blocked` (decide el orquestador o el usuario)
//   agent_blocked  su agente espera una aprobación en Herdr
//   agent_gone     el agente ya no existe en Herdr y el equipo no está cerrado
//   stalled        el agente lleva N vueltas en idle/done y su reporte sigue en working/launching: se quedó sin avisar
//   unblocked      una tarea del grafo de dependencias (`harness deps`) quedó lista para arrancar
//   report         cambió el reporte (estado, tarea o gate); informativo, no despierta al orquestador
// El estado entre vueltas vive en `watch.json` para que un reinicio no pierda el hilo.

export const ATTENTION = ['ready', 'blocked', 'agent_blocked', 'agent_gone', 'stalled', 'unblocked'];
export const STALL_POLLS_DEFAULT = 3;

const watchFile = (root) => join(orchDirs(root).base, 'watch.json');
const eventsFile = (root) => join(orchDirs(root).base, 'events.jsonl');

// agents: lista de `herdr agent list` (con `name` y `agent_status`) o null si Herdr no está disponible.
export function snapshotTeams(root, agents, prev = {}) {
  const o = orchDirs(root);
  const snap = {};
  for (const s of listTeamStates(root)) {
    const r = readJson(join(o.reports, `${s.team}.json`));
    const a = agents ? agents.find((x) => x.name === s.agent) : null;
    const agent = agents ? (a ? a.agent_status : (s.pane ? 'gone' : null)) : null;
    const status = r?.status ?? s.status;
    const idle = agent === 'idle' || agent === 'done';
    const waiting = status === 'working' || status === 'launching';
    snap[s.team] = { status, task: r?.task ?? null, gate: r?.gate ?? null, agent, idlePolls: idle && waiting ? (prev[s.team]?.idlePolls ?? 0) + 1 : 0 };
  }
  return snap;
}

export function diffTeams(prev, cur, { stallPolls = STALL_POLLS_DEFAULT, first = false } = {}) {
  const ev = [];
  const push = (type, team, detail) => ev.push({ type, team, detail });
  for (const [team, c] of Object.entries(cur)) {
    const p = prev?.[team];
    const was = (k) => (first ? undefined : p?.[k]);
    if (c.status === 'ready' && was('status') !== 'ready') push('ready', team, `${c.task ?? '—'} gate:${c.gate ?? '—'}`);
    if (c.status === 'blocked' && was('status') !== 'blocked') push('blocked', team, c.task ?? '—');
    if (c.agent === 'blocked' && was('agent') !== 'blocked') push('agent_blocked', team, 'espera una aprobación en Herdr');
    if (c.agent === 'gone' && was('agent') !== 'gone') push('agent_gone', team, 'el agente ya no está en Herdr');
    if (c.idlePolls >= stallPolls && (p?.idlePolls ?? 0) < stallPolls) push('stalled', team, `${c.idlePolls} vueltas ${c.agent} con el reporte en ${c.status}`);
    if (!first && p && (p.status !== c.status || p.task !== c.task || p.gate !== c.gate) && !['ready', 'blocked'].includes(c.status)) push('report', team, `${c.status} ${c.task ?? '—'} gate:${c.gate ?? '—'}`);
  }
  return ev;
}

// Una vuelta: lee, compara, guarda el estado y anota los eventos.
export function watchPoll(root, { agentList = () => null, readyNodes = () => null, stallPolls = STALL_POLLS_DEFAULT, stamp = now } = {}) {
  const o = orchDirs(root);
  mkdirSync(o.base, { recursive: true });
  const saved = readJson(watchFile(root));
  let agents = null; try { agents = agentList(); } catch { /* Herdr no responde: solo se mira el reporte */ }
  const cur = snapshotTeams(root, agents, saved?.teams || {});
  const events = diffTeams(saved?.teams || {}, cur, { stallPolls, first: !saved }).map((e) => ({ ts: stamp(), ...e }));
  // Tareas que se desbloquean: lo listo ahora y no en la vuelta anterior. La primera vuelta solo toma la foto.
  let graphReady = saved?.graphReady ?? null;
  let ready = null; try { ready = readyNodes(); } catch { /* grafo ilegible: se omite */ }
  if (ready) {
    if (saved && graphReady) for (const n of ready.filter((x) => !graphReady.includes(x))) events.push({ ts: stamp(), type: 'unblocked', team: n.split('/')[0], detail: n });
    graphReady = ready;
  }
  writeJson(watchFile(root), { ts: stamp(), teams: cur, ...(graphReady ? { graphReady } : {}) });
  if (events.length) writeFileSync(eventsFile(root), events.map((e) => `${JSON.stringify(e)}\n`).join(''), { flag: 'a' });
  return events;
}

// Bucle del supervisor. Sale en cuanto hay un evento que pide atención (eso despierta al orquestador) salvo `follow`.
export function watchLoop(root, { agentList, readyNodes, intervalMs = 60000, stallPolls, follow = false, once = false, maxPolls = Infinity, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onEvent = () => {} } = {}) {
  return (async () => {
    const all = [];
    for (let i = 0; i < maxPolls; i++) {
      const events = watchPoll(root, { agentList, readyNodes, stallPolls });
      for (const e of events) { all.push(e); onEvent(e); }
      if (once || (!follow && events.some((e) => ATTENTION.includes(e.type)))) break;
      await sleep(intervalMs);
    }
    return all;
  })();
}

export function formatEvent(e) {
  return `${e.ts.slice(11, 19)}  ${e.type.padEnd(13)} ${e.team}${e.detail ? `  ${e.detail}` : ''}`;
}
