import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { matches } from './glob.mjs';
import { describeHolder, withGateLock } from './lock.mjs';

// El designer guarda sus archivos en design/: no son parte del scope del código pero tampoco una violación.
export const DESIGN_PATHS = ['design/**'];

const git = (root, args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });

// Lo cambiado respecto de la base de la tarea: commits de la rama, cambios en el árbol y archivos nuevos.
const baseRef = (root, base) => {
  const mb = base ? git(root, ['merge-base', 'HEAD', base]) : { status: 1 };
  return mb.status === 0 ? mb.stdout.trim() : 'HEAD';
};

export function changedFiles(root, base) {
  if (git(root, ['rev-parse', '--git-dir']).status !== 0) return null;
  const ref = baseRef(root, base);
  const tracked = git(root, ['diff', '--name-only', ref]).stdout.split('\n');
  const untracked = git(root, ['ls-files', '-o', '--exclude-standard']).stdout.split('\n');
  return [...new Set([...tracked, ...untracked].filter(Boolean))].filter((p) => !p.startsWith('.harness/'));
}

export const headSha = (root) => { const r = git(root, ['rev-parse', 'HEAD']); return r.status === 0 ? r.stdout.trim() : ''; };
// Commits nuevos sobre un HEAD anterior: la evidencia real de que un executor trabajó (0 si no hay git o no hay punto de partida).
export function newCommits(root, since) {
  if (!since) return 0;
  const r = git(root, ['rev-list', '--count', `${since}..HEAD`]);
  return r.status === 0 ? Number(r.stdout.trim()) || 0 : 0;
}

const hashOf = (root, f) => {
  const r = git(root, ['hash-object', '--', f]);
  return r.status === 0 ? r.stdout.trim() : 'deleted';
};

// Línea base al aprobar: lo que ya estaba sucio antes de empezar no es de la tarea (se guarda su hash).
export function snapshotDirty(root, base) {
  const files = changedFiles(root, base);
  return files ? Object.fromEntries(files.map((f) => [f, hashOf(root, f)])) : {};
}

// Scope manifest: lo cambiado tiene que caer dentro de task.paths. Comprobación mecánica, no del LLM.
export function checkScope(root, task) {
  const files = changedFiles(root, task.base);
  if (files === null || !task.paths?.length) return { checked: false, violations: [] };
  const base = task.baseline || {};
  const mine = files.filter((f) => base[f] === undefined || base[f] !== hashOf(root, f)); // el archivo ya sucio solo cuenta si cambió después
  return { checked: true, files: mine, ignored: files.length - mine.length, violations: mine.filter((f) => !matches(f, [...task.paths, ...DESIGN_PATHS])) };
}

