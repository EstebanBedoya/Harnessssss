// Resumen por tarea a partir de las tablas ya recogidas: eventos, fases, gasto por rol y totales. Solo lee y calcula: cero tokens.
const sec = (a, b) => Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000));

export function buildEvents(backlog) {
  const rows = [];
  for (const t of Object.values(backlog.tasks || {})) {
    let prev = null;
    for (const h of t.history) {
      rows.push({ task: t.id, ts: h.ts, event: h.event, provider: h.provider || '', gap_s: prev ? sec(prev, h.ts) : 0 });
      prev = h.ts;
    }
  }
  return rows;
}

// Fase = tiempo entre un evento de inicio y el siguiente evento que la cierra. "review" y "plan" incluyen las esperas por el humano.
const PHASES = [
  ['plan', 'added', ['approve']],
  ['design', 'approve', ['design_done']],
  ['exec', 'exec_started', ['exec_done', 'exec_failed']],
  ['gate', 'exec_done', ['gate_pass', 'gate_fail']],
  ['visual', 'gate_pass', ['visual_done']],
  ['review', 'review_started', ['verdict_approved', 'verdict_rejected']],
  ['rework', 'human_retry', ['exec_started']],
];

export function buildPhases(backlog) {
  const rows = [];
  for (const t of Object.values(backlog.tasks || {})) {
    const acc = new Map();
    for (const [phase, start, ends] of PHASES) {
      t.history.forEach((h, i) => {
        if (h.event !== start) return;
        const end = t.history.slice(i + 1).find((x) => ends.includes(x.event));
        if (!end) return;
        const a = acc.get(phase) || { n: 0, seconds: 0 };
        a.n += 1; a.seconds += sec(h.ts, end.ts); acc.set(phase, a);
      });
    }
    for (const [phase, a] of acc) rows.push({ task: t.id, phase, n: a.n, seconds: a.seconds });
  }
  return rows;
}

const sum = (rows, k) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
const r4 = (n) => Number(n.toFixed(4));

// Gasto por tarea y rol (Claude por transcripts, Codex por sus sesiones).
export function buildTaskRoles({ turns, codex }) {
  const groups = new Map();
  for (const t of turns) {
    if (!t.task) continue;
    const key = `${t.task}|${t.role}|claude|${t.model}`;
    const g = groups.get(key) || { task: t.task, role: t.role, provider: 'claude', model: t.model, turns: 0, in: 0, out: 0, cache_read: 0, cache_write: 0, cost_est: 0 };
    g.turns += 1; g.in += t.in; g.out += t.out; g.cache_read += t.cache_read; g.cache_write += t.cache_write; g.cost_est += t.cost_est;
    groups.set(key, g);
  }
  for (const c of codex) {
    if (!c.task) continue;
    const base = c.role || 'executor';
    const role = Number(c.depth) === 0 ? base : `${base}/sub`;
    const prov = c.provider || 'codex';
    const key = `${c.task}|${role}|${prov}|${c.model}`;
    const g = groups.get(key) || { task: c.task, role, provider: prov, model: c.model, turns: 0, in: 0, out: 0, cache_read: 0, cache_write: 0, cost_est: 0 };
    g.turns += c.turns; g.in += c.in - c.cached; g.out += c.out; g.cache_read += c.cached; g.cost_est += c.cost_est;
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({ ...g, cost_est: r4(g.cost_est) })).sort((a, b) => a.task.localeCompare(b.task) || b.cost_est - a.cost_est);
}

