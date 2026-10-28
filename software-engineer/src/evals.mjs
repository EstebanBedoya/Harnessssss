import { spawnSync } from 'node:child_process';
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
const TOLERANCE = 0.3; // caída de tasa de aprobación frente a la línea base que cuenta como regresión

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
function evalProfile(root, ev, models = {}) {
  const p = loadProfile(root);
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
  const error = r.error ? r.error.message : o.is_error ? String(o.result || 'error').slice(0, 200) : !o.result ? `claude terminó con código ${r.status}: ${(r.stderr || '').slice(-200)}` : '';
  return { reply: error ? '' : String(o.result).trim(), cost: Number(o.total_cost_usd) || 0, error };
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
  return { reply: res.error || out.timedOut ? '' : res.text, cost: res.cost || 0, error: out.timedOut ? 'tiempo máximo' : res.error };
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

export async function runOne(ev, { agent = realAgent, timeoutMs, models } = {}) {
  const root = materialize(ev);
  const t0 = Date.now();
  try {
    const profile = evalProfile(root, ev, models);
    const a = await agent(ev, root, { profile, timeoutMs });
    const checks = a.error ? [{ name: 'el agente corrió', ok: false, detail: a.error }] : grade(ev, root, a.reply || '', profile);
    return { ok: checks.every((c) => c.ok), checks, reply: (a.reply || '').slice(0, 300), cost: a.cost || 0, ms: Date.now() - t0 };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// Un eval sirve si discrimina: sin hacer nada falla, y con la solución escrita pasa.
export async function validateEval(ev) {
  const noop = await runOne(ev, { agent: noopAgent });
  const sol = await runOne(ev, { agent: solutionAgent });
  return { id: ev.id, noopFails: !noop.ok, solutionPasses: sol.ok, failing: sol.checks.filter((c) => !c.ok) };
}

export async function runSuite(evals, { runs = 3, agent = realAgent, timeoutMs, models, onRun = null } = {}) {
  const results = [];
  for (const ev of evals) {
    const rs = [];
    for (let i = 0; i < runs; i++) { const r = await runOne(ev, { agent, timeoutMs, models }); rs.push(r); if (onRun) onRun(ev, i, r); }
    results.push({ id: ev.id, role: ev.role, runs: rs });
  }
  return results;
}

// Tasa de aprobación por eval frente a la línea base. Regresión = cae más que la tolerancia.
export function summarize(results, baseline = {}) {
  return results.map((r) => {
    const n = r.runs.length; const k = r.runs.filter((x) => x.ok).length;
    const base = baseline[r.id];
    const rate = n ? k / n : 0;
    return { id: r.id, role: r.role, pass: k, n, rate: Number(rate.toFixed(2)), base: base ? base.rate : null, regression: !!base && rate < base.rate - TOLERANCE, cost: Number(r.runs.reduce((s, x) => s + x.cost, 0).toFixed(4)) };
  });
}

export const baselineOf = (rows) => Object.fromEntries(rows.map((r) => [r.id, { rate: r.rate, n: r.n }]));

export function evalsMd(rows, results = []) {
  if (!rows.length) return 'Sin evals.\n';
  const H = ['eval', 'rol', 'aprobadas', 'tasa', 'base', 'costo $', 'estado'];
  const L = [`| ${H.join(' | ')} |`, `|${H.map(() => '---').join('|')}|`];
  for (const r of rows) L.push(`| ${[r.id, r.role, `${r.pass}/${r.n}`, r.rate, r.base ?? '—', r.cost, r.regression ? 'REGRESIÓN' : r.pass === r.n ? 'ok' : 'flaky'].join(' | ')} |`);
  const bad = results.flatMap((r) => r.runs.flatMap((x, i) => x.checks.filter((c) => !c.ok).map((c) => `- ${r.id} #${i + 1}: ${c.name}${c.detail ? ` — ${c.detail}` : ''}`)));
  if (bad.length) L.push('', 'Comprobaciones que fallaron:', ...bad.slice(0, 30));
  L.push('', `Tolerancia: una caída de más de ${TOLERANCE} frente a la línea base es regresión. Con pocas corridas por eval, "flaky" no es concluyente: repite con --runs 5.`);
  return L.join('\n') + '\n';
}
