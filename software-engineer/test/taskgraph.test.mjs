import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { DEFAULT_PROFILE } from '../src/defaults.mjs';
import { addDep, analyze, derivedTeamDeps, formatGraph, loadGraph, removeDep } from '../src/taskgraph.mjs';
import { orderTeams } from '../src/merge.mjs';
import { ATTENTION, watchPoll } from '../src/team.mjs';

const P = { ...DEFAULT_PROFILE, teams: { contract: { paths: ['c'] }, backend: { paths: ['b'] }, front: { paths: ['f'] }, wallet: { paths: ['w'] } } };
const proj = () => mkdtempSync(join(tmpdir(), 'harness-tg-'));
// Estado de las tareas sin worktrees reales: { 'equipo/tarea': 'status' }.
const backlog = (m) => (team) => { const t = Object.entries(m).filter(([k]) => k.startsWith(`${team}/`)); return t.length ? { tasks: Object.fromEntries(t.map(([k, v]) => [k.slice(team.length + 1), { status: v }])) } : null; };

function chain(root) {
  addDep(root, P, 'backend/05', { after: ['contract/04'] });
  addDep(root, P, 'wallet/12', { after: ['contract/04'] });
  addDep(root, P, 'front/17', { after: ['contract/04'] });
  addDep(root, P, 'backend/09', { after: ['backend/05'] });
  addDep(root, P, 'wallet/15', { after: ['wallet/12', 'backend/09'] });
}

test('deps add: crea nodos implícitos, une dependencias y valida', () => {
  const root = proj();
  const n = addDep(root, P, 'backend/05', { after: ['contract/04'], title: 'loyalty' });
  assert.deepEqual(n, { node: 'backend/05', title: 'loyalty', after: ['contract/04'] });
  assert.deepEqual(loadGraph(root).nodes['contract/04'], { after: [] });
  assert.deepEqual(addDep(root, P, 'backend/05', { after: ['wallet/12'] }).after, ['contract/04', 'wallet/12'], 'une, no pisa');
  assert.throws(() => addDep(root, P, 'backend', { after: [] }), /nodo inválido/);
  assert.throws(() => addDep(root, P, 'nada/1', { after: [] }), /equipo desconocido/);
  assert.throws(() => addDep(root, P, 'backend/05', { after: ['fantasma/1'] }), /equipo desconocido/);
  assert.throws(() => addDep(root, P, 'backend/05', { after: ['backend/05'] }), /de sí misma/);
});

test('deps add: un ciclo se rechaza y no se escribe nada', () => {
  const root = proj();
  addDep(root, P, 'backend/2', { after: ['contract/1'] });
  addDep(root, P, 'front/3', { after: ['backend/2'] });
  const before = readFileSync(join(root, '.harness/orchestrator/taskgraph.json'), 'utf8');
  assert.throws(() => addDep(root, P, 'contract/1', { after: ['front/3'] }), /circular: contract\/1 → front\/3 → backend\/2 → contract\/1|circular/);
  assert.equal(readFileSync(join(root, '.harness/orchestrator/taskgraph.json'), 'utf8'), before);
});

test('analyze: olas, estado, qué puede arrancar y espera por dependencias', () => {
  const root = proj();
  chain(root);
  let a = analyze(root, { backlogOf: backlog({ 'contract/04': 'executing' }) });
  const by = Object.fromEntries(a.nodes.map((n) => [n.node, n]));
  assert.equal(by['contract/04'].wave, 0);
  assert.equal(by['backend/05'].wave, 1);
  assert.equal(by['backend/09'].wave, 2);
  assert.equal(by['wallet/15'].wave, 3);
  assert.equal(by['contract/04'].state, 'running');
  assert.equal(by['backend/05'].state, 'waiting');
  assert.deepEqual(by['backend/05'].waitingFor, ['contract/04']);
  assert.deepEqual(a.ready, []);

  a = analyze(root, { backlogOf: backlog({ 'contract/04': 'done', 'backend/05': 'proposed' }) });
  assert.deepEqual(a.ready, ['backend/05', 'front/17', 'wallet/12']);
  const by2 = Object.fromEntries(a.nodes.map((n) => [n.node, n]));
  assert.equal(by2['backend/09'].state, 'waiting');
  assert.equal(by2['wallet/15'].waitingFor.sort().join(), 'backend/09,wallet/12');
});