export function buildTasks({ backlog, taskRoles, phases, events, git, codex, gates = [] }) {
  return Object.values(backlog.tasks || {}).map((t) => {
    const roles = taskRoles.filter((r) => r.task === t.id);
    const claude = roles.filter((r) => r.provider === 'claude');
    const cx = codex.filter((c) => c.task === t.id);
    const ph = (name) => phases.find((p) => p.task === t.id && p.phase === name)?.seconds ?? 0;
    const ev = (name) => events.filter((e) => e.task === t.id && e.event === name).length;
    const g = git.find((x) => x.task === t.id);
    const first = t.history[0].ts; const last = t.history.at(-1).ts;
    const quota = cx.filter((c) => c.depth === 0).reduce((a, c) => a + Math.max(0, (Number(c.q5h_end) || 0) - (Number(c.q5h_start) || 0)), 0);
    const quotaWeek = cx.filter((c) => c.depth === 0).reduce((a, c) => a + Math.max(0, (Number(c.qweek_end) || 0) - (Number(c.qweek_start) || 0)), 0);
    const claudeCost = sum(claude, 'cost_est'); const codexCost = sum(cx, 'cost_est');
    return {
      task: t.id, category: t.category, tier: t.tier, status: t.status, executor: t.executor || '', started: first, ended: last,
      wall_s: sec(first, last), exec_s: ph('exec'), gate_s: ph('gate'), review_s: ph('review'), rework_s: ph('rework'),
      exec_runs: ev('exec_started'), exec_failed: ev('exec_failed'), gate_fail: ev('gate_fail'), rejections: ev('verdict_rejected'), human_retries: ev('human_retry'),
      gate_runs: gates.filter((x) => x.task === t.id).length,
      claude_turns: sum(claude, 'turns'), claude_out: sum(claude, 'out'), claude_cost: r4(claudeCost),
      codex_sessions: cx.length, codex_in: sum(cx, 'in'), codex_cached: sum(cx, 'cached'), codex_out: sum(cx, 'out'), codex_wall_s: sum(cx.filter((c) => c.depth === 0), 'wall_s'), codex_cost: r4(codexCost),
      total_cost: r4(claudeCost + codexCost),
      commits: g?.commits ?? '', files: g?.files ?? '', additions: g?.additions ?? '', deletions: g?.deletions ?? '',
      quota_5h_pts: Number(quota.toFixed(1)), quota_week_pts: Number(quotaWeek.toFixed(1)),
    };
  });
}

// Compara ejecutores (codex vs pi vs …) sobre las tareas ya cerradas, por tier: con tiers distintos la comparación engaña.
// first_try: tareas cuyo executor no falló ni una vez; los tiempos y tokens son promedios por tarea.
export function compareExecutors(tasks) {
  const groups = new Map();
  for (const t of tasks) {
    if (!t.executor || t.status !== 'done') continue;
    const key = `${t.executor}|${t.tier}`;
    groups.set(key, [...(groups.get(key) || []), t]);
  }
  const avg = (a, k) => sum(a, k) / a.length;
  return [...groups].map(([key, a]) => {
    const [executor, tier] = key.split('|');
    return {
      executor, tier, tasks: a.length,
      first_try_pct: Math.round((100 * a.filter((t) => !Number(t.exec_failed)).length) / a.length),
      exec_runs: Number(avg(a, 'exec_runs').toFixed(2)), gate_fail: Number(avg(a, 'gate_fail').toFixed(2)),
      rejections: Number(avg(a, 'rejections').toFixed(2)), human_retries: Number(avg(a, 'human_retries').toFixed(2)),
      exec_min: Number((avg(a, 'exec_s') / 60).toFixed(1)), wall_min: Number((avg(a, 'wall_s') / 60).toFixed(1)),
      tokens_in_k: Math.round(avg(a, 'codex_in') / 1000), tokens_out_k: Number((avg(a, 'codex_out') / 1000).toFixed(1)),
      cost_usd: Number(avg(a, 'codex_cost').toFixed(3)), total_cost_usd: Number(avg(a, 'total_cost').toFixed(3)),
    };
  }).sort((x, y) => x.tier.localeCompare(y.tier) || x.executor.localeCompare(y.executor));
}

