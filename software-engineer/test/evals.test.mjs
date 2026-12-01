import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DEFAULT_PROFILE } from '../src/defaults.mjs';
import { baselineOf, evalExitCode, loadEvals, runOne, runSuite, summarize } from '../src/evals.mjs';
import { loadProfile } from '../src/store.mjs';

process.env.HARNESS_CONFIG = join(tmpdir(), `evals-no-global-${process.pid}.json`);
const fixture = loadEvals().find((ev) => ev.id === 'review-approves-clean-diff');
const cli = fileURLToPath(new URL('../bin/harness.mjs', import.meta.url));
const temporary = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'evals-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

test('evals inherit the invoking project profile and apply overrides without mutation', async (t) => {
  const project = temporary(t);
  mkdirSync(join(project, '.harness'));
  writeFileSync(join(project, '.harness/profile.json'), JSON.stringify({
    models: { reviewer: { provider: 'codex', model: 'original', effort: { T1: 'medium' } } },
    codex: { bin: '/custom/codex' }, gate: { cmd: 'project-specific-gate' },
  }));
  const profile = loadProfile(project);
  const original = structuredClone(profile);
  let calls = 0;
  const results = await runSuite([fixture], {
    profile, runs: 2, models: { reviewer: 'vendor/candidate' },
    agent: async (_, root, options) => {
      calls++;
      assert.notEqual(root, project);
      assert.equal(options.profile.codex.bin, '/custom/codex');
      assert.equal(options.profile.models.reviewer.provider, 'codex');
      assert.equal(options.profile.models.reviewer.model, 'vendor/candidate');
      assert.equal(options.profile.gate.cmd, 'node --test');
      options.profile.codex.bin = 'mutated by agent';
      return { reply: 'VERDICT approved', model: 'reported-candidate' };
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(profile, original);
  const [a, b] = results[0].runs;
  assert.equal(a.status, 'pass');
  assert.equal(a.experiment.runner, 'codex');
  assert.equal(a.experiment.requestedModel, 'vendor/candidate');
  assert.equal(a.experiment.model, 'reported-candidate');
  assert.equal(a.experiment.effort, 'medium');
  assert.equal(a.experiment.profileHash, b.experiment.profileHash);
  assert.equal(a.experiment.caseHash, b.experiment.caseHash);
  const changed = await runOne(fixture, { profile, models: { reviewer: 'other' }, agent: async () => ({ reply: 'VERDICT approved' }) });
  assert.notEqual(a.experiment.profileHash, changed.experiment.profileHash);
  assert.equal(a.experiment.caseHash, changed.experiment.caseHash);
});

test('evals distinguish quality failures from infrastructure errors and retain complete replies', async () => {
  let attempt = 0;
  const results = await runSuite([fixture], { profile: DEFAULT_PROFILE, runs: 4, agent: async () => {
    attempt++;
    if (attempt === 1) return { reply: `VERDICT approved${' '.repeat(400)}` };
    if (attempt === 2) return { reply: 'VERDICT rejected: wrong result' };
    if (attempt === 3) return { error: 'quota exhausted' };
    throw new Error('runner unavailable');
  } });
  assert.deepEqual(results[0].runs.map((r) => r.status), ['pass', 'fail', 'error', 'error']);
  assert.ok(results[0].runs[0].reply.length > 300);
  const [row] = summarize(results);
  assert.deepEqual([row.pass, row.fail, row.errors, row.evaluated, row.n, row.rate], [1, 1, 2, 2, 4, 0.5]);
  assert.equal(evalExitCode([row]), 1);
  assert.deepEqual(baselineOf([row]), {});
  const errors = summarize([{ id: fixture.id, runs: results[0].runs.slice(2) }], { [fixture.id]: { rate: 1 } });
  assert.equal(errors[0].rate, null);
  assert.equal(errors[0].regression, false);
  assert.equal(evalExitCode(errors), 1);
});

test('evals reject invalid run counts before calling an agent', async () => {
  for (const runs of [0, -1, 1.5, NaN]) {
    await assert.rejects(runSuite([fixture], { runs }), /positive integer/);
  }
});

test('eval CLI uses --root profile, records model identity, and fails without a baseline', (t) => {
  const root = temporary(t);
  const mock = join(root, 'mock-codex');
  mkdirSync(join(root, '.harness'));
  writeFileSync(mock, `#!${process.execPath}
if (process.env.EVAL_MOCK_EXIT) { console.error('transport unavailable'); process.exit(2); }
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: process.env.EVAL_MOCK_REPLY || 'VERDICT approved' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: {} }));
`);
  chmodSync(mock, 0o755);
  writeFileSync(join(root, '.harness/profile.json'), JSON.stringify({
    models: { reviewer: { provider: 'codex', model: 'original' } }, codex: { bin: mock },
  }));
  const output = join(root, 'results/candidate.json');
  const baseline = join(root, 'baselines/reference.json');
  const run = (extraEnv = {}, args = []) => spawnSync(process.execPath, [cli, 'eval', 'run', '--yes', '--root', root,
    '--only', fixture.id, '--runs', '1', '--reviewer-model', 'test/candidate', '--output', output, '--baseline', baseline, '--json', ...args], {
    encoding: 'utf8', env: { ...process.env, CODEX_BIN: mock, ...extraEnv },
  });
  const pass = run();
  assert.equal(pass.status, 0, pass.stderr);
  let artifact = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(artifact.schemaVersion, 2);
  assert.equal(artifact.results[0].runs[0].experiment.requestedModel, 'test/candidate');
  assert.equal(artifact.rows[0].pass, 1);
  const fail = run({ EVAL_MOCK_REPLY: 'VERDICT rejected: incorrect' });
  assert.equal(fail.status, 1, fail.stderr);
  assert.equal(JSON.parse(fail.stdout)[0].rate, 0);
  const error = run({ EVAL_MOCK_EXIT: '1' }, ['--save-baseline']);
  assert.equal(error.status, 1, error.stderr);
  artifact = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(artifact.rows[0].errors, 1);
  assert.equal(artifact.rows[0].rate, null);
  assert.match(artifact.results[0].runs[0].error, /runner exit 2/);
  assert.equal(existsSync(baseline), false);
  const save = run({}, ['--save-baseline']);
  assert.equal(save.status, 0, save.stderr);
  assert.equal(JSON.parse(readFileSync(baseline, 'utf8'))[fixture.id].rate, 1);
});

// ---------- línea base con huella y tolerancia ante flakes ----------
import { evalsMd, experimentDiff, tolerance } from '../src/evals.mjs';

const exp = (model = 'm1', extra = {}) => ({ runner: 'pi', model, effort: 'high', caseHash: 'c1', ...extra });
const mkRuns = (oks, experiment = exp()) => oks.map((ok) => ({ ok, status: ok ? 'pass' : 'fail', experiment, checks: [], cost: 0 }));
const res = (oks, experiment) => [{ id: 'e1', role: 'reviewer', runs: mkRuns(oks, experiment) }];

test('baseline records the experiment and ignores run-specific fields', () => {
  const rows = summarize(res([true, true, true], exp('m1', { profileHash: 'x', timeoutMs: 5 })));
  assert.deepEqual(rows[0].experiment, exp());
  assert.deepEqual(baselineOf(rows).e1.experiment, exp());
});

test('a baseline taken with another model is incomparable, never a regression', () => {
  const base = baselineOf(summarize(res([true, true, true], exp('m1'))));
  const other = summarize(res([false, false, false], exp('m2')), base);
  assert.deepEqual(other[0].incomparable, ['model']);
  assert.equal(other[0].regression, false);
  assert.match(evalsMd(other), /INCOMPARABLE \(model\)/);
  assert.equal(evalExitCode(other), 1, 'sin base comparable, 0/3 sigue siendo un fallo');
  assert.equal(evalExitCode(summarize(res([true, true, false], exp('m2')), base)), 0, 'sin base comparable, 2/3 pasa el mínimo');
  assert.deepEqual(experimentDiff(exp(), exp('m1', { caseHash: 'c2' })), ['caseHash']);
  assert.deepEqual(experimentDiff(undefined, exp()), [], 'una base anterior a la huella se asume comparable');
});

test('one bad run is not a regression; two are (3 and 5 runs)', () => {
  const base = baselineOf(summarize(res([true, true, true])));
  assert.equal(tolerance(3), 0.5);
  assert.equal(tolerance(5), 0.3);
  const one = summarize(res([true, true, false]), base);
  assert.equal(one[0].regression, false);
  assert.match(evalsMd(one), /flaky/);
  assert.equal(evalExitCode(one), 0, 'flaky dentro del margen no rompe');
  const two = summarize(res([true, false, false]), base);
  assert.equal(two[0].regression, true);
  assert.equal(evalExitCode(two), 1);
  const base5 = { e1: { rate: 1, n: 5, experiment: exp() } };
  assert.equal(summarize(res([true, true, true, true, false]), base5)[0].regression, false);
  assert.equal(summarize(res([true, true, true, false, false]), base5)[0].regression, true);
});
