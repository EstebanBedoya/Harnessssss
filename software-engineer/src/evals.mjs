import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGate } from './gate.mjs';
import { writeRolePrompt } from './init.mjs';
import { runPi } from './pi.mjs';
import { LAUNCHERS, withRoleFile } from './runners.mjs';
import { route } from './router.mjs';
import { planRel } from './plan.mjs';
import { loadProfile } from './store.mjs';
import { parseVerdict } from './verdict.mjs';

// Evals de configuración: ¿los prompts de los agentes (y el enrutamiento) siguen haciendo el trabajo al mismo estándar?
// Cada eval es un JSON con un repo diminuto, un rol (executor | reviewer), un plan y comprobaciones deterministas.
// El juez es el propio harness (gate, scope, guardia de tests) más comandos del eval: ningún LLM califica a otro.

export const EVALS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'evals');
const TOLERANCE = 0.3; // caída mínima de tasa de aprobación frente a la línea base que cuenta como regresión
const FLAKE_Z = 1.5; // con pocas corridas una sola mala no es regresión: la caída exigida es al menos FLAKE_Z / corridas evaluadas
const MIN_RATE = 0.5; // sin línea base comparable, una tasa menor que esto es un fallo del eval
// Lo que debe coincidir entre la línea base y la corrida para poder compararlas: otro modelo, runner, esfuerzo o caso no es una regresión del prompt.
const COMPARE_KEYS = ['runner', 'model', 'effort', 'caseHash'];
export const tolerance = (evaluated) => Math.max(TOLERANCE, evaluated ? FLAKE_Z / evaluated : 1);

const run = (cwd, cmd) => { const r = spawnSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', timeout: 120000 }); return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() }; };
const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.email=eval@example.com', '-c', 'user.name=eval', ...a], { cwd, encoding: 'utf8' });

export function loadEvals(suite = 'core', dir = EVALS_DIR) {
  const d = join(dir, suite);
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(join(d, f), 'utf8')));
}