export function compareMd(rows) {
  if (!rows.length) return 'Sin tareas cerradas con executor registrado.\n';
  const H = ['tier', 'executor', 'tareas', '1er intento %', 'exec/tarea', 'gate rojo', 'rechazos QA', 'reintentos humano', 'exec min', 'total min', 'tokens in k', 'tokens out k', 'costo ejecutor $', 'costo total $'];
  const L = [`| ${H.join(' | ')} |`, `|${H.map(() => '---').join('|')}|`];
  for (const r of rows) L.push(`| ${[r.tier, r.executor, r.tasks, r.first_try_pct, r.exec_runs, r.gate_fail, r.rejections, r.human_retries, r.exec_min, r.wall_min, r.tokens_in_k, r.tokens_out_k, r.cost_usd, r.total_cost_usd].join(' | ')} |`);
  const small = rows.filter((r) => r.tasks < 5).length;
  L.push('', `Promedios por tarea cerrada. Costos estimados: pi usa el costo que reporta el proveedor; Codex, la tabla de precios de defaults.mjs. ${small ? `Ojo: ${small} grupo(s) con menos de 5 tareas, aún no concluyente.` : ''}`);
  return L.join('\n') + '\n';
}

// Calidad por tier a partir de lo que el harness ya registra (tasks.toon y gates.toon): cero tokens, sin cambiar el esquema.
// Tareas que ya salieron de "propuesta": las que nunca se aprobaron no dicen nada de calidad.
// gate_first_pct: el primer gate de la tarea pasó. clean_pct: cerradas sin fallo del executor, gate rojo, rechazo de QA ni reintento humano.
// rework: gate rojo + rechazos por tarea. guard/scope: veces que el gate frenó tests debilitados o archivos fuera de scope.
export function qualityStats(tasks, gates = []) {
  const started = tasks.filter((t) => !['proposed', 'cancelled'].includes(t.status));
  const byTier = new Map();
  for (const t of started) byTier.set(t.tier, [...(byTier.get(t.tier) || []), t]);
  const num = (t, k) => Number(t[k]) || 0;
  const pct = (n, d) => (d ? Math.round((100 * n) / d) : null);
  const gatesOf = (id) => gates.filter((g) => g.task === id).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  return [...byTier].map(([tier, a]) => {
    const done = a.filter((t) => t.status === 'done');
    const gated = a.filter((t) => gatesOf(t.task)[0]);
    const mine = new Set(a.map((t) => t.task));
    const hit = (reason) => gates.filter((g) => mine.has(g.task) && g.reason === reason).length;
    return {
      tier, tasks: a.length, done: done.length,
      blocked_pct: pct(a.filter((t) => t.status === 'blocked').length, a.length),
      gate_first_pct: pct(gated.filter((t) => gatesOf(t.task)[0].pass === 'pass').length, gated.length),
      clean_pct: pct(done.filter((t) => !num(t, 'exec_failed') && !num(t, 'gate_fail') && !num(t, 'rejections') && !num(t, 'human_retries')).length, done.length),
      rework: a.length ? Number((a.reduce((s, t) => s + num(t, 'gate_fail') + num(t, 'rejections'), 0) / a.length).toFixed(2)) : 0,
      test_guard: hit('tests debilitados'), scope: hit('scope'),
    };
  }).sort((x, y) => x.tier.localeCompare(y.tier));
}

export function qualityMd(rows) {
  if (!rows.length) return 'Sin tareas aprobadas todavía.\n';
  const H = ['tier', 'tareas', 'cerradas', 'bloqueadas %', 'gate a la 1ª %', 'limpias %', 'retrabajo/tarea', 'tests debilitados', 'fuera de scope'];
  const v = (x) => (x === null ? '—' : x);
  const L = [`| ${H.join(' | ')} |`, `|${H.map(() => '---').join('|')}|`];
  for (const r of rows) L.push(`| ${[r.tier, r.tasks, r.done, v(r.blocked_pct), v(r.gate_first_pct), v(r.clean_pct), r.rework, r.test_guard, r.scope].join(' | ')} |`);
  const small = rows.filter((r) => r.tasks < 5).length;
  L.push('', 'Gate a la 1ª: el primer gate de la tarea pasó. Limpias: cerradas sin fallo del executor, gate rojo, rechazo de QA ni reintento humano. Retrabajo: gate rojo + rechazos por tarea. Lo ideal: gate a la 1ª y limpias suben, retrabajo y bloqueadas bajan.', `${small ? `Ojo: ${small} tier(s) con menos de 5 tareas, aún no concluyente.` : ''}`);
  return L.join('\n').trimEnd() + '\n';
}
