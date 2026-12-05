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

test('team up: no adopta un worktree que está en otra rama ni deja marcas', () => {
  const root = repo();
  const wt = worktreePath(root, 'wallet');
  mkdirSync(join(wt, '..'), { recursive: true });
  git(root, 'worktree', 'add', wt, '-b', 'feat/otra');
  assert.throws(() => teamUp(root, P, ['wallet'], { useHerdr: false }), /feat\/otra.*team\/wallet/);
  assert.ok(!existsSync(join(wt, '.harness', 'team.json')));
  assert.equal(loadTeamState(root, 'wallet'), null);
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

// ---------- merge-train ----------
import { mergeBacklogs, mergeTrain, orderTeams, readiness } from '../src/merge.mjs';

const PM = { ...P, gate: { cmd: 'true', timeoutMs: 60000 }, git: { integration: 'main', deploy: 'main' }, teams: { contract: { paths: ['c'] }, backend: { paths: ['b'], dependsOn: ['contract'] }, front: { paths: ['f'], dependsOn: ['contract'] } } };
const commit = (cwd, file, text, msg) => { writeFileSync(join(cwd, file), text); git(cwd, 'add', file); git(cwd, 'commit', '-q', '-m', msg); };
const task = (id, status, n = 1) => ({ id, status, history: Array.from({ length: n }, (_, i) => ({ ts: String(i), event: 'e' })) });

// Lanza un equipo, le hace un commit con su tarea `done` y reporta ready.
function finish(root, team, { file, text = team, backlog = {}, ready = true } = {}) {
  const wt = worktreePath(root, team);
  mkdirSync(join(wt, '.harness'), { recursive: true });
  writeFileSync(join(wt, '.harness', 'backlog.json'), JSON.stringify({ tasks: { [`${team}-1`]: task(`${team}-1`, 'done'), ...backlog } }, null, 2));
  git(wt, 'add', '-f', '.harness/backlog.json');
  commit(wt, file || `${team}.txt`, text, `feat: ${team}`);
  writeReport(wt, { status: ready ? 'ready' : 'working', task: `${team}-1`, gate: 'pass' });
}

test('merge-train: orden por dependencias y ciclos', () => {
  assert.deepEqual(orderTeams(['front', 'backend', 'contract'], PM), ['contract', 'backend', 'front']);
  assert.deepEqual(orderTeams(['front'], PM), ['front'], 'una dependencia fuera de la lista no bloquea el orden');
  const cyc = { teams: { a: { dependsOn: ['b'] }, b: { dependsOn: ['a'] } } };
  assert.throws(() => orderTeams(['a', 'b'], cyc), /circulares/);
});

test('merge-train: backlog.json se une, y una tarea distinta con el mismo historial es conflicto', () => {
  const m = mergeBacklogs({ tasks: { a: task('a', 'done', 2), c: task('c', 'proposed') } }, { tasks: { b: task('b', 'done'), c: task('c', 'executing', 3) } });
  assert.deepEqual(Object.keys(m.tasks).sort(), ['a', 'b', 'c']);
  assert.equal(m.tasks.c.status, 'executing', 'gana el que tiene más historial');
  assert.throws(() => mergeBacklogs({ tasks: { c: task('c', 'a') } }, { tasks: { c: task('c', 'b') } }), /mismo historial/);
});

test('merge-train: integra en orden, resuelve backlog.json y no empuja', () => {
  const root = repo();
  commit(root, '.gitignore', '', 'chore: base');
  const hd = { teams: ['contract', 'backend'] };
  teamUp(root, PM, hd.teams, { useHerdr: false });
  finish(root, 'contract');
  finish(root, 'backend');
  const dry = mergeTrain(root, PM, { dryRun: true });
  assert.deepEqual(dry.order, ['backend', 'contract'].sort((a, b) => (a === 'contract' ? -1 : 1)));
  assert.deepEqual(dry.plan.map((p) => p.blocked.length), [0, 0]);
  assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  const r = mergeTrain(root, PM, { runGate: () => ({ pass: true, tail: '' }) });
  assert.equal(r.stopped, null);
  assert.deepEqual(r.merged.map((m) => m.team), ['contract', 'backend']);
  assert.deepEqual(r.merged[0].rebase, ['backend']);
  assert.ok(existsSync(join(root, 'contract.txt')) && existsSync(join(root, 'backend.txt')));
  const backlog = JSON.parse(readFileSync(join(root, '.harness', 'backlog.json'), 'utf8'));
  assert.deepEqual(Object.keys(backlog.tasks).sort(), ['backend-1', 'contract-1'], 'las tareas de ambos equipos sobreviven');
  assert.equal(loadTeamState(root, 'backend').status, 'merged');
  assert.match(git(root, 'log', '--format=%s', '-3'), /merge: team backend/);
});

test('merge-train: se detiene en el equipo no listo y en la dependencia sin integrar', () => {
  const root = repo();
  teamUp(root, PM, ['contract', 'backend'], { useHerdr: false });
  finish(root, 'contract', { ready: false });
  finish(root, 'backend');
  const r = mergeTrain(root, PM, { runGate: () => ({ pass: true, tail: '' }) });
  assert.equal(r.stopped.team, 'contract');
  assert.equal(r.stopped.reason, 'not-ready');
  assert.deepEqual(r.merged, []);
  const only = mergeTrain(root, PM, { teams: ['backend'], dryRun: true });
  assert.match(only.plan[0].blocked.join(), /depende de contract/);
});

test('merge-train: tarea que no está done en su backlog no se integra', () => {
  const root = repo();
  teamUp(root, PM, ['contract'], { useHerdr: false });
  finish(root, 'contract', { backlog: { 'contract-1': task('contract-1', 'reviewing') } });
  const why = readiness(root, PM, 'contract', { report: JSON.parse(readFileSync(join(orchDirs(root).reports, 'contract.json'), 'utf8')) });
  assert.match(why.join(), /solo el script la marca done/);
});

test('merge-train: conflicto real aborta el merge y deja el árbol limpio; gate rojo se detiene sin deshacer', () => {
  const root = repo();
  commit(root, 'shared.txt', 'base\n', 'chore: shared');
  teamUp(root, PM, ['contract', 'front'], { useHerdr: false });
  finish(root, 'contract', { file: 'shared.txt', text: 'contract\n' });
  finish(root, 'front', { file: 'shared.txt', text: 'front\n' });
  const ok = mergeTrain(root, { ...PM, teams: { ...PM.teams, front: { paths: ['f'] } } }, { runGate: () => ({ pass: true, tail: '' }) });
  assert.equal(ok.stopped.team, 'front');
  assert.equal(ok.stopped.reason, 'conflict');
  assert.ok(ok.stopped.detail.includes('shared.txt'), 'un conflicto real no se resuelve solo aunque backlog.json también choque');
  assert.equal(git(root, 'status', '--porcelain', '--untracked-files=no'), '');
  assert.deepEqual(ok.merged.map((m) => m.team), ['contract'], 'lo ya integrado se queda');

  const root2 = repo();
  teamUp(root2, PM, ['contract'], { useHerdr: false });
  finish(root2, 'contract');
  const red = mergeTrain(root2, PM, { runGate: () => ({ pass: false, tail: 'boom' }) });
  assert.equal(red.stopped.reason, 'gate-failed');
  assert.match(red.stopped.note, /git reset --hard [0-9a-f]{40}/);
  assert.ok(existsSync(join(root2, 'contract.txt')), 'el merge se conserva para que el humano decida');
});

test('merge-train: exige la rama de integración y un árbol limpio', () => {
  const root = repo();
  teamUp(root, PM, ['contract'], { useHerdr: false });
  git(root, 'checkout', '-q', '-b', 'otra');
  assert.throws(() => mergeTrain(root, PM), /rama de integración/);
  git(root, 'checkout', '-q', 'main');
  writeFileSync(join(root, 'a.txt'), 'sucio');
  assert.throws(() => mergeTrain(root, PM), /sin commitear/);
});
