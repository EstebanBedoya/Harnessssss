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
