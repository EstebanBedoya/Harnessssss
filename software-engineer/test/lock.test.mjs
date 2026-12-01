import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { acquire, lockDir, withGateLock } from '../src/lock.mjs';
import { runGate } from '../src/gate.mjs';
import { DEFAULT_PROFILE } from '../src/defaults.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'harness-lock-'));
const fast = { pollMs: 1, sleep: () => {} };

test('lock: es exclusivo, se libera y solo lo libera su dueño', () => {
  const dir = join(tmp(), 'g.lock');
  const a = acquire(dir, { ...fast });
  assert.ok(a.ok);
  const b = acquire(dir, { ...fast, waitMs: 0 });
  assert.equal(b.ok, false);
  assert.equal(b.holder.pid, process.pid);
  a.release();
  assert.equal(existsSync(dir), false);
  const c = acquire(dir, { ...fast });
  assert.ok(c.ok);
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: -1, ts: Date.now() })); // otro dueño
  c.release();
  assert.ok(existsSync(dir), 'no libera el candado de otro');
});

test('lock: roba el de un proceso muerto y el vencido; espera su turno y avisa una vez', () => {
  const dir = join(tmp(), 'g.lock');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: 99999999, ts: Date.now(), label: 'muerto' }));
  assert.ok(acquire(dir, { ...fast, isAlive: () => false }).ok, 'proceso muerto');
  const dir2 = join(tmp(), 'g.lock');
  mkdirSync(dir2, { recursive: true });
  writeFileSync(join(dir2, 'owner.json'), JSON.stringify({ pid: process.pid, ts: Date.now() - 5000 }));
  assert.ok(acquire(dir2, { ...fast, staleMs: 1000 }).ok, 'vencido');
  // espera: el dueño se va en la 3.ª vuelta
  const dir3 = join(tmp(), 'g.lock');
  const owner = acquire(dir3, { ...fast });
  let n = 0; let told = 0;
  const r = acquire(dir3, { pollMs: 1, sleep: () => { if (++n === 3) owner.release(); }, onWait: () => told++ });
  assert.ok(r.ok);
  assert.equal(told, 1);
});

test('lock: lo comparten los worktrees del mismo repo y el candado puede apagarse', () => {
  const root = join(tmp(), 'p');
  mkdirSync(root);
  const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });
  git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.email', 't@t'); git(root, 'config', 'user.name', 't');
  writeFileSync(join(root, 'a'), 'a'); git(root, 'add', 'a'); git(root, 'commit', '-q', '-m', 'i');
  const wt = join(tmp(), 'wt');
  assert.equal(git(root, 'worktree', 'add', wt, '-b', 'team/x').status, 0);
  assert.equal(lockDir(wt), lockDir(root));
  let ran = 0;
  assert.equal(withGateLock(root, { gate: { lock: false } }, () => ++ran).result, 1);
  assert.equal(withGateLock(root, { gate: { timeoutMs: 1000 } }, () => ++ran).result, 2);
  assert.equal(existsSync(lockDir(root)), false, 'se libera al terminar');
});

test('lock: dos procesos reales no corren a la vez', async () => {
  const dir = join(tmp(), 'g.lock');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { acquire } from ${JSON.stringify(new URL('../src/lock.mjs', import.meta.url).href)};
    const l = acquire(${JSON.stringify(dir)}, {});
    console.log('held');
    setTimeout(() => { l.release(); }, 1500);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((res) => holder.stdout.once('data', res));
  const blocked = acquire(dir, { waitMs: 200, pollMs: 50 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.holder.pid, holder.pid);
  await new Promise((res) => holder.on('exit', res));
  assert.ok(acquire(dir, { waitMs: 0 }).ok, 'libre cuando el dueño termina');
});

test('runGate: un gate ocupado se informa como busy, sin tocar el estado de la tarea', () => {
  const root = join(tmp(), 'p');
  mkdirSync(root);
  const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' });
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  writeFileSync(join(root, 'a'), 'a'); git('add', 'a'); git('commit', '-q', '-m', 'i');
  const profile = { ...DEFAULT_PROFILE, gate: { cmd: 'echo ok', timeoutMs: 5000, lockWaitMs: 100 } };
  const task = { tier: 'T1', paths: [], base: 'main', baseline: {} };
  const ok = runGate(root, profile, task);
  assert.equal(ok.pass, true);
  assert.ok(ok.waitedMs < 100, 'sin contención no espera');
  const held = acquire(lockDir(root), { label: 'otro equipo' });
  const busy = runGate(root, profile, task);
  assert.equal(busy.busy, true);
  assert.equal(busy.pass, false);
  assert.match(busy.tail, /otro equipo/);
  held.release();
  assert.equal(runGate(root, profile, task).pass, true);
});