// Guardia de tests: el agente que arregla código no puede debilitar la verificación sobre ese código. Comprobación mecánica sobre el diff.
export const TEST_PATHS = ['**/*.test.*', '**/*.spec.*', '**/__tests__/**', '**/test/**', '**/tests/**', '**/test_*.py', '**/*_test.py', '**/*_test.go', '**/*Test.java', '**/*Tests.cs'];
// Línea que afirma o declara un caso: expect(, assert*(, should., it(/test(/describe(, def test_, func Test, @Test.
const CHECK_RE = /\b(expect|assert\w*|should)\s*[.(]|\b(it|test|describe|specify)(\.\w+)?\s*\(|^\s*(async\s+)?def test_|^\s*func Test|@Test\b|\bself\.assert\w*\(/;
// Marcas que apagan un caso sin borrarlo.
const SKIP_RE = /\b(it|test|describe)\.(skip|todo)\b|\b(xit|xtest|xdescribe)\s*\(|@pytest\.mark\.(skip|xfail)|\bpytest\.skip\(|\bt\.Skip(Now)?\(|#\[ignore\]|@Disabled|@Ignore\b/;

export function checkTestIntegrity(root, task, profile = {}) {
  const files = changedFiles(root, task.base);
  if (files === null) return { checked: false, violations: [] };
  const ref = baseRef(root, task.base);
  const globs = profile.gate?.testPaths || TEST_PATHS;
  const base = task.baseline || {};
  const violations = [];
  for (const f of files.filter((p) => matches(p, globs) && (base[p] === undefined || base[p] !== hashOf(root, p)))) {
    const tracked = git(root, ['ls-files', '--error-unmatch', '--', f]).status === 0;
    const diff = tracked ? git(root, ['diff', '-U0', ref, '--', f]).stdout.split('\n') : readFileSync(join(root, f), 'utf8').split('\n').map((l) => `+${l}`);
    const count = (sign, re) => diff.filter((l) => l[0] === sign && !l.startsWith(sign.repeat(3)) && re.test(l.slice(1))).length;
    const removed = count('-', CHECK_RE), added = count('+', CHECK_RE), skipped = count('+', SKIP_RE);
    if (removed > added) violations.push({ file: f, why: `quita ${removed - added} verificación(es) neta(s)` });
    else if (skipped) violations.push({ file: f, why: `apaga ${skipped} caso(s) con skip/todo/ignore` });
  }
  return { checked: true, violations };
}

// Una tarea T2 no corre contra una base remota: el host de DATABASE_URL tiene que ser local (sin leer ni mostrar credenciales).
export function checkLocalDb(root, profile) {
  const file = join(root, profile.gate.dbEnvFile || '.env');
  if (!existsSync(file)) return { checked: false, ok: true };
  const m = readFileSync(file, 'utf8').match(/^DATABASE_URL=["']?[^@\n]*@([^:/?"'\n]+)/m);
  if (!m) return { checked: false, ok: true };
  const host = m[1];
  return { checked: true, host, ok: ['localhost', '127.0.0.1', '::1', 'postgres', 'postgres-test'].includes(host) };
}

export function runGate(root, profile, task) {
  const scope = checkScope(root, task);
  if (scope.violations.length) {
    return { pass: false, reason: 'scope', scope, ms: 0, tail: `fuera de scope: ${scope.violations.join(', ')}` };
  }
  if (task.allowTestChanges !== true && profile.gate.testGuard !== false) {
    const tests = checkTestIntegrity(root, task, profile);
    if (tests.violations.length) {
      return { pass: false, reason: 'tests debilitados', scope, ms: 0, tail: `tests debilitados: ${tests.violations.map((v) => `${v.file} (${v.why})`).join('; ')}. Arregla el código, no el test; si es legítimo, el humano usa --allow-test-changes` };
    }
  }
  if (task.tier === 'T2' && profile.gate.requireLocalDb !== false) {
    const db = checkLocalDb(root, profile);
    if (!db.ok) return { pass: false, reason: 'db no local', ms: 0, tail: `DATABASE_URL apunta a ${db.host}: una tarea T2 solo corre contra una base local`, scope };
  }
  if (!profile.gate.cmd) return { pass: false, reason: 'sin gate configurado', ms: 0, tail: '', scope };
  const t0 = Date.now();
  // typecheckCmd: `next build` no revisa los specs; un `tsc --noEmit` opcional del perfil sí. T2: pasos extra, por ejemplo aplicar la migración a la base de pruebas.
  const cmd = [profile.gate.cmd, profile.gate.typecheckCmd, task.tier === 'T2' && profile.gate.t2Cmd].filter(Boolean).join(' && ');
  // Un solo gate a la vez entre los worktrees del repo (comparten Postgres, Redis, puertos). Esperar no cuenta como fallo.
  const locked = withGateLock(root, profile, () => spawnSync(cmd, { cwd: root, shell: true, encoding: 'utf8', timeout: profile.gate.timeoutMs }), {
    label: root, onWait: (h) => console.error(`gate: esperando a ${describeHolder(h)}…`),
  });
  if (!locked.ran) return { pass: false, busy: true, reason: 'gate ocupado', ms: Date.now() - t0, tail: `otro gate lo tiene: ${describeHolder(locked.holder)}; vuelve a intentarlo`, scope };
  const r = locked.result;
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').slice(-15).join('\n');
  return { pass: r.status === 0, reason: r.status === 0 ? 'ok' : `exit ${r.status}`, ms: Date.now() - t0 - locked.waitedMs, waitedMs: locked.waitedMs, tail: out, scope };
}
