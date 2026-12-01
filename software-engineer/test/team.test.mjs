import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { DEFAULT_PROFILE } from '../src/defaults.mjs';
import { formatTeams, initialPrompt, loadTeamState, orchDirs, teamStatus, teamUp, worktreePath, writeReport } from '../src/team.mjs';

process.env.HARNESS_CONFIG = join(tmpdir(), `harness-test-no-global-${process.pid}.json`);

const git = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };

function repo() {
  const root = join(mkdtempSync(join(tmpdir(), 'harness-team-')), 'proj');
  mkdirSync(join(root, '.harness'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 't@t'); git(root, 'config', 'user.name', 't');
  writeFileSync(join(root, 'a.txt'), 'a');
  writeFileSync(join(root, '.harness', 'profile.json'), '{}');
  git(root, 'add', 'a.txt'); git(root, 'commit', '-q', '-m', 'init');
  return root;
}

const P = { ...DEFAULT_PROFILE, teams: { backend: { paths: ['apps/api'] }, front: { paths: ['apps/web'] }, wallet: { paths: ['packages/wallet'] }, extra: { paths: ['x'] } } };

const fakeHerdr = () => {
  const calls = [];
  return {
    calls,
    inHerdr: () => true,
    splitPane: (cwd) => { calls.push(['split', cwd]); return `pane-${calls.length}`; },
    startAgent: (name, kind, pane) => calls.push(['start', name, kind, pane]),
    promptAsync: (name, text) => calls.push(['prompt', name, text]),
  };
};

test('team up: worktree, rama, estado, política y prompt; los planners arrancan por Herdr', () => {
  const root = repo();
  const hd = fakeHerdr();
  const [t] = teamUp(root, P, ['backend'], { hd });
  const wt = worktreePath(root, 'backend');
  assert.equal(t.worktree, wt);
  assert.equal(git(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), 'team/backend');
  assert.ok(existsSync(orchDirs(root).policy));
  assert.ok(existsSync(join(orchDirs(root).briefs, 'backend.md')));
  assert.deepEqual(JSON.parse(readFileSync(join(wt, '.harness', 'team.json'), 'utf8')).team, 'backend');
  assert.ok(existsSync(join(wt, '.harness', 'profile.json')), 'el worktree recibe el perfil si .harness no está versionado');
  assert.deepEqual(hd.calls.map((c) => c[0]), ['split', 'start', 'prompt']);
  assert.equal(hd.calls[1][1], 'planner-backend');
  assert.match(hd.calls[2][2], /POLICY\.md/);
  assert.match(hd.calls[2][2], /apps\/api/);
  assert.equal(loadTeamState(root, 'backend').status, 'working');
});

test('team up: relanzar reutiliza el worktree y la rama', () => {
  const root = repo();
  teamUp(root, P, ['front'], { useHerdr: false });
  const again = teamUp(root, P, ['front'], { useHerdr: false });
  assert.equal(again[0].created, false);
  assert.match(again[0].prompt, /planner del equipo "front"/);
});

test('team up: rechaza equipos desconocidos, nombres raros y pasarse del máximo', () => {
  const root = repo();
  assert.throws(() => teamUp(root, P, ['nada'], { useHerdr: false }), /equipo desconocido/);
  assert.throws(() => teamUp(root, P, ['../x'], { useHerdr: false }), /nombre de equipo inválido/);
  assert.throws(() => teamUp(root, P, ['backend', 'front', 'wallet', 'extra'], { useHerdr: false }), /máximo 3/);
  assert.equal(existsSync(worktreePath(root, 'backend')), false, 'no crea nada si la validación falla');
});

test('team up: sin Herdr falla a menos que se pida --no-herdr', () => {
  const root = repo();
  assert.throws(() => teamUp(root, P, ['backend'], { hd: { inHerdr: () => false } }), /Herdr/);
});

test('team report: el planner escribe en la carpeta del orquestador y el estado lo refleja', () => {
  const root = repo();
  teamUp(root, P, ['backend'], { useHerdr: false });
  const wt = worktreePath(root, 'backend');
  writeReport(wt, { status: 'working', task: '05-loyalty', note: 'plan listo' });
  writeReport(wt, { status: 'ready', task: '05-loyalty', gate: 'pass', verdict: 'approved', note: 'x'.repeat(500) });
  const rows = teamStatus(root);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'ready');
  assert.equal(rows[0].gate, 'pass');
  assert.equal(rows[0].note.length, 300);
  const rep = JSON.parse(readFileSync(join(orchDirs(root).reports, 'backend.json'), 'utf8'));
  assert.equal(rep.history.length, 2);
  assert.match(formatTeams(rows), /backend\s+ready/);
  assert.throws(() => writeReport(wt, { status: 'hecho' }), /status inválido/);
  assert.throws(() => writeReport(root, { status: 'working' }), /de qué equipo/);
});

