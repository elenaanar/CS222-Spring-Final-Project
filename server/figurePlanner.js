import { callLlmJson } from './llm.js';

function log(tag, msg) {
  console.log(`[figures:${tag}] ${msg}`);
}

const PLAN_PROMPT = `You are a research proposal figure planner. Suggest meaningful figures that strengthen a research proposal WITHOUT inventing experimental results.

You receive: project state, proposalLatex, optional evaluationReport, optional reviewerCritiques.

Allowed figure types:
- "methodology_diagram"   — multi-step method or pipeline
- "experiment_workflow"   — participant/data collection process
- "evaluation_pipeline"   — model/evaluation/baseline flow
- "timeline"              — milestones and schedule
- "literature_map"        — relationships between prior works and gap
- "idea_flow"             — gap → hypothesis → method → contribution chain

FORBIDDEN: accuracy graphs, result tables, performance benchmarks, anything implying completed experiments.

Prioritise suggestions that address reviewer or evaluation-report complaints about:
"missing figure", "unclear workflow", "hard to follow", "method is unclear", "evaluation unclear".

Use only "Proposed", "Planned", "Conceptual", "Overview of" language in captions. Never "Results show", "Observed", "Measured".

Return strict JSON (no markdown fences):
{
  "suggestions": [
    {
      "id": "short-kebab-id",
      "type": "methodology_diagram | experiment_workflow | evaluation_pipeline | timeline | literature_map | idea_flow",
      "title": "Descriptive title",
      "reason": "Why this figure would help (1-2 sentences)",
      "targetSection": "Exact section name from the proposal",
      "components": ["component 1", "component 2", "..."],
      "captionDraft": "Caption using proposed/planned/conceptual language",
      "confidence": 1
    }
  ]
}

Return 2–5 suggestions. Rank by confidence (5 = most impactful). Do not suggest the same type twice unless one addresses a specific critique.`;

const GENERATE_PROMPT = `You are a LaTeX TikZ figure generator for research proposals.

You receive: a figure suggestion (type, title, components, captionDraft, targetSection), project state, and proposalLatex.

Generate a complete, compilable LaTeX figure block. Rules:
- Use \\begin{figure}[h] ... \\end{figure}
- Use TikZ inside the figure
- Do NOT include \\documentclass, \\usepackage, or preamble — only the figure block
- Use "proposed / planned / conceptual" language in caption and node labels
- Never imply completed experiments or real results
- Label: \\label{fig:<id>}
- The figure must compile standalone inside a document that has: \\usepackage{tikz} and \\usetikzlibrary{arrows.meta, positioning, shapes.geometric}

Layout guidelines:
- methodology_diagram / experiment_workflow / evaluation_pipeline → vertical flowchart (below of)
- timeline → horizontal chain (right of), equal-width boxes
- literature_map → hub-and-spoke: central topic node + surrounding paper/concept nodes
- idea_flow → left-to-right chain (right of)

Keep node labels short (≤4 words). Use components list as node content.

Return strict JSON (no markdown fences):
{
  "figureLatex": "complete LaTeX figure block as a single string",
  "caption": "final caption text",
  "targetSection": "section name",
  "insertionHint": "e.g. Insert after the method description paragraph"
}`;

async function figureLlmJson(task, systemPrompt, payload) {
  return callLlmJson({ task, systemPrompt, payload, temperature: 0.2 });
}

// ─── Exports ──────────────────────────────────────────────────────────────────

export async function planFigures({ project, proposalLatex, evaluationReport, reviewerCritiques }) {
  log('plan', `latex=${(proposalLatex || '').length}chars | critiques=${(reviewerCritiques || []).length}`);

  const latex = (proposalLatex || '').length > 6000
    ? proposalLatex.slice(0, 6000) + '\n...[truncated]'
    : proposalLatex;

  const result = await figureLlmJson('figures:plan', PLAN_PROMPT, {
    project: { topic: project?.topic, problem: project?.problem, method: project?.method, timeline: project?.timeline, evaluation: project?.evaluation, references: project?.references },
    proposalLatex: latex,
    evaluationReport: (evaluationReport || '').slice(0, 1500),
    reviewerCritiques: (reviewerCritiques || []).slice(0, 8).map(c => ({ issue: c.issue, analysis: c.analysis, targetField: c.targetField, severity: c.severity }))
  });

  const suggestions = Array.isArray(result.suggestions) ? result.suggestions : [];
  log('plan', `done | ${suggestions.length} suggestions`);
  return { suggestions };
}

export async function generateFigure({ project, proposalLatex, suggestion }) {
  log('generate', `type=${suggestion?.type}`);

  const latex = (proposalLatex || '').length > 5000
    ? proposalLatex.slice(0, 5000) + '\n...[truncated]'
    : proposalLatex;

  const result = await figureLlmJson('figures:generate', GENERATE_PROMPT, {
    suggestion,
    project: { topic: project?.topic, method: project?.method },
    proposalLatex: latex
  });

  log('generate', 'done');
  return {
    figureLatex: String(result.figureLatex || ''),
    caption: String(result.caption || suggestion?.captionDraft || ''),
    targetSection: String(result.targetSection || suggestion?.targetSection || 'Method'),
    insertionHint: String(result.insertionHint || ''),
      };
}
