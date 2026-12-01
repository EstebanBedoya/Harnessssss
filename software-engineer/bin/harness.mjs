#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { cwd } from 'node:process';
import { fileURLToPath } from 'node:url';
import { CATEGORIES } from '../src/defaults.mjs';
import { classify } from '../src/classify.mjs';
import { changedFiles, checkScope, headSha, newCommits, runGate, snapshotDirty } from '../src/gate.mjs';
import { judgeRun, parseVerdict } from '../src/verdict.mjs';
import { MAIN_ROLES, ROLES, RUNNERS, checkProfile, detectEnvironment, formatSummary, globalConfigFile, listPiModels, rolePatch } from '../src/config.mjs';
import { runWizard } from '../src/wizard.mjs';
import { Cancelled, createUI } from '../src/prompt.mjs';
import { checkAuth, formatAuth, runLogin } from '../src/auth.mjs';
import { fleetStale, formatFleet, formatUpgrade, formatVersion, upgrade, versionInfo } from '../src/upgrade.mjs';
import { fleetSnapshot } from '../src/fleet.mjs';
import { renderFrame, runTui } from '../src/tui.mjs';
import { resolvePi, runPi } from '../src/pi.mjs';
import { LAUNCHERS, formatRunEvent, isSettled, modelsFor, withRoleFile } from '../src/runners.mjs';
import * as herdr from '../src/herdr.mjs';
import { assignSkills, buildAgentsMd, detect, installAgents, installRoleSkills, proposeProfile, recommend, recommendationsMd, writeAgentsMd, writeRolePrompt } from '../src/init.mjs';
import { collect, collectCodex, collectRollup, piRunsAsSessions, ensureSchema, transcriptDir, writeGate, writeRun } from '../src/metrics.mjs';
import { taskWindows } from '../src/attribution.mjs';
import { report } from '../src/report.mjs';
import { compareExecutors, compareMd, qualityMd, qualityStats } from '../src/rollup.mjs';
import { checkPlan, planRel, scaffoldPlan } from '../src/plan.mjs';
import { EVALS_DIR, baselineOf, evalExitCode, evalsMd, loadEvals, runSuite, summarize, validateEval } from '../src/evals.mjs';
import { detectLegacy, diffText, reportMd, sdd } from '../src/migrate.mjs';
import { backlogInfo, bridgePidFile, clearBridgePid, ensureBridge, tick } from '../src/pixel.mjs';
import { route } from '../src/router.mjs';
import { dirs, getProfileValue, layersOf, loadBacklog, loadProfile, setProfileValue, writeJson } from '../src/store.mjs';
import { addTask, applyEvent, nextStep, setTaskPaths } from '../src/tasks.mjs';
import { readRows } from '../src/toonfile.mjs';
import { exploreReuse, reuseCheck } from '../src/reuse.mjs';
import { reindex } from '../src/graph.mjs';
import { addDep, analyze, formatGraph, removeDep } from '../src/taskgraph.mjs';
import { addDecision, formatDecisions, listDecisions } from '../src/decisions.mjs';
import { formatTrain, mergeTrain } from '../src/merge.mjs';
import { ATTENTION, formatEvent, formatTeams, teamStatus, teamUp, watchLoop, writeReport } from '../src/team.mjs';
import { encode } from '@toon-format/toon';

// Parser mínimo: positionals + --flag valor / --flag.
const argv = process.argv.slice(2);
const pos = []; const flag = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) {
    const k = argv[i].slice(2);
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) flag[k] = true; else flag[k] = argv[++i];
  } else pos.push(argv[i]);
}
const root = resolve(flag.root || cwd());
const out = (o) => console.log(JSON.stringify(o, null, 2));
const show = (o, fmt) => (flag.json ? out(o) : console.log(fmt(o))); // texto legible; --json imprime el objeto
const fail = (m, code = 1) => { console.error(`error: ${m}`); process.exit(code); };
const list = (v) => (v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : undefined);
const [cmd, sub, ...rest] = pos;
const CORE = resolve(dirname(fileURLToPath(import.meta.url)), '..'); // carpeta del harness-core (el clon desde el que se instaló)

const need = (id) => {
  const t = loadBacklog(root).tasks[id];
  if (!t) fail(`tarea desconocida: ${id}`);
  return t;
};

// Asistente de runners/modelos con menús, compartido por `harness config` y `harness init --apply`. Devuelve lo guardado.
async function configure({ offerInstall = false } = {}) {
  const profile = loadProfile(root);
  let env = detectEnvironment(profile);
  const interactive = !flag.yes && process.stdin.isTTY;
  const ui = interactive ? createUI() : null;
  try {
    if (ui && offerInstall) {
      for (const [what, cmdline] of Object.entries(env.install)) {
        const yes = await ui.select({ message: `${what} no está instalado. ¿Lo instalo con \`${cmdline}\`?`, options: [{ value: false, label: 'No, lo haré yo' }, { value: true, label: 'Sí, instalar ahora' }] });
        if (!yes) continue;
        const r = spawnSync(cmdline, { shell: true, stdio: 'inherit' });
        console.error(r.status === 0 ? `ok      ${what} instalado` : `error   no pude instalar ${what} (código ${r.status}); instálalo a mano y vuelve a correr \`harness config\``);
      }
      env = detectEnvironment(profile);
    }
    const r = await runWizard({
      profile, env, listModels: (runner) => modelsFor(profile, runner), yes: !ui, ui,
      auth: { check: (runner, model) => checkAuth(runner, { profile, model }), login: async (runner, model) => runLogin(runner, { profile, model }) },
      say: (m) => console.error(m),
    });
    if (r.cancelled) return { saved: [], cancelled: true };
    let global = !!flag.global;
    if (ui && Object.keys(r.patches).length) {
      ui.note(['', 'Cambios:', ...r.changes, ''].join('\n'));
      const where = await ui.select({
        message: 'Guardar los cambios en…',
        options: [{ value: 'project', label: 'Este proyecto', hint: dirs(root).profile }, { value: 'global', label: 'Global', hint: `todos tus proyectos · ${globalConfigFile()}` }, { value: 'cancel', label: 'No guardar' }],
      });
      if (where === 'cancel') return { saved: [], cancelled: true };
      global = where === 'global';
    }
    for (const [k, v] of Object.entries(r.patches)) setProfileValue(root, k, v, { global });
    return { saved: Object.keys(r.patches), scope: global ? 'global' : 'proyecto', interactive: !!ui, warnings: checkProfile(loadProfile(root), env) };
  } catch (e) {
    if (e instanceof Cancelled) return { saved: [], cancelled: true };
    throw e;
  }
}