test('analyze: ruta crítica, blocked y tarea que arrancó antes de sus dependencias', () => {
  const root = proj();
  chain(root);
  const a = analyze(root, { backlogOf: backlog({ 'contract/04': 'done', 'wallet/12': 'executing', 'backend/09': 'executing', 'front/17': 'blocked' }) });
  assert.deepEqual(a.critical, ['backend/05', 'backend/09', 'wallet/15'], 'lo más largo de lo pendiente, sin lo ya hecho');
  assert.deepEqual(a.early, ['backend/09'], 'backend/09 corre y backend/05 no está hecha');
  assert.equal(a.nodes.find((n) => n.node === 'front/17').state, 'blocked');
  assert.match(formatGraph(a), /⚠ arrancó antes de sus dependencias/);
  assert.match(formatGraph(a), /Ruta crítica: backend\/05 → backend\/09 → wallet\/15/);
  assert.match(formatGraph({ nodes: [], ready: [], critical: [], early: [] }), /sin grafo/);
});

test('deps rm: quita una dependencia o el nodo entero sin dejar huérfanos', () => {
  const root = proj();
  chain(root);
  assert.deepEqual(removeDep(root, 'wallet/15', { after: ['backend/09'] }).after, ['wallet/12']);
  assert.deepEqual(removeDep(root, 'backend/05'), { node: 'backend/05', removed: true });
  assert.deepEqual(loadGraph(root).nodes['backend/09'].after, [], 'nadie espera a un nodo que ya no existe');
  assert.throws(() => removeDep(root, 'nada/1'), /nodo desconocido/);
});

test('las dependencias entre tareas ordenan los merges de los equipos', () => {
  const root = proj();
  chain(root);
  const d = derivedTeamDeps(root);
  assert.deepEqual(d, { backend: ['contract'], wallet: ['backend', 'contract'], front: ['contract'] });
  assert.deepEqual(orderTeams(['wallet', 'front', 'backend', 'contract'], P, d), ['contract', 'backend', 'front', 'wallet']);
  addDep(root, P, 'contract/05', { after: ['wallet/12'] }); // tareas acíclicas, pero a nivel de equipo contract ↔ wallet
  assert.throws(() => orderTeams(['contract', 'wallet', 'backend'], P, derivedTeamDeps(root)), /circulares.*harness deps/);
});

test('watch: avisa cuando una tarea se desbloquea, una sola vez y no en la primera vuelta', () => {
  const root = proj();
  let ready = ['front/17'];
  const poll = () => watchPoll(root, { readyNodes: () => ready });
  assert.deepEqual(poll(), [], 'la primera vuelta solo toma la foto');
  ready = ['front/17', 'backend/05'];
  const ev = poll();
  assert.deepEqual(ev.map((e) => [e.type, e.team, e.detail]), [['unblocked', 'backend', 'backend/05']]);
  assert.ok(ATTENTION.includes('unblocked'));
  assert.deepEqual(poll(), []);
  ready = [];
  assert.deepEqual(poll(), []);
  ready = ['backend/05'];
  assert.equal(poll().length, 1, 'si vuelve a quedar lista, se avisa otra vez');
});

test('deps CLI: add, show y ready de punta a punta', () => {
  const root = proj();
  mkdirSync(join(root, '.harness'), { recursive: true });
  writeFileSync(join(root, '.harness/profile.json'), JSON.stringify({ teams: { contract: { paths: ['c'] }, backend: { paths: ['b'] } } }));
  const cli = new URL('../bin/harness.mjs', import.meta.url).pathname;
  const run = (...a) => spawnSync(process.execPath, [cli, ...a, '--root', root], { encoding: 'utf8', env: { ...process.env, HARNESS_CONFIG: join(root, 'none.json') } });
  assert.equal(run('deps', 'add', 'backend/05', '--after', 'contract/04').status, 0);
  const show = run('deps', 'show');
  assert.match(show.stdout, /Ola 1/);
  assert.match(show.stdout, /backend\/05.*espera: contract\/04/);
  assert.match(run('deps', 'ready').stdout, /contract\/04/);
  const bad = run('deps', 'add', 'contract/04', '--after', 'backend/05');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /circular/);
});
