import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { orchDirs, teamsOf, worktreePath } from './team.mjs';
import { writeJson } from './store.mjs';
import { resolveContext } from './decisions.mjs';

// Grafo de dependencias entre tareas de distintos equipos: `backend/05-loyalty` va después de `contract/04-openapi`.
// Lo declara el orquestador (`harness deps add`); el estado de cada tarea sale del backlog de su equipo, que es la verdad (solo el script marca done).
// Sirve para tres cosas: saber qué puede arrancar ya (`ready`), avisar cuando algo se desbloquea (`team watch`) y ordenar los merges.

export const NODE_RE = /^[a-z0-9][a-z0-9-]{0,30}\/[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;
export const RUNNING = ['executing', 'gating', 'gated', 'reviewing'];
export const NOT_STARTED = ['unplanned', 'proposed', 'approved'];

const readJson = (f, fallback = null) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return fallback; } };
export const graphFile = (root) => join(orchDirs(root).base, 'taskgraph.json');
export const loadGraph = (root) => readJson(graphFile(root), { nodes: {} });
export const teamOfNode = (n) => n.split('/')[0];
export const taskOfNode = (n) => n.slice(n.indexOf('/') + 1);

function assertAcyclic(nodes) {
  const state = {};
  const visit = (n, path) => {
    if (state[n] === 2) return;
    if (state[n] === 1) throw new Error(`dependencia circular: ${[...path.slice(path.indexOf(n)), n].join(' → ')}`);
    state[n] = 1;
    for (const d of nodes[n]?.after || []) visit(d, [...path, n]);
    state[n] = 2;
  };
  for (const n of Object.keys(nodes)) visit(n, []);
}

function checkNode(profile, n) {
  if (!NODE_RE.test(n)) throw new Error(`nodo inválido: ${n} (usa <equipo>/<tarea>)`);
  if (!teamsOf(profile)[teamOfNode(n)]) throw new Error(`equipo desconocido en ${n}`);
}

export function addDep(cwd, profile, node, { after = [], title = null } = {}) {
  const { root } = resolveContext(cwd);
  checkNode(profile, node);
  for (const d of after) {
    checkNode(profile, d);
    if (d === node) throw new Error(`${node} no puede depender de sí misma`);
  }
  const g = loadGraph(root);
  const next = structuredClone(g);
  for (const d of after) next.nodes[d] ??= { after: [] }; // una dependencia aún no declarada es un nodo sin requisitos
  const cur = next.nodes[node] ?? { after: [] };
  next.nodes[node] = { ...cur, ...(title ? { title } : {}), after: [...new Set([...(cur.after || []), ...after])].sort() };
  assertAcyclic(next.nodes); // si cierra un ciclo no se escribe nada
  writeJson(graphFile(root), next);
  return { node, ...next.nodes[node] };
}

export function removeDep(cwd, node, { after = null } = {}) {
  const { root } = resolveContext(cwd);
  const g = loadGraph(root);
  if (!g.nodes[node]) throw new Error(`nodo desconocido: ${node}`);
  if (after?.length) g.nodes[node].after = g.nodes[node].after.filter((d) => !after.includes(d));
  else {
    delete g.nodes[node];
    for (const n of Object.values(g.nodes)) n.after = n.after.filter((d) => d !== node); // nadie queda esperando a un nodo que ya no existe
  }
  writeJson(graphFile(root), g);
  return g.nodes[node] ? { node, ...g.nodes[node] } : { node, removed: true };
}

// Estado de una tarea según el backlog de su equipo.
export function taskStatus(root, node, backlogOf = (team) => readJson(join(worktreePath(root, team), '.harness', 'backlog.json'))) {
  const b = backlogOf(teamOfNode(node));
  return b?.tasks?.[taskOfNode(node)]?.status ?? 'unplanned';
}

// Estado del grafo: por nodo, su estado, en qué ola cae, qué le falta y si puede arrancar ya.
export function analyze(root, { backlogOf } = {}) {
  const g = loadGraph(root);
  const names = Object.keys(g.nodes).sort();
  const status = Object.fromEntries(names.map((n) => [n, taskStatus(root, n, backlogOf)]));
  const level = {};
  const lv = (n) => (level[n] ??= (g.nodes[n].after.length ? 1 + Math.max(...g.nodes[n].after.map(lv)) : 0));
  names.forEach(lv);
  const rows = names.map((n) => {
    const after = g.nodes[n].after;
    const waitingFor = after.filter((d) => status[d] !== 'done');
    const s = status[n];
    const state = s === 'done' ? 'done' : s === 'blocked' ? 'blocked' : RUNNING.includes(s) ? 'running' : waitingFor.length ? 'waiting' : 'ready';
    return { node: n, team: teamOfNode(n), task: taskOfNode(n), title: g.nodes[n].title ?? null, status: s, state, wave: level[n], after, waitingFor, early: RUNNING.includes(s) && waitingFor.length > 0 };
  });
  // Ruta crítica: la cadena más larga de lo que aún no está hecho; es lo que fija cuándo termina todo.
  const pending = new Set(rows.filter((r) => r.state !== 'done').map((r) => r.node));
  const depth = {}; const via = {};
  const dp = (n) => {
    if (depth[n] !== undefined) return depth[n];
    let best = 0; via[n] = null;
    for (const d of g.nodes[n].after.filter((x) => pending.has(x))) { const v = dp(d); if (v > best) { best = v; via[n] = d; } }
    return (depth[n] = best + 1);
  };
  const tail = [...pending].sort().reduce((a, n) => (a === null || dp(n) > dp(a) ? n : a), null);
  const critical = []; for (let n = tail; n; n = via[n]) critical.unshift(n);
  return { nodes: rows, ready: rows.filter((r) => r.state === 'ready').map((r) => r.node), critical, early: rows.filter((r) => r.early).map((r) => r.node) };
}

// Dependencias entre equipos que se deducen del grafo (alguna tarea de A va después de una de B): para ordenar los merges.
export function derivedTeamDeps(root) {
  const g = loadGraph(root);
  const out = {};
  for (const [n, v] of Object.entries(g.nodes)) for (const d of v.after) if (teamOfNode(d) !== teamOfNode(n)) (out[teamOfNode(n)] ??= new Set()).add(teamOfNode(d));
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v].sort()]));
}

const ICON = { done: '✓', running: '▶', ready: '○', waiting: '…', blocked: '✗' };
export function formatGraph(a) {
  if (!a.nodes.length) return 'sin grafo. `harness deps add <equipo>/<tarea> --after <equipo>/<tarea>,…` lo arma.';
  const L = [];
  const waves = [...new Set(a.nodes.map((n) => n.wave))].sort((x, y) => x - y);
  for (const w of waves) {
    L.push(`Ola ${w}`);
    for (const n of a.nodes.filter((x) => x.wave === w)) {
      const extra = n.state === 'waiting' ? `  espera: ${n.waitingFor.join(', ')}` : n.state === 'ready' ? '  puede arrancar ya' : '';
      L.push(`  ${ICON[n.state]} ${n.node.padEnd(28)} ${n.status.padEnd(10)}${extra}${n.early ? '  ⚠ arrancó antes de sus dependencias' : ''}`);
    }
  }
  if (a.critical.length) L.push('', `Ruta crítica: ${a.critical.join(' → ')}`);
  return L.join('\n');
}