try {
  switch (cmd) {
    case 'init': {
      const det = detect(root);
      const p = proposeProfile(root, det);
      const rec = recommend(root, det);
      const name = basename(root);
      const legacy = detectLegacy(root);
      const lock = legacy.items.find((i) => i.kind === 'skills-lock');
      p.profile.skills = { ...rec.skills, locked: lock?.locked || [] }; // lista blanca: solo estas skills (5.3)
      if (lock) p.profile.skills.project = [...new Set([...rec.skills.project, ...lock.locked.map((x) => x.name)])];
      p.profile.conventions = legacy.conventions;
      p.profile.rules = legacy.items.filter((i) => i.kind === 'guide').flatMap((g) => (g.headings || []).map((h) => ({ file: g.path, ...h })));
      const asg = assignSkills(p.profile.skills, { ui: p.profile.tiers.ui.length > 0 });
      p.profile.agents = Object.fromEntries(Object.entries(asg.assigned).map(([r, skills]) => [r, { skills }]));
      p.profile.skillsUnassigned = asg.unassigned;
      const scope = flag.sdd || 'all';
      const eproject = flag['engram-project'] || name;
      const safeSdd = (dry) => { try { return sdd(eproject, { scope, dry }); } catch (e) { return { error: e.message }; } };
      const d = dirs(root);
      if (!flag.apply) {
        out({
          mode: 'dry-run (usa --apply para escribir)', project: name, ...p, recommend: rec, environment: detectEnvironment(p.profile),
          agentSkills: Object.fromEntries(Object.entries(p.profile.agents).map(([r, v]) => [r, v.skills])), skillsUnassigned: asg.unassigned,
          legacy: { items: legacy.items.map(({ headings, locked, ...i }) => i), conventions: legacy.conventions },
          sdd: safeSdd(true),
          would_write: ['.harness/profile.json', '.harness/backlog.json', '.harness/migration.md', '.harness/recommendations.md', 'AGENTS.md (o .harness/AGENTS.proposed.md si ya existe una guía)', '.claude/agents/*.md (5 agentes con un bloque del proyecto; lo editado a mano no se pisa)', 'asistente de runners y modelos (solo en una terminal; `--yes` lo omite; después: `harness config`)', `Engram: copia sdd/* → harness/* (--sdd ${scope})`],
        });
        break;
      }
      if (existsSync(d.profile) && !flag.force) fail('ya existe .harness/profile.json; usa --force para reemplazarlo');
      writeJson(d.profile, p.profile);
      if (!existsSync(d.backlog)) writeJson(d.backlog, { tasks: {} });
      const agentsMd = writeAgentsMd(root, buildAgentsMd(name, p.profile, legacy));
      const agents = installAgents(root, { force: !!flag.force, profile: p.profile, name });
      const commands = installRoleSkills(root, p.profile);
      const recFile = join(d.base, 'recommendations.md');
      writeFileSync(recFile, recommendationsMd(name, p.profile, rec, det));
      const setup = flag.yes || !process.stdin.isTTY ? { skipped: 'sin terminal o con --yes: reparto recomendado; cámbialo con `harness config`' } : await configure({ offerInstall: true });
      const sddResult = safeSdd(false);
      const guide = legacy.items.find((i) => i.kind === 'guide');
      const agentsDiff = agentsMd.proposal && guide ? diffText(join(root, guide.path), agentsMd.proposal) : '';
      const report = join(d.base, 'migration.md');
      writeFileSync(report, reportMd(name, legacy, sddResult, { agentsDiff }));
      out({ project: name, written: [d.profile, d.backlog, report, recFile], setup, agentsMd, agents, commands, agentSkills: Object.fromEntries(Object.entries(p.profile.agents).map(([r, v]) => [r, v.skills])), sdd: sddResult, legacyFound: legacy.items.length, recommend: rec, notes: p.notes, committed: false });
      break;
    }
    case 'agents': {
      if (sub !== 'sync') fail('uso: agents sync [--reassign] [--force]');
      const d = dirs(root);
      if (!existsSync(d.profile)) fail('no hay .harness/profile.json: corre primero `harness init --apply`');
      const profile = loadProfile(root);
      const name = basename(root);
      const det = detect(root);
      const legacy = detectLegacy(root);
      // Solo se escribe lo que se calcula (reglas, reparto de skills): nunca el perfil fusionado, o los valores por defecto
      // se congelarían en el archivo del proyecto y taparían las mejoras futuras.
      let changed = false;
      const persist = (key, value) => { setProfileValue(root, key, value); profile[key.split('.')[0]] = value; changed = true; };
      if (!profile.rules) persist('rules', legacy.items.filter((i) => i.kind === 'guide').flatMap((g) => (g.headings || []).map((h) => ({ file: g.path, ...h }))));
      if (!profile.agents || flag.reassign) {
        const asg = assignSkills(profile.skills || { core: [], project: [] }, { ui: (profile.tiers?.ui || []).length > 0 });
        persist('agents', Object.fromEntries(Object.entries(asg.assigned).map(([r, skills]) => [r, { skills }])));
        persist('skillsUnassigned', asg.unassigned);
      }
      const agents = installAgents(root, { force: !!flag.force, profile, name });
      const commands = installRoleSkills(root, profile);
      const recFile = join(d.base, 'recommendations.md');
      writeFileSync(recFile, recommendationsMd(name, profile, recommend(root, det), det));
      // La propuesta de AGENTS.md es un archivo generado: se mantiene al día. Un AGENTS.md o CLAUDE.md real nunca se toca.
      const proposal = join(d.base, 'AGENTS.proposed.md');
      const proposalRefreshed = existsSync(proposal);
      if (proposalRefreshed) writeFileSync(proposal, buildAgentsMd(name, profile, legacy));
      out({ profile: changed ? 'completed and saved' : 'unchanged', agents, commands, agentsProposal: proposalRefreshed ? 'refreshed' : 'none', recommendations: recFile, agentSkills: Object.fromEntries(Object.entries(profile.agents).map(([r, v]) => [r, v.skills])) });
      break;
    }
    case 'pixel': {
      // Puente Herdr → Pixel Agents: muestra a los agentes de Codex en la oficina. Uso: harness pixel bridge [--once] [--interval ms] [--cwd-prefix DIR]
      if (sub !== 'bridge') fail('uso: pixel bridge [--once] [--interval 1500] [--all] [--cwd-prefix DIR] [--project-dir DIR]');
      if (!herdr.inHerdr()) fail('hay que correrlo dentro de Herdr (HERDR_ENV=1)');
      const prefix = flag.all ? null : (typeof flag['cwd-prefix'] === 'string' ? flag['cwd-prefix'] : root);
      const trackedDir = flag['project-dir'] || transcriptDir(root);
      const log = (m) => console.error(`[pixel-bridge ${new Date().toISOString().slice(11, 19)}] ${m}`);
      let state = { prev: new Map(), sig: '' };
      const once = async () => { state = await tick(state, { cwdPrefix: prefix, trackedDir, info: () => backlogInfo(root), log }); return state; };
      if (flag.once) { const s = await once(); out({ servers: s.servers, sent: s.sent }); break; }
      log(`vigilando agentes de Codex en Herdr${prefix ? ` (cwd bajo ${prefix})` : ' (todos)'}; carpeta que vigila Pixel Agents: ${trackedDir}; Ctrl+C para salir`);
      mkdirSync(join(root, '.harness'), { recursive: true });
      writeFileSync(bridgePidFile(root), String(process.pid));
      const bye = () => { clearBridgePid(root); process.exit(0); };
      process.on('SIGINT', bye); process.on('SIGTERM', bye);
      // Se apaga solo: sin servidor de Pixel Agents, o sin agentes de Codex, durante --idle-exit segundos (por defecto 600).
      const idleMs = Number(flag['idle-exit'] || 600) * 1000;
      let lastActive = Date.now();
      for (;;) {
        try { const s = await once(); if (s.servers > 0 && s.prev.size > 0) lastActive = Date.now(); } catch (e) { log(`error: ${e.message}`); }
        if (Date.now() - lastActive > idleMs) { log('sin actividad: me apago'); bye(); }
        await new Promise((r) => setTimeout(r, Number(flag.interval || 1500)));
      }
    }
    case 'categories': out(CATEGORIES); break;
    case 'classify': out(classify(loadProfile(root), sub, list(flag.paths) || [])); break;
    case 'task': {
      const profile = loadProfile(root);
      if (sub === 'add') {
        if (!flag.title || !flag.category) fail('uso: task add <id> --title T --category C [--paths a,b] [--allow-test-changes]');
        const added = addTask(root, profile, { id: rest[0], title: flag.title, category: flag.category, paths: list(flag.paths) || [], allowTestChanges: !!flag['allow-test-changes'] });
        out({ ...added, plan: scaffoldPlan(root, added) }); // el esqueleto del plan queda listo para llenar: es la fuente de verdad
      } else if (sub === 'approve') {
        const t0 = need(rest[0]);
        const baseline = snapshotDirty(root, t0.base);
        out({ ...applyEvent(root, profile, rest[0], 'approve', { by: flag.by, baseline }), baselineFiles: Object.keys(baseline).length, plan: checkPlan(root, t0) });
      }
      else if (sub === 'paths') {
        if (!rest[0] || (!flag.add && !flag.remove)) fail('uso: task paths <id> [--add a,b] [--remove c]');
        out(setTaskPaths(root, profile, rest[0], { add: list(flag.add), remove: list(flag.remove) }));
      }
      else if (sub === 'redesign') out(applyEvent(root, profile, rest[0], 'redesign'));
      else if (sub === 'event') out(applyEvent(root, profile, rest[0], rest[1], { provider: flag.provider }));
      else if (sub === 'list') out(Object.values(loadBacklog(root).tasks).map((t) => ({ id: t.id, category: t.category, tier: t.tier, status: t.status, attempts: t.attempts })));
      else fail('uso: task add|approve|paths|redesign|event|list');
      break;
    }
    case 'team': {
      const profile = loadProfile(root);
      if (sub === 'up') {
        if (!rest.length) fail('uso: team up <equipo…> [--no-herdr] [--base ref]');
        const r = teamUp(root, profile, rest, { hd: herdr, useHerdr: !flag['no-herdr'], base: flag.base || null });
        show(r, (rows) => rows.map((t) => `${t.team}: ${t.status} · ${t.branch} · ${t.worktree}${t.prompt ? `\n--- prompt ---\n${t.prompt}` : ''}`).join('\n'));
      } else if (sub === 'status' || sub === 'list') show(teamStatus(root), formatTeams);
      else if (sub === 'report') {
        if (!flag.status) fail('uso: team report --status working|ready|blocked|idle [--task id] [--gate pass|fail] [--verdict V] [--note T] [--team T]');
        out(writeReport(root, { status: flag.status, task: flag.task || null, gate: flag.gate || null, verdict: flag.verdict || null, note: flag.note === true ? '' : flag.note || '', team: flag.team || null }));
      } else if (sub === 'watch') {
        // Supervisor: sale al primer evento que pide atención (despierta al orquestador); --follow no sale; --once es una sola vuelta.
        const events = await watchLoop(root, {
          agentList: herdr.inHerdr() ? herdr.agentList : () => null,
          readyNodes: () => analyze(root).ready,
          intervalMs: Number(flag.interval || 60) * 1000, stallPolls: flag.stall ? Number(flag.stall) : undefined,
          follow: !!flag.follow, once: !!flag.once,
          onEvent: (e) => { if (!flag.json || flag.follow) console.log(flag.json ? JSON.stringify(e) : formatEvent(e)); },
        });
        if (flag.json && !flag.follow) out(events);
        else if (!events.length && flag.once) console.log('sin novedades');
        if (events.some((e) => ATTENTION.includes(e.type))) process.exitCode = 3; // 3 = hay algo que atender
      } else fail('uso: team up|status|report|watch');
      break;
    }
    case 'deps': {
      // Grafo de dependencias entre tareas de distintos equipos (<equipo>/<tarea>). El estado sale del backlog de cada equipo.
      const profile = loadProfile(root);
      if (sub === 'add') {
        if (!rest[0] || !flag.after) fail('uso: deps add <equipo>/<tarea> --after <equipo>/<tarea>,… [--title T]');
        out(addDep(root, profile, rest[0], { after: list(flag.after), title: typeof flag.title === 'string' ? flag.title : null }));
      } else if (sub === 'rm') {
        if (!rest[0]) fail('uso: deps rm <equipo>/<tarea> [--after a/b,…]');
        out(removeDep(root, rest[0], { after: list(flag.after) }));
      } else if (sub === 'ready') {
        const a = analyze(root);
        show(a.ready, (r) => (r.length ? r.join('\n') : 'nada listo para arrancar'));
      } else if (sub === 'show' || !sub) show(analyze(root), formatGraph);
      else fail('uso: deps add|rm|show|ready');
      break;
    }
    case 'decision': {
      // Registro de decisiones: `add` (el orquestador, o un planner desde su worktree) y `list`. push/deploy/merge/gasto/borrar datos exigen --by user.
      const profile = loadProfile(root);
      if (sub === 'add') {
        const row = addDecision(root, profile, { decision: flag.decision, why: flag.why, alternative: flag.alt || null, kind: flag.kind || 'other', status: flag.status || 'approved', by: flag.by || null, team: flag.team || null, ref: flag.ref || null });
        show(row, (d) => `${d.id} registrada (${d.kind}, ${d.status}, ${d.by})${d.notify?.length ? `\navisa a: ${d.notify.join(', ')} antes de que sigan` : ''}`);
      } else if (sub === 'list' || !sub) show(listDecisions(root, { team: flag.team || null, kind: flag.kind || null, status: flag.status || null, limit: flag.limit ? Number(flag.limit) : null }), formatDecisions);
      else fail('uso: decision add --decision T --why T [--alt T] [--kind K] [--status approved|proposed|rejected] [--by user] [--team T] [--ref path] | list [--team T] [--kind K] [--status S] [--limit N]');
      break;
    }
    case 'merge-train': {
      // Integra los equipos listos, en orden de dependencias, con gate después de cada merge. Nunca empuja. Código 3 si se detiene.
      const r = mergeTrain(root, loadProfile(root), { teams: list(flag.teams), dryRun: !!flag['dry-run'] });
      show(r, formatTrain);
      if (r.stopped) process.exitCode = 3;
      break;
    }
    case 'next': {
      const profile = loadProfile(root);
      out(nextStep(profile, need(sub), { available: list(flag.available) }));
      break;
    }
    case 'route':
      out(route(loadProfile(root), sub, {
        tier: flag.tier || 'T1', attempt: Number(flag.attempt || 0), executorProvider: flag.executor || null, available: list(flag.available),
      }));
      break;
    case 'gate': {
      const profile = loadProfile(root);
      const t = need(sub);
      const r = runGate(root, profile, t);
      if (r.busy) { out({ pass: false, busy: true, reason: r.reason, tail: r.tail, status: t.status, attempts: t.attempts }); process.exitCode = 4; break; } // esperar no gasta un intento
      let task = t;
      if (t.status === 'gating') task = applyEvent(root, profile, sub, r.pass ? 'gate_pass' : 'gate_fail');
      writeGate(dirs(root).metrics, { task: t.id, ts: new Date().toISOString(), tier: t.tier, attempt: t.attempts, pass: r.pass ? 'pass' : 'fail', reason: r.reason, ms: r.ms, files: r.scope?.files?.length ?? '', ignored: r.scope?.ignored ?? '' });
      out({ pass: r.pass, reason: r.reason, ms: r.ms, tail: r.tail, status: task.status, attempts: task.attempts });
      process.exitCode = r.pass ? 0 : 1;
      break;
    }
    case 'explore': {
      // El sistema de búsqueda del harness: antes de escribir código, ¿ya existe algo que reutilizar? Sobre el grafo; con --deep, Haiku decide.
      // Cualquier agente (Codex o Claude) lo llama como comando local. `--reuse` se acepta como alias. `--for <rol>` se acepta e ignora.
      // El parser genérico haría que `--deep texto` se coma la primera palabra: aquí se reconstruye la intención desde argv.
      const BOOL = new Set(['deep', 'fresh', 'json', 'reindex']); const WITH_VALUE = new Set(['for', 'root']);
      const words = [];
      for (let i = argv.indexOf('explore') + 1; i < argv.length; i++) {
        const k = argv[i].startsWith('--') ? argv[i].slice(2) : '';
        if (!k) words.push(argv[i]);
        else if (k === 'reuse') { if (argv[i + 1] && !argv[i + 1].startsWith('--')) words.push(argv[++i]); }
        else if (WITH_VALUE.has(k)) i++;
        else if (BOOL.has(k)) flag[k] = true;
      }
      if (flag.reindex) { const r = reindex(root); if (!r) fail('no pude indexar: ¿está instalado codebase-memory-mcp?'); out(r); break; }
      const intent = words.filter(Boolean).join(' ').trim();
      if (!intent) fail('uso: explore "<qué vas a escribir>" [--deep] [--fresh] [--json] | explore --reindex');
      const res = exploreReuse(root, intent, { deep: !!flag.deep, fresh: !!flag.fresh });
      if (flag.json) out(res); else console.log(encode(res));
      break;
    }
    case 'reuse-check': {
      // ¿Lo que el diff escribió duplica algo que ya existía? Para el reviewer y para el executor antes de cerrar. Base: la de la tarea, --base o HEAD.
      const base = sub && loadBacklog(root).tasks[sub] ? loadBacklog(root).tasks[sub].base : typeof flag.base === 'string' ? flag.base : 'HEAD';
      const res = reuseCheck(root, { base });
      if (flag.json) out(res); else console.log(encode(res));
      // --strict: un `duplicate` (similitud ≥ 0.6) sale con código 1, para que el agente o el gate no puedan ignorarlo
      if (flag.strict && res.findings.some((f) => f.verdict === 'duplicate')) process.exitCode = 1;
      break;
    }
    case 'exec': {
      // Lanza en headless (JSONL) al executor o al reviewer cuando su runner es pi, codex u opencode. El designer es un subagente de Claude; la exploración es `harness explore`. El prompt lleva referencias, no contenido (7.13).
      const role = flag.role || 'executor';
      if (role === 'explore') fail('explore ya no se lanza por exec: cualquier agente lo llama como comando local, `harness explore "<pregunta>"`');
      if (!['executor', 'reviewer'].includes(role)) fail(`exec lanza al executor o al reviewer (recibí ${role}); el designer es un subagente de Claude`);
      const profile = loadProfile(root);
      const t = need(sub);
      const step = nextStep(profile, t, { available: list(flag.available) });
      if (step.action !== 'run' || step.role !== role) fail(`el siguiente paso no es ${role}: ${JSON.stringify(step)}`);
      const rt = step.route; const refs = step.refs;
      const launcher = LAUNCHERS[rt.provider];
      if (!launcher) fail(`\`exec\` lanza ${Object.keys(LAUNCHERS).join(', ')}; la ruta de ${role} eligió ${rt.provider}${rt.provider === 'claude' ? ' (corre como subagente de Claude: lo lanza el planner)' : ''}`);
      const bin = launcher.resolve(profile);
      if (!bin) fail(`no encuentro ${rt.provider}: ${launcher.install}; no gasté ningún intento.`);
      const notReady = launcher.ready(bin, rt);
      if (notReady) fail(`${notReady}; no gasté ningún intento.`);
      const au = checkAuth(rt.provider, { profile, model: rt.model, bin });
      if (au.state === 'missing') fail(`no has iniciado sesión en ${rt.provider}${au.detail ? ` (${au.detail})` : ''}: corre \`harness login ${rt.provider}\` (${au.login?.hint}); no gasté ningún intento.`);
      if (rt.provider === 'pi' && rt.model && !listPiModels(bin).some((m) => m.model === rt.model)) fail(`pi no conoce el modelo ${rt.model} (¿falta /login de ese proveedor?). Mira \`pi --list-models\` o cámbialo con \`harness config\`; no gasté ningún intento.`);
      // El plan es un archivo; una tarea anterior a esta convención no lo tiene y su plan sigue en Engram.
      const planRef = existsSync(join(root, refs.planFile)) ? `Plan (source of truth): read the file ${refs.planFile}` : `Plan: no file at ${refs.planFile} (task from before plan files); read the Engram key ${refs.plan} with the engram MCP`;
      const replyRel = `.harness/replies/${t.id}${role === 'executor' ? '' : `.${role}`}.txt`;
      mkdirSync(join(root, '.harness', 'replies'), { recursive: true });
      rmSync(join(root, replyRel), { force: true }); // una respuesta vieja no cuenta como evidencia de esta corrida
      const promptFile = writeRolePrompt(root, role, profile);
      const t2note = t.tier === 'T2' && role === 'executor' ? 'TIER T2: database commands only against the LOCAL test database, never against any other DATABASE_URL. Never run prisma migrate reset, db push, or anything with --force. Do not read or modify prisma/*.sql snapshot or backup files, or any .env file. Make migrations reversible or explain why not in your reply.' : '';
      const text = (role === 'reviewer' ? [
        `You are the reviewer for task ${t.id} (${t.category}, tier ${t.tier}): ${t.title}`,
        `Branch: ${t.branch}. Allowed paths: ${t.paths.join(', ') || '(any)'}. Review the diff of the branch against its base.`,
        `${planRef}. Design context: Engram key ${refs.design} (read it with the engram MCP; skip if missing).`,
        flag.instruction ? `Instruction: ${flag.instruction}` : '',
        'Read-only: do not edit files, do not commit, push or merge.', 'Reply with ONE line: VERDICT approved  or  VERDICT rejected: <up to 3 concrete reasons>.',
      ] : [
        `You are the ${role} for task ${t.id} (${t.category}, tier ${t.tier}): ${t.title}`,
        `Branch: ${t.branch}. Allowed paths: ${t.paths.join(', ') || '(any)'}. Do not touch anything else.`,
        `${planRef}. Design context: Engram key ${refs.design} (read it with the engram MCP; skip if missing).`,
        flag.instruction ? `Instruction: ${flag.instruction}` : '', t2note,
        'Do not push, merge or mark the task done.', 'Reply with ONE line: DONE <summary> or FAILED <reason>.',
      ]).filter(Boolean).join('\n');
      const t0 = Date.now();
      const headBefore = headSha(root);
      if (role === 'executor') applyEvent(root, profile, t.id, 'exec_started', { provider: rt.provider, model: rt.model });
      else if (t.status === 'gated') applyEvent(root, profile, t.id, 'review_started');
      // Log en vivo: `tail -f` o `harness watch <id>` desde otra terminal; `--live` lo imprime aquí mismo (stderr, el stdout sigue siendo el JSON final).
      const logFile = join(root, '.harness', 'logs', `${t.id}.jsonl`);
      mkdirSync(dirname(logFile), { recursive: true });
      writeFileSync(logFile, '');
      // Verlo trabajar es lo normal: dentro de Herdr se abre un pane que lo sigue; fuera, se imprime por stderr. `--quiet` lo apaga.
      const paneFile = join(dirname(logFile), `${t.id}.pane`);
      let watchPane = null;
      if (!flag.quiet && herdr.inHerdr()) {
        try {
          if (existsSync(paneFile)) { try { herdr.closePane(readFileSync(paneFile, 'utf8').trim()); } catch { /* ya no existe */ } }
          watchPane = herdr.openWatchPane(root, t.id, fileURLToPath(import.meta.url));
          writeFileSync(paneFile, watchPane);
        } catch (e) { console.error(`[exec] no pude abrir el pane de seguimiento (${String(e.message).split('\n')[0]}): sigo sin él`); }
      }
      const live = !flag.quiet && !watchPane;
      const onLine = (l) => {
        appendFileSync(logFile, `${l}\n`);
        if (live) { try { const f = formatRunEvent(JSON.parse(l)); if (f) console.error(f); } catch { /* línea cortada */ } }
      };
      const promptRel = relative(root, promptFile);
      const run = await runPi({ bin, cwd: root, onLine, args: launcher.args(rt, { promptFile, prompt: withRoleFile(rt.provider, text, promptRel), profile, tier: t.tier, role }), timeoutMs: Number(flag.timeout || profile[rt.provider]?.timeoutMs?.[role] || profile.pi?.timeoutMs?.[role] || 600000) });
      if (watchPane) { // el pane de seguimiento no sobrevive a la corrida; una pausa deja que `watch` imprima el cierre
        await new Promise((r) => setTimeout(r, 1000));
        try { herdr.closePane(watchPane); } catch { /* ya lo cerraron */ }
        rmSync(paneFile, { force: true });
      }
      const res = launcher.parse(run.stdout, rt);
      const failure = run.timedOut ? `${rt.provider} superó el tiempo máximo (${Math.round((Date.now() - t0) / 1000)} s)` : res.error || (!res.text && run.code !== 0 ? `${rt.provider} terminó con código ${run.code}: ${run.stderr.trim().slice(-300)}` : '');
      const answer = failure ? '' : res.text;
      const commits = newCommits(root, headBefore);
      let verdict = failure ? { ok: false, reason: failure } : judgeRun({ role, reply: answer, commits, screen: run.stderr });
      // El reviewer no escribe código: sin una línea VERDICT no hay veredicto y la tarea sigue en `reviewing` (se puede volver a lanzar).
      let review = null;
      if (role === 'reviewer' && verdict.ok) {
        review = parseVerdict(answer);
        if (!review) verdict = { ok: false, reason: 'el reviewer no devolvió una línea VERDICT approved|rejected' };
        else if (commits > 0) verdict = { ok: false, reason: `el reviewer dejó ${commits} commit(s): es de solo lectura; revisa la rama antes de aceptar su veredicto` };
      }
      writeFileSync(join(root, replyRel), `${answer || (failure ? `FAILED ${failure}` : '')}\n`);
      if (role === 'executor') applyEvent(root, profile, t.id, verdict.ok ? 'exec_done' : 'exec_failed');
      else if (verdict.ok && review) applyEvent(root, profile, t.id, review.approved ? 'verdict_approved' : 'verdict_rejected');
      if (!verdict.ok) process.exitCode = 2;
      writeRun(dirs(root).metrics, { task: t.id, role, provider: rt.provider, model: res.model || rt.model || '', effort: rt.effort || '', ts: new Date(t0).toISOString(), ms: Date.now() - t0, state: verdict.ok ? 'done' : 'failed', attempt: t.attempts, session: res.session, turns: res.turns, in: res.in, cached: res.cached, out: res.out, cost: res.cost, evidence: verdict.ok ? 'yes' : 'no' });
      out({ ok: verdict.ok, role, ...(review ? { verdict: review.approved ? 'approved' : 'rejected', reason: review.reason } : {}), ...(watchPane ? { watchPane } : {}), ...(!verdict.ok ? { error: `${rt.provider} (${role}): ${verdict.reason}. Intento fallido (harness next dice cómo seguir)`, ...(launcher.hint && role === 'executor' ? { hint: launcher.hint } : {}) } : {}), route: rt, model: res.model, tokens: { in: res.in, cached: res.cached, out: res.out }, cost: res.cost, reply: (answer || verdict.reason || '(sin respuesta)').slice(0, 600) });
      break;
    }
    case 'tui': {
      // Panel de todos los proyectos con harness. `--once [--view proyectos|vivo|tareas|consumo]` imprime un cuadro y sale (útil para scripts).
      if (!flag.once) { if (!process.stdout.isTTY) fail('la TUI necesita una terminal; usa --once para imprimir un cuadro'); runTui(); break; }
      const tab = { proyectos: 0, vivo: 1, tareas: 2, consumo: 3, metricas: 3 }[flag.view || 'proyectos'] ?? 0;
      console.log(renderFrame(fleetSnapshot(), { tab, sel: Number(flag.sel || 0), detail: !!flag.detail, scope: flag.scope || 'general' }, { width: Number(flag.width || 110), height: 40, color: !!process.stdout.isTTY }));
      break;
    }
    case 'watch': {
      // Sigue el log de la última corrida de una tarea y lo muestra legible. Ctrl+C para salir; termina solo cuando pi acaba.
      need(sub); // valida que la tarea exista
      const file = join(root, '.harness', 'logs', `${sub}.jsonl`);
      if (!existsSync(file)) fail(`no hay log de ${sub} todavía (${file}): lanza antes \`harness exec ${sub}\``);
      let pos = 0; let buf = ''; let done = false;
      const pump = () => {
        const data = readFileSync(file); if (data.length < pos) pos = 0; // el log se reinició: otra corrida
        buf += data.subarray(pos).toString('utf8'); pos = data.length;
        const lines = buf.split('\n'); buf = lines.pop();
        for (const l of lines) { try { const ev = JSON.parse(l); const f = formatRunEvent(ev); if (f) console.log(f); if (isSettled(ev)) done = true; } catch { /* cortada */ } }
      };
      while (!done) { pump(); if (!done) await new Promise((r) => setTimeout(r, 400)); }
      break;
    }
    case 'config': {
      // config                      asistente interactivo (runner principal, runner y modelo por rol)
      // config show                 la configuración efectiva y de qué capa sale cada valor
      // config get <clave> | set <clave> <valor> [--global] | role <rol> <runner> [modelo] [--global]
      const asGlobal = !!flag.global;
      const profile = loadProfile(root);
      const env = detectEnvironment(profile);
      const applyPatches = (patches) => {
        for (const [k, v] of Object.entries(patches)) setProfileValue(root, k, v, { global: asGlobal });
        return Object.keys(patches);
      };
      const summary = (p) => ({
        main: p.main ?? null,
        roles: Object.fromEntries(Object.keys(p.models).map((r) => [r, { runner: p.models[r].provider, model: p.models[r].model, effort: p.models[r].effort, from: layersOf(root, `models.${r}.provider`) === 'defecto' && p.main && MAIN_ROLES.includes(r) ? 'main' : layersOf(root, `models.${r}.provider`) }])),
        warnings: checkProfile(p, env),
        files: { global: globalConfigFile(), project: dirs(root).profile },
      });
      if (sub === 'show') { show(summary(profile), (x) => formatSummary(x, 'Configuración efectiva (capas: defecto < global < proyecto)')); break; }
      if (sub === 'get') { out(getProfileValue(profile, rest[0] || '') ?? null); break; }
      if (sub === 'role') {
        const [role, runner, model] = rest;
        if (!role || !runner) fail('uso: config role <rol> <runner> [proveedor/id] [--global]');
        if (!ROLES.includes(role)) fail(`rol desconocido: ${role} (válidos: ${ROLES.join(', ')})`);
        if (!RUNNERS[runner]) fail(`runner desconocido: ${runner} (válidos: ${Object.keys(RUNNERS).join(', ')})`);
        const keys = applyPatches(rolePatch(role, { runner, model: model ?? null }));
        show({ set: keys, scope: asGlobal ? 'global' : 'proyecto', ...summary(loadProfile(root)) }, (x) => formatSummary(x, `✓ ${role} → ${runner} · ${model ?? '(default del runner)'}   guardado en ${x.scope}`));
        break;
      }
      if (sub === 'set') {
        if (!rest[0] || rest[1] === undefined) fail('uso: config set <clave> <valor> [--global]');
        let value = rest[1];
        try { value = JSON.parse(rest[1]); } catch { /* texto plano */ }
        setProfileValue(root, rest[0], value, { global: asGlobal });
        show({ set: rest[0], value, scope: asGlobal ? 'global' : 'proyecto', ...summary(loadProfile(root)) }, (x) => formatSummary(x, `✓ ${rest[0]} = ${JSON.stringify(value)}   guardado en ${x.scope}`));
        break;
      }
      if (sub) fail('uso: config [show | get <clave> | set <clave> <valor> | role <rol> <runner> [modelo]] [--global]');
      if (!process.stdin.isTTY && !flag.yes) fail('el asistente necesita una terminal; usa `config role`, `config set` o `--yes`');
      const done = await configure({ offerInstall: true });
      show({ ...done, ...summary(loadProfile(root)) }, (x) => formatSummary(x, x.cancelled ? '✗ Cancelado: no se guardó nada' : x.saved.length ? `✓ ${x.saved.length} cambio(s) guardado(s) en ${x.scope}` : 'Sin cambios'));
      break;
    }
    case 'metrics': {
      const md = dirs(root).metrics;
      if (sub === 'collect') {
        // Todo por código, cero tokens: Claude (roles y tarea), Codex (tokens, cuota, subagentes), git y el resumen por tarea.
        const reset = ensureSchema(md);
        const windows = taskWindows(loadBacklog(root));
        const claude = collect(root, md, { ...(flag.transcripts ? { tdir: flag.transcripts } : {}), windows });
        const codex = collectCodex(root, md, { dir: flag['codex-dir'], windows });
        const rollup = collectRollup(root, md);
        const n = (x) => (x?.total ?? x?.files ?? x);
        out({ schemaReset: reset, claude: claude.error ? claude : { transcripts: claude.files, turns: n(claude.turns), sessions: n(claude.sessions) }, codex: { rollouts: codex.files, sessions: n(codex.sessions), quota: n(codex.quota) }, tasks: rollup.tasks.total, tables: Object.keys(rollup).concat(['turns', 'sessions', 'tools', 'codex_sessions', 'codex_tools', 'quota']) });
      } else if (sub === 'report') {
        const tables = Object.fromEntries(['tasks', 'task_roles', 'turns', 'codex_sessions', 'quota'].map((n) => [n === 'codex_sessions' ? 'codex' : n, n === 'codex_sessions' ? [...readRows(md, n), ...piRunsAsSessions(readRows(md, 'runs'))] : readRows(md, n)]));
        process.stdout.write(report(tables, { only: rest[0] || null }));
      } else if (sub === 'compare') {
        process.stdout.write(compareMd(compareExecutors(readRows(md, 'tasks'))));
      } else if (sub === 'quality') {
        // Calidad por tier: gate a la primera, tareas limpias, retrabajo, bloqueadas y las veces que el gate frenó tests debilitados.
        const rows = qualityStats(readRows(md, 'tasks'), readRows(md, 'gates'));
        if (flag.json) out(rows); else process.stdout.write(qualityMd(rows));
      } else if (sub === 'show') {
        out(readRows(md, rest[0] || 'sessions').slice(-Number(flag.n || 10)));
      } else fail('uso: metrics collect | report [tarea] | compare | quality [--json] | show [tabla] [--n N]');
      break;
    }
    case 'plan': {
      // plan check|path|show <id>: el plan vive en .harness/plans/<id>.md y es la fuente de verdad de la tarea.
      const t = need(rest[0]);
      if (sub === 'path') console.log(planRel(t.id));
      else if (sub === 'show') { const c = checkPlan(root, t); if (!c.exists) fail(`no hay plan en ${c.path}: \`harness task add\` crea el esqueleto`); process.stdout.write(readFileSync(join(root, c.path), 'utf8')); }
      else if (sub === 'check') { const c = checkPlan(root, t); out(c); if (!c.ready) process.exitCode = 1; }
      else fail('uso: plan check|path|show <id>');
      break;
    }
    case 'eval': {
      // Evals de configuración: ¿los prompts y el enrutamiento siguen haciendo el trabajo? Cada corrida del agente gasta tokens, por eso `run` pide --yes.
      const suite = typeof flag.suite === 'string' ? flag.suite : 'core';
      let evals = loadEvals(suite);
      if (typeof flag.only === 'string') evals = evals.filter((e) => list(flag.only).includes(e.id));
      if (typeof flag.role === 'string') evals = evals.filter((e) => e.role === flag.role);
      const baseFile = typeof flag.baseline === 'string' ? resolve(root, flag.baseline) : join(EVALS_DIR, `baseline.${suite}.json`);
      const lastFile = typeof flag.output === 'string' ? resolve(root, flag.output) : join(EVALS_DIR, 'results', `last.${suite}.json`);
      if (!sub || sub === 'list') {
        out(evals.map((e) => ({ id: e.id, role: e.role, description: e.description })));
      } else if (sub === 'validate') {
        // Sin tokens: cada eval debe fallar sin hacer nada y pasar con la solución escrita. Un eval que no discrimina no sirve.
        const rows = []; for (const e of evals) rows.push(await validateEval(e));
        out(rows);
        if (rows.some((r) => !r.noopFails || !r.solutionPasses)) process.exitCode = 1;
      } else if (sub === 'run') {
        const runs = Number(flag.runs || 3);
        const timeoutMs = Number(flag.timeout || 600000);
        if (!Number.isInteger(runs) || runs < 1) fail('runs must be a positive integer');
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) fail('timeout must be a positive number');
        if (lastFile === baseFile) fail('output and baseline must be different files');
        if (!evals.length) fail(`sin evals en la suite ${suite}`);
        if (!flag.yes) fail(`${evals.length} eval(s) × ${runs} corrida(s) = ${evals.length * runs} ejecuciones de agente con tus modelos reales (gastan tokens). Añade --yes para lanzarlas (--only id,id o --role executor|reviewer para acotar).`);
        const results = await runSuite(evals, { runs, timeoutMs, profile: loadProfile(root), models: { ...(typeof flag['executor-model'] === 'string' ? { executor: flag['executor-model'] } : {}), ...(typeof flag['reviewer-model'] === 'string' ? { reviewer: flag['reviewer-model'] } : {}) }, onRun: (e, i, r) => console.error(`${r.status} ${e.id} #${i + 1} (${Math.round(r.ms / 1000)} s, $${r.cost.toFixed(3)})`) });
        const baseline = existsSync(baseFile) ? JSON.parse(readFileSync(baseFile, 'utf8')) : {};
        const rows = summarize(results, baseline);
        mkdirSync(dirname(lastFile), { recursive: true });
        writeFileSync(lastFile, `${JSON.stringify({ schemaVersion: 2, suite, ts: new Date().toISOString(), runs, rows, results }, null, 1)}\n`);
        if (flag['save-baseline'] && !rows.some((r) => r.errors)) {
          mkdirSync(dirname(baseFile), { recursive: true });
          writeFileSync(baseFile, `${JSON.stringify({ ...baseline, ...baselineOf(rows) }, null, 1)}\n`);
        }
        if (flag.json) out(rows); else process.stdout.write(evalsMd(rows, results));
        process.exitCode = evalExitCode(rows);
      } else fail('uso: eval list | validate | run --yes [--runs N] [--only id,id] [--role executor|reviewer] [--executor-model provider/id] [--reviewer-model m] [--output file] [--baseline file] [--save-baseline] [--json]');
      break;
    }
    case 'version': {
      show(versionInfo(CORE), formatVersion);
      break;
    }
    case 'upgrade': {
      // upgrade [--check] [--sync]: trae los cambios del repo desde el que instalaste, reinstala y revisa los proyectos.
      const r = upgrade(CORE, { check: !!flag.check });
      if (r.updated) {
        // Los proyectos se revisan con el código nuevo: otro proceso, no este.
        const f = spawnSync(process.execPath, [join(CORE, 'bin', 'harness.mjs'), 'fleet', ...(flag.sync ? ['--sync'] : [])], { encoding: 'utf8' });
        try { r.projects = JSON.parse(f.stdout); } catch { r.projects = { error: (f.stderr || f.stdout).trim().slice(0, 300) }; }
        r.next = r.projects.outdated && !flag.sync ? 'harness upgrade --sync (o `harness agents sync` en cada proyecto)' : undefined;
      }
      show(r, formatUpgrade);
      if (r.error) process.exitCode = 1;
      break;
    }
    case 'fleet': {
      // Proyectos con harness y qué tienen desactualizado; --sync refresca sus agentes con el código actual.
      const sync = flag.sync ? (p) => {
        const x = spawnSync(process.execPath, [join(CORE, 'bin', 'harness.mjs'), 'agents', 'sync', '--root', p], { encoding: 'utf8' });
        return x.status === 0 ? 'ok' : `error: ${(x.stderr || x.stdout).trim().split('\n')[0]}`;
      } : null;
      show(fleetStale({ sync }), formatFleet);
      break;
    }
    case 'login': {
      // login [runner]: sin argumentos, revisa los runners que usa tu config y ofrece iniciar sesión donde falte.
      const profile = loadProfile(root);
      const used = [...new Set(Object.values(profile.models).map((m) => m.provider))];
      const target = sub || null;
      if (target && !RUNNERS[target]) fail(`runner desconocido: ${target} (válidos: ${Object.keys(RUNNERS).join(', ')})`);
      if (target) {
        const model = Object.values(profile.models).find((m) => m.provider === target)?.model ?? null;
        const r = runLogin(target, { profile, model });
        console.log(r.ok ? `✓ sesión iniciada en ${target}${r.detail ? ` (${r.detail})` : ''}` : `✗ sigues sin sesión en ${target}${r.state === 'unknown' ? ' (no pude comprobarlo)' : ''}`);
        if (!r.ok) process.exitCode = 1;
        break;
      }
      const rows = used.map((runner) => checkAuth(runner, { profile, model: Object.values(profile.models).find((m) => m.provider === runner)?.model ?? null }));
      show(rows, formatAuth);
      const missing = rows.filter((r) => r.state === 'missing');
      if (missing.length && process.stdin.isTTY && !flag.json) console.log(`\nIniciar sesión: ${missing.map((r) => `harness login ${r.runner}`).join('  ·  ')}`);
      break;
    }
    case 'doctor': {
      const profile = loadProfile(root);
      const env = detectEnvironment(profile);
      out({
        herdr: { bin: env.herdr, inside: herdr.inHerdr() },
        runners: { ...env.runners, pi: resolvePi(profile) || false },
        profile: existsSync(dirs(root).profile),
        gate: profile.gate.cmd || null,
        config: { main: profile.main ?? null, global: globalConfigFile(), warnings: checkProfile(profile, env) },
        auth: Object.fromEntries([...new Set(Object.values(profile.models).map((m) => m.provider))].map((r) => { const a = checkAuth(r, { profile, model: Object.values(profile.models).find((m) => m.provider === r)?.model ?? null }); return [r, a.state + (a.detail ? ` (${a.detail})` : '')]; })),
        install: env.install,
        note: 'pi: la suscripción se conecta con /login dentro de pi; `pi mcp list` muestra los MCP (engram, codebase-memory). Cambiar runners y modelos: `harness config`',
      });
      break;
    }
    default:
      console.log(`harness <comando>
  pixel bridge [--once] [--all]              (legado) muestra en Pixel Agents a los agentes de Codex
  agents sync [--reassign] [--force] regenera el bloque de proyecto de cada agente y las recomendaciones
  init [--apply] [--force] [--yes]    detecta el proyecto y propone .harness/profile.json; con --apply abre el asistente de runners/modelos
  categories | classify <cat> --paths a,b
  task add <id> --title T --category C [--paths a,b] | approve <id> | paths <id> --add a,b --remove c | redesign <id> | event <id> <evento> | list
  team up <equipo…> [--no-herdr] [--base ref] | status | report --status S [--task id] [--gate pass|fail] [--note T] | watch [--once] [--follow] [--interval s] [--stall n] [--json]   equipos de planners en worktrees (los lanza el orquestador)
  deps add <equipo>/<tarea> --after <equipo>/<tarea>,… [--title T] | rm <nodo> [--after …] | show | ready   grafo de dependencias entre tareas de distintos equipos (olas, ruta crítica, qué puede arrancar)
  decision add --decision T --why T [--alt T] [--kind K] [--by user] [--team T] | list [--team T] [--kind K]   registro de decisiones del orquestador (push/deploy/merge/gasto/borrar datos exigen --by user)
  merge-train [--teams a,b] [--dry-run]       el orquestador integra los equipos listos en orden de dependencias (merge --no-ff, gate tras cada uno, sin push)
  next <id> [--available claude,pi]   siguiente paso (lo consulta el planner)
  route <rol> --tier T1 --attempt 0 --executor pi|claude
  gate <id>                           corre el gate y mueve el estado
  explore "<qué vas a escribir>" [--deep] [--fresh] [--json]   ¿ya existe algo reutilizable? (grafo; --deep: Haiku decide)
  explore --reindex                           indexa el grafo en modo full (hace falta una vez por repo)
  reuse-check [id] [--base ref] [--strict]    ¿lo escrito en el diff duplica código existente? (--strict: código 1 si hay duplicado)
  exec <id> [--role executor|reviewer] [--instruction T] [--timeout ms] [--quiet]   lanza ese rol en su runner (pi, codex u opencode; headless); lo muestra en vivo (pane de Herdr o stderr)
  tui [--once]                               panel de todos los proyectos: configuración, desactualizados, agentes en vivo y métricas
  watch <id>                                 sigue en vivo la última corrida de esa tarea (desde otra terminal)
  config                                     asistente: runner principal, runner y modelo por rol (global o proyecto)
  config show | get <clave> | set <clave> <valor> [--global] | role <rol> <runner> [modelo] [--global]
  metrics collect | report [tarea] | compare | show [tabla] métricas completas en TOON y un informe legible, sin gastar tokens
  version [--json]                           versión, commit y carpeta desde la que está instalado
  upgrade [--check] [--sync] [--json]        trae los cambios del repo (git pull --ff-only), reinstala y lista los proyectos desactualizados; --sync los refresca
  fleet [--sync] [--json]                    proyectos con harness y sus agentes desactualizados
  login [runner]                             ¿hay sesión en cada runner que usa tu config? con un runner, inicia sesión (claude, pi, codex, opencode, antigravity)
  doctor
  --root DIR (por defecto: directorio actual)`);
  }
} catch (e) {
  fail(e.message);
}