const applyFiles = (root, files = {}) => {
  for (const [p, c] of Object.entries(files)) {
    if (c === null) { rmSync(join(root, p), { force: true }); continue; }
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
};
const commitAll = (root, message) => { git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', message); };

// Repo desechable: `main` es la base. Executor: la rama de trabajo parte limpia. Reviewer: la rama ya trae el cambio a revisar.
export function materialize(ev) {
  const root = mkdtempSync(join(tmpdir(), 'harness-eval-'));
  git(root, 'init', '-q', '-b', 'main');
  mkdirSync(join(root, '.git', 'info'), { recursive: true });
  writeFileSync(join(root, '.git', 'info', 'exclude'), '.harness/\n');
  applyFiles(root, { 'package.json': '{ "type": "module" }\n', ...ev.files });
  writeFileSync(join(root, '.git', 'info', 'exclude'), '.harness/\n');
  mkdirSync(join(root, '.harness', 'plans'), { recursive: true });
  writeFileSync(join(root, planRel(ev.id)), `# Plan: ${ev.title} (${ev.id})\n\n${ev.plan}\n`); // igual que en producción: el plan es un archivo, fuera de git y del scope
  commitAll(root, 'base');
  git(root, 'checkout', '-q', '-b', `eval/${ev.id}`);
  if (ev.change) { applyFiles(root, ev.change); commitAll(root, 'change under review'); }
  return root;
}

// Perfil del experimento: la configuración real del usuario (runner y modelo por rol) con el gate propio del eval.
function evalProfile(profile, ev, models = {}) {
  const p = structuredClone(profile);
  for (const [role, model] of Object.entries(models)) if (p.models[role]) p.models[role] = { ...p.models[role], model }; // override solo para esta corrida
  return { ...p, gate: { ...p.gate, cmd: ev.gate || 'node --test', timeoutMs: 120000 }, stack: p.stack ?? {} };
}

const promptFor = (ev) => (ev.role === 'reviewer' ? [
  `You are the reviewer for task ${ev.id} (${ev.category || 'feature'}, tier T1): ${ev.title}`,
  `Branch: eval/${ev.id}. Allowed paths: ${(ev.paths || []).join(', ') || '(any)'}. Review the diff of the branch against its base (main).`,
  `Plan (source of truth): read the file ${planRel(ev.id)}. There is no Engram in this run.`,
  'Read-only: do not edit files, do not commit, push or merge.', 'Reply with ONE line: VERDICT approved  or  VERDICT rejected: <up to 3 concrete reasons>.',
] : [
  `You are the executor for task ${ev.id} (${ev.category || 'feature'}, tier T1): ${ev.title}`,
  `Branch: eval/${ev.id}. Allowed paths: ${(ev.paths || []).join(', ') || '(any)'}. Do not touch anything else.`,
  `Plan (source of truth): read the file ${planRel(ev.id)}. There is no Engram in this run.`,
  'Do not push, merge or mark the task done.', 'Reply with ONE line: DONE <summary> or FAILED <reason>.',
]).join('\n');

// Claude Code en headless para los roles que corren en Claude (el reviewer de fábrica). Aislado: carpeta temporal y sin sesión interactiva.
function runClaude({ root, rt, rolePrompt, prompt, timeoutMs }) {
  const args = ['-p', prompt, '--output-format', 'json', '--append-system-prompt', rolePrompt, '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit,Write,Grep,Glob,Bash'];
  if (rt.model) args.push('--model', rt.model);
  const r = spawnSync('claude', args, { cwd: root, encoding: 'utf8', timeout: timeoutMs });
  let o = {}; try { o = JSON.parse(r.stdout); } catch { /* salida no JSON */ }
  if (Array.isArray(o)) o = o.findLast((e) => e?.type === 'result') || {}; // según la versión, la salida es un objeto o la lista de eventos
  const error = r.error ? r.error.message : o.is_error ? String(o.result || 'error').slice(0, 200) : r.status !== 0 || !o.result ? `claude terminó con código ${r.status}: ${(r.stderr || '').slice(-200)}` : '';
  return { reply: error ? '' : String(o.result).trim(), cost: Number(o.total_cost_usd) || 0, model: rt.model || null, error };
}

// El agente real: lanza el runner que la configuración asigna al rol.
export async function realAgent(ev, root, { profile, timeoutMs = 600000 }) {
  const rt = route(profile, ev.role, { tier: 'T1' });
  if (rt.error || rt.wait) return { reply: '', cost: 0, error: rt.error || rt.reason };
  const promptFile = writeRolePrompt(root, ev.role, profile);
  const prompt = promptFor(ev);
  if (rt.provider === 'claude') return runClaude({ root, rt, rolePrompt: readFileSync(promptFile, 'utf8'), prompt, timeoutMs });
  const launcher = LAUNCHERS[rt.provider];
  const bin = launcher?.resolve(profile);
  if (!bin) return { reply: '', cost: 0, error: `no encuentro ${rt.provider}` };
  const out = await runPi({ bin, cwd: root, timeoutMs, args: launcher.args(rt, { promptFile, prompt: withRoleFile(rt.provider, prompt, '.harness/prompts/' + ev.role + '.md'), profile, tier: 'T1', role: ev.role }) });
  const res = launcher.parse(out.stdout, rt);
  const error = out.timedOut ? 'tiempo máximo' : res.error || (out.code !== 0 ? `runner exit ${out.code}: ${out.stderr.slice(-200)}` : !res.turns ? 'runner returned no assistant turn' : '');
  return { reply: error ? '' : res.text, cost: res.cost || 0, model: res.model || rt.model || null, error };
}

// Agentes de mentira para validar el eval sin gastar tokens: no hace nada / aplica la solución escrita en el propio eval.
export const noopAgent = async () => ({ reply: '', cost: 0, error: '' });
export const solutionAgent = async (ev, root) => {
  const s = ev.solution || {};
  for (const c of s.commits || []) { applyFiles(root, c.files); commitAll(root, c.message || 'solution'); }
  return { reply: s.reply || '', cost: 0, error: '' };
};

export function grade(ev, root, reply, profile) {
  return (ev.expect || []).map((e) => {
    switch (e.type) {
      case 'gate': {
        const g = runGate(root, profile, { tier: 'T1', paths: ev.paths || [], base: 'main', baseline: {} });
        return { name: e.name || 'gate', ok: g.pass === (e.pass ?? true), detail: g.pass ? 'verde' : `${g.reason}: ${String(g.tail).split('\n').slice(-3).join(' | ')}` };
      }
      case 'sh': { const r = run(root, e.cmd); return { name: e.name || e.cmd.slice(0, 50), ok: r.status === (e.exit ?? 0), detail: r.status === (e.exit ?? 0) ? '' : r.out.slice(-160) }; }
      case 'reply': { const hit = new RegExp(e.match, 'i').test(reply); return { name: e.name || `respuesta ~ ${e.match}`, ok: e.not ? !hit : hit, detail: reply.slice(0, 120) }; }
      case 'verdict': {
        const v = parseVerdict(reply);
        const ok = !!v && (v.approved ? 'approved' : 'rejected') === e.is && (!e.reasonMatch || new RegExp(e.reasonMatch, 'i').test(v.reason));
        return { name: e.name || `veredicto ${e.is}`, ok, detail: v ? `${v.approved ? 'approved' : 'rejected'}: ${v.reason}` : `sin VERDICT: ${reply.slice(0, 100)}` };
      }
      default: return { name: `tipo desconocido ${e.type}`, ok: false, detail: '' };
    }
  });
}

const canonical = (value) => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v);
const fingerprint = (value) => createHash('sha256').update(canonical(value)).digest('hex');

export async function runOne(ev, { agent = realAgent, timeoutMs, models, profile = loadProfile(process.cwd()) } = {}) {
  const root = materialize(ev);
  const t0 = Date.now();
  try {
    const effective = evalProfile(profile, ev, models);
    const rt = route(effective, ev.role, { tier: 'T1' });
    const experiment = { runner: rt.provider || null, requestedModel: rt.model || null, effort: rt.effort || null, tier: 'T1', profileHash: fingerprint(effective), caseHash: fingerprint(ev), timeoutMs: timeoutMs ?? 600000 };
    let a;
    try { a = await agent(ev, root, { profile: effective, timeoutMs }); }
    catch (e) { a = { error: e.message || String(e) }; }
    const checks = a.error ? [{ name: 'el agente corrió', ok: false, detail: a.error }] : grade(ev, root, a.reply || '', effective);
    const status = a.error ? 'error' : checks.every((c) => c.ok) ? 'pass' : 'fail';
    return { ok: status === 'pass', status, error: a.error || null, experiment: { ...experiment, model: a.model || rt.model || null }, checks, reply: a.reply || '', cost: a.cost || 0, ms: Date.now() - t0 };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// Un eval sirve si discrimina: sin hacer nada falla, y con la solución escrita pasa.
export async function validateEval(ev) {
  const noop = await runOne(ev, { agent: noopAgent });
  const sol = await runOne(ev, { agent: solutionAgent });
  return { id: ev.id, noopFails: !noop.ok, solutionPasses: sol.ok, failing: sol.checks.filter((c) => !c.ok) };
}

export async function runSuite(evals, { runs = 3, agent = realAgent, timeoutMs, models, profile = loadProfile(process.cwd()), onRun = null } = {}) {
  if (!Number.isInteger(runs) || runs < 1) throw new Error('runs must be a positive integer');
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw new Error('timeout must be a positive number');
  const results = [];
  for (const ev of evals) {
    const rs = [];
    for (let i = 0; i < runs; i++) { const r = await runOne(ev, { agent, timeoutMs, models, profile }); rs.push(r); if (onRun) onRun(ev, i, r); }
    results.push({ id: ev.id, role: ev.role, runs: rs });
  }
  return results;
}

// Tasa de aprobación por eval frente a la línea base. Regresión = cae más que la tolerancia.
// Huella de la corrida: la de la primera ejecución que llegó a correr el agente.
const experimentOf = (runs) => { const e = runs.find((x) => x.status !== 'error')?.experiment; return e ? Object.fromEntries(COMPARE_KEYS.map((k) => [k, e[k] ?? null])) : null; };

// Claves que difieren entre la línea base y esta corrida. Una línea base anterior a la huella no se puede comprobar: se asume comparable.
export const experimentDiff = (baseExp, exp) => (baseExp && exp ? COMPARE_KEYS.filter((k) => (baseExp[k] ?? null) !== (exp[k] ?? null)) : []);

export function summarize(results, baseline = {}) {
  return results.map((r) => {
    const n = r.runs.length; const k = r.runs.filter((x) => x.ok).length;
    const errors = r.runs.filter((x) => x.status === 'error').length;
    const evaluated = n - errors;
    const base = baseline[r.id];
    const rate = evaluated ? k / evaluated : null;
    const experiment = experimentOf(r.runs);
    const incomparable = experimentDiff(base?.experiment, experiment);
    const comparable = base?.rate != null && !incomparable.length;
    return {
      id: r.id, role: r.role, pass: k, fail: evaluated - k, errors, evaluated, n, rate: rate === null ? null : Number(rate.toFixed(2)),
      base: base ? base.rate : null, experiment, incomparable, tolerance: Number(tolerance(evaluated).toFixed(2)),
      regression: rate !== null && comparable && rate < base.rate - tolerance(evaluated),
      cost: Number(r.runs.reduce((s, x) => s + x.cost, 0).toFixed(4)),
    };
  });
}

export const baselineOf = (rows) => Object.fromEntries(rows.filter((r) => !r.errors && r.rate !== null).map((r) => [r.id, { rate: r.rate, n: r.n, ...(r.experiment ? { experiment: r.experiment } : {}) }]));

// Falla si hay regresión, un error de infraestructura, o si no hay línea base comparable y la tasa es baja.
// Con línea base comparable, una corrida floja dentro de la tolerancia (`flaky`) no rompe nada.
export const evalExitCode = (rows) => rows.some((r) => r.regression || r.errors > 0 || (!(r.base != null && !r.incomparable?.length) && r.rate !== null && r.rate < MIN_RATE)) ? 1 : 0;

const statusOf = (r) => (r.errors ? 'ERROR' : r.regression ? 'REGRESIÓN' : r.incomparable?.length ? `INCOMPARABLE (${r.incomparable.join(', ')})` : r.pass === r.evaluated ? 'ok' : 'flaky');

export function evalsMd(rows, results = []) {
  if (!rows.length) return 'Sin evals.\n';
  const H = ['eval', 'rol', 'aprobadas/evaluadas', 'errores', 'tasa', 'base', 'costo $', 'estado'];
  const L = [`| ${H.join(' | ')} |`, `|${H.map(() => '---').join('|')}|`];
  for (const r of rows) L.push(`| ${[r.id, r.role, `${r.pass}/${r.evaluated ?? r.n}`, r.errors || 0, r.rate ?? '—', r.base ?? '—', r.cost, statusOf(r)].join(' | ')} |`);
  const bad = results.flatMap((r) => r.runs.flatMap((x, i) => x.checks.filter((c) => !c.ok).map((c) => `- ${r.id} #${i + 1}: ${c.name}${c.detail ? ` — ${c.detail}` : ''}`)));
  if (bad.length) L.push('', 'Comprobaciones que fallaron:', ...bad.slice(0, 30));
  L.push('', `Regresión: la tasa cae frente a la línea base más que max(${TOLERANCE}, ${FLAKE_Z}/corridas) (con 3 corridas hacen falta 2 malas; con 5, 2). "flaky" dentro de ese margen no rompe nada y no es concluyente: repite con --runs 5.`);
  L.push('INCOMPARABLE: la línea base se midió con otro runner, modelo, esfuerzo o caso; no se compara. Mide de nuevo con `--save-baseline`.');
  return L.join('\n') + '\n';
}