test('initialPrompt: nombra política, brief, carpetas y la regla de no empujar decisiones', () => {
  const p = initialPrompt('/p', 'wallet', P);
  assert.match(p, /packages\/wallet/);
  assert.match(p, /briefs\/wallet\.md/);
  assert.match(p, /blocked/);
});

// ---------- supervisor ----------
import { ATTENTION, diffTeams, formatEvent, watchLoop, watchPoll } from '../src/team.mjs';

const agents = (status, name = 'planner-backend') => () => [{ name, agent_status: status }, { name: 'otro', agent_status: 'working' }];
const launched = () => { const root = repo(); teamUp(root, P, ['backend'], { hd: fakeHerdr() }); return root; };

test('watch: la primera vuelta solo avisa de lo que ya pide atención', () => {
  const root = launched();
  writeReport(worktreePath(root, 'backend'), { status: 'blocked', task: 't1', note: 'contrato' });
  const ev = watchPoll(root, { agentList: agents('working') });
  assert.deepEqual(ev.map((e) => e.type), ['blocked']);
  assert.deepEqual(watchPoll(root, { agentList: agents('working') }), [], 'sin cambios no repite');
});

test('watch: report informa pero no despierta; ready sí', () => {
  const root = launched();
  const wt = worktreePath(root, 'backend');
  watchPoll(root, { agentList: agents('working') });
  writeReport(wt, { status: 'working', task: 't1' });
  const a = watchPoll(root, { agentList: agents('working') });
  assert.deepEqual(a.map((e) => e.type), ['report']);
  assert.ok(!a.some((e) => ATTENTION.includes(e.type)));
  writeReport(wt, { status: 'ready', task: 't1', gate: 'pass' });
  const b = watchPoll(root, { agentList: agents('idle') });
  assert.deepEqual(b.map((e) => e.type), ['ready']);
  assert.match(formatEvent(b[0]), /ready\s+backend/);
});

test('watch: agente bloqueado, desaparecido y atascado', () => {
  const root = launched();
  watchPoll(root, { agentList: agents('working') });
  assert.deepEqual(watchPoll(root, { agentList: agents('blocked') }).map((e) => e.type), ['agent_blocked']);
  assert.deepEqual(watchPoll(root, { agentList: () => [] }).map((e) => e.type), ['agent_gone']);
  // atascado: idle con el reporte en working durante N vueltas, y solo se avisa una vez
  const r2 = launched();
  const types = [];
  for (let i = 0; i < 5; i++) types.push(...watchPoll(r2, { agentList: agents('idle'), stallPolls: 3 }).map((e) => e.type));
  assert.deepEqual(types, ['stalled']);
});

test('watch: idle con el reporte en ready o blocked no es atasco; sin Herdr solo mira reportes', () => {
  const root = launched();
  writeReport(worktreePath(root, 'backend'), { status: 'ready', task: 't1', gate: 'pass' });
  const types = [];
  for (let i = 0; i < 5; i++) types.push(...watchPoll(root, { agentList: agents('idle'), stallPolls: 2 }).map((e) => e.type));
  assert.deepEqual(types, ['ready']);
  const r2 = launched();
  assert.deepEqual(watchPoll(r2, { agentList: () => { throw new Error('herdr caído'); } }), []);
});

test('watch: los eventos quedan en events.jsonl y el bucle sale al primer evento de atención', async () => {
  const root = launched();
  const wt = worktreePath(root, 'backend');
  let polls = 0;
  const sleep = async () => { if (++polls === 2) writeReport(wt, { status: 'ready', task: 't1', gate: 'pass' }); };
  const seen = [];
  const events = await watchLoop(root, { agentList: agents('working'), sleep, onEvent: (e) => seen.push(e.type) });
  assert.deepEqual(events.map((e) => e.type), ['ready']);
  assert.equal(polls, 2);
  const lines = readFileSync(join(orchDirs(root).base, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.type), ['ready']);
  assert.deepEqual(await watchLoop(root, { agentList: agents('working'), once: true }), []);
  assert.deepEqual(diffTeams({}, { a: { status: 'ready', task: null, gate: null, agent: null, idlePolls: 0 } }, { first: true }).map((e) => e.type), ['ready']);
});
