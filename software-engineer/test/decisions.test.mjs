import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { DEFAULT_PROFILE } from '../src/defaults.mjs';
import { addDecision, formatDecisions, listDecisions, readDecisions, USER_ONLY } from '../src/decisions.mjs';
import { orchDirs } from '../src/team.mjs';

const P = { ...DEFAULT_PROFILE, teams: { backend: { paths: ['b'] }, front: { paths: ['f'] }, wallet: { paths: ['w'] } } };
const proj = () => mkdtempSync(join(tmpdir(), 'harness-dec-'));
const worktree = (root, team) => {
  const wt = mkdtempSync(join(tmpdir(), 'harness-dec-wt-'));
  mkdirSync(join(wt, '.harness'), { recursive: true });
  writeFileSync(join(wt, '.harness', 'team.json'), JSON.stringify({ team, orchestratorRoot: root }));
  return wt;
};

test('decision add: ids secuenciales, jsonl como fuente y markdown como vista', () => {
  const root = proj();
  const a = addDecision(root, P, { decision: 'Los sellos son idempotentes por clave', why: 'reintentos del wallet', alternative: 'dedupe en el cliente', kind: 'design', team: 'backend' });
  const b = addDecision(root, P, { decision: 'Rutas de migración en T2', why: 'riesgo de datos', kind: 't2', team: 'backend' });
  assert.deepEqual([a.id, b.id], ['D001', 'D002']);
  assert.equal(a.by, 'orchestrator');
  assert.equal(readDecisions(root).length, 2);
  const md = readFileSync(orchDirs(root).decisions, 'utf8');
  assert.match(md, /## D002 .* t2/);
  assert.ok(md.indexOf('D002') < md.indexOf('D001'), 'lo más reciente primero');
  assert.match(md, /Alternativa descartada: dedupe en el cliente/);
});

test('decision add: exige motivo, kind y status válidos y equipos conocidos', () => {
  const root = proj();
  assert.throws(() => addDecision(root, P, { decision: 'x', why: '' }), /falta --why/);
  assert.throws(() => addDecision(root, P, { why: 'x' }), /falta --decision/);
  assert.throws(() => addDecision(root, P, { decision: 'x', why: 'y', kind: 'nada' }), /kind inválido/);
  assert.throws(() => addDecision(root, P, { decision: 'x', why: 'y', status: 'quizá' }), /status inválido/);
  assert.throws(() => addDecision(root, P, { decision: 'x', why: 'y', team: 'fantasma' }), /equipo desconocido/);
  assert.equal(readDecisions(root).length, 0, 'nada se escribe si falla la validación');
});

test('decision add: push, deploy, merge, gasto y borrar datos solo con --by user', () => {
  const root = proj();
  for (const kind of USER_ONLY) {
    assert.throws(() => addDecision(root, P, { decision: 'hacerlo', why: 'urge', kind }), /es del usuario/, kind);
  }
  assert.throws(() => addDecision(worktree(root, 'front'), P, { decision: 'deploy ya', why: 'x', kind: 'deploy', by: 'planner:front' }), /es del usuario/);
  const ok = addDecision(root, P, { decision: 'Deploy de staging aprobado', why: 'el usuario lo pidió', kind: 'deploy', by: 'user' });
  assert.equal(ok.by, 'user');
});

test('decision add: un cambio de contrato dice a qué equipos avisar; otro tipo no', () => {
  const root = proj();
  const c = addDecision(root, P, { decision: 'OpenAPI: stamps pasa a /v2', why: 'rediseño', kind: 'contract', team: 'backend' });
  assert.deepEqual(c.notify, ['front', 'wallet']);
  assert.match(formatDecisions([c]), /avisar a front, wallet/);
  assert.equal(addDecision(root, P, { decision: 'x', why: 'y', kind: 'contract', status: 'proposed', team: 'backend' }).notify, undefined, 'una propuesta aún no avisa');
  assert.equal(addDecision(root, P, { decision: 'x', why: 'y', kind: 'design' }).notify, undefined);
});

test('decision: un planner escribe desde su worktree en el registro del orquestador', () => {
  const root = proj();
  const wt = worktree(root, 'front');
  const d = addDecision(wt, P, { decision: 'Tabla de sellos con virtualización', why: 'rendimiento' });
  assert.equal(d.team, 'front');
  assert.equal(d.by, 'planner:front');
  assert.ok(existsSync(join(orchDirs(root).base, 'decisions.jsonl')));
  assert.equal(existsSync(join(wt, '.harness', 'orchestrator')), false, 'nada queda en el worktree');
  assert.equal(listDecisions(wt, {}).length, 1, 'y lo lee de ahí');
});

test('decision list: filtra por equipo, kind y estado', () => {
  const root = proj();
  addDecision(root, P, { decision: 'a', why: 'y', kind: 'design', team: 'backend' });
  addDecision(root, P, { decision: 'b', why: 'y', kind: 'scope', team: 'front', status: 'proposed' });
  addDecision(root, P, { decision: 'c', why: 'y', kind: 'design', team: 'front' });
  assert.deepEqual(listDecisions(root, { team: 'front' }).map((d) => d.decision), ['b', 'c']);
  assert.deepEqual(listDecisions(root, { kind: 'design' }).map((d) => d.decision), ['a', 'c']);
  assert.deepEqual(listDecisions(root, { status: 'proposed' }).map((d) => d.decision), ['b']);
  assert.deepEqual(listDecisions(root, { limit: 1 }).map((d) => d.decision), ['c']);
  assert.equal(formatDecisions([]), 'sin decisiones registradas.');
});

test('decision CLI: add y list de punta a punta', () => {
  const root = proj();
  mkdirSync(join(root, '.harness'), { recursive: true });
  writeFileSync(join(root, '.harness', 'profile.json'), JSON.stringify({ teams: { backend: { paths: ['b'] } } }));
  const cli = new URL('../bin/harness.mjs', import.meta.url).pathname;
  const run = (...a) => spawnSync(process.execPath, [cli, ...a, '--root', root], { encoding: 'utf8', env: { ...process.env, HARNESS_CONFIG: join(root, 'none.json') } });
  const add = run('decision', 'add', '--decision', 'Usar outbox', '--why', 'consistencia', '--kind', 'design', '--team', 'backend');
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /D001 registrada/);
  const deny = run('decision', 'add', '--decision', 'push', '--why', 'x', '--kind', 'push');
  assert.equal(deny.status, 1);
  assert.match(deny.stderr, /es del usuario/);
  assert.match(run('decision', 'list').stdout, /Usar outbox/);
});
