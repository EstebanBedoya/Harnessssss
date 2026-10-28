import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// El plan de una tarea es un archivo Markdown: la fuente de verdad que leen el executor y el reviewer (una sola lectura, sin Engram).
// Engram guarda solo un puntero y el resumen para recordarlo entre sesiones. `.harness/` queda fuera del scope, así que editar el plan no cuenta como cambio de código.

export const planRel = (id) => `.harness/plans/${id}.md`;
export const planPath = (root, id) => join(root, planRel(id));

export const planTemplate = (t) => `# Plan: ${t.title || t.id} (${t.id})
Category: ${t.category} · Tier: ${t.tier} · Status: draft

## Intent
<!-- Problem, proposed outcome, affected users and systems, constraints, open questions. In the user's own terms. T0 tasks: one line of "why". -->

## Requirements
- R1.

## Scope
Allowed paths: ${(t.paths || []).join(', ') || '(set with harness task paths)'}

## Slices
<!-- Each slice names the Rs it satisfies. -->
1. (R1)

## Reuse
<!-- From \`harness explore --reuse "<what it builds>" --for planner\`. -->

## Tests
<!-- Behaviours, per slice: input -> expected result. Happy path, each error case, each edge case. Name the R each one proves. A slice with nothing to test says so. -->
- R1:

## Risks
<!-- The riskiest step and what the change could break. -->

## Concerns
<!-- Conflicts between rules or skills, open questions you could not answer, unverified limits. Each with an owner. "None" if none. -->

## Rejected alternative
<!-- For a non-trivial design decision: one alternative and why not. -->
`;

// Crea el esqueleto si no existe (no pisa un plan ya escrito).
export function scaffoldPlan(root, task) {
  const file = planPath(root, task.id);
  if (existsSync(file)) return { created: false, path: planRel(task.id) };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, planTemplate(task));
  return { created: true, path: planRel(task.id) };
}

const section = (text, name) => {
  const m = text.match(new RegExp(`^##\\s+${name}\\b[^\\n]*\\n([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'im'));
  return m ? m[1].replace(/<!--[\s\S]*?-->/g, '').trim() : '';
};

// ¿Está el plan listo para aprobarse? Mecánico: existe, tiene requisitos numerados, tests y riesgos escritos (T0 pide menos).
export function checkPlan(root, task) {
  const path = planRel(task.id);
  const file = planPath(root, task.id);
  if (!existsSync(file)) return { exists: false, path, ready: false, missing: ['file'] };
  const text = readFileSync(file, 'utf8');
  const requirements = [...new Set([...text.matchAll(/^\s*(?:[-*]\s*)?\*{0,2}(R\d+)\b\.?/gm)].map((m) => m[1]))];
  const filled = (name) => section(text, name).replace(/^[-*\d.\s]*(\(?R\d+\)?[.:]?)?\s*$/gm, '').trim().length > 0;
  const t0 = task.tier === 'T0';
  const need = { requirements: requirements.length > 0, tests: filled('Tests') || t0, risks: filled('Risks') || t0, intent: filled('Intent') };
  const missing = Object.entries(need).filter(([, ok]) => !ok).map(([k]) => k);
  const concerns = section(text, 'Concerns');
  return { exists: true, path, requirements, concerns: concerns && !/^none\b/i.test(concerns) ? concerns.split('\n').filter((l) => l.trim()).length : 0, missing, ready: missing.length === 0 };
}
