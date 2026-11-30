// Scripted behaviour for the UI simulation (npm run dev:sim).
//
// The real app and real server run unchanged; only these fake replies stand in
// for Gemini, Semantic Scholar and arXiv. Replies are built from the user's
// actual topic so the workflow looks realistic. A control state picks a
// failure scenario so you can watch how the real app handles it.

// scope "model": the model itself is down, so it affects every AI step (the
//   step selector does not apply), which is how real outages behave.
// scope "request": a problem with individual requests; the step selector
//   limits it to one step.
// scope "literature": affects the paper sources only.
export const SCENARIOS = {
  normal: { label: 'Everything works', scope: 'none' },
  'overloaded-recovers': { label: 'Gemini "high demand" (503) twice per request, then works: watch retries', scope: 'request' },
  'overloaded-fallback': { label: 'Main model down (503): switch to backup, then later steps skip the main model', scope: 'model' },
  quota: { label: 'Main model quota exhausted (429): backup model for every step', scope: 'model' },
  'connection-drop': { label: 'Long requests get cut at "60s" (shown 10× faster, 6s): backup takes over without retrying', scope: 'request' },
  outage: { label: 'Both models down: every AI step must fail loudly', scope: 'model' },
  'bad-json': { label: 'Model replies with broken JSON: the step fails loudly', scope: 'request' },
  's2-ratelimited': { label: 'Semantic Scholar rate-limited (429): literature shows a warning', scope: 'literature' },
  's2-bad-key': { label: 'Semantic Scholar rejects the API key (403): literature says to check .env', scope: 'literature' },
  'arxiv-down': { label: 'arXiv returns 503: literature continues with Semantic Scholar only', scope: 'literature' }
};

// Step names as the server labels them (X-Sim-Task header) → friendly names.
export const TARGETS = {
  all: 'All AI steps',
  start: 'Extract (suggestions)',
  'integrate-answer': 'Let LLM Integrate',
  'literature:rank-papers': 'Literature ranking',
  'continuations:': 'Continuation suggestions',
  draft: 'Draft',
  'eval-report': 'Evaluation report',
  'review-critique': 'Reviewer critique',
  'section-patch': 'Apply edits',
  'citation-review': 'Citation review'
};

export function createSimState() {
  return { scenario: 'normal', target: 'all', latencyMs: 1200, failureCounts: {} };
}

// ─── Failure injection ────────────────────────────────────────────────────────

// Steps whose real requests can run past 60s, so the proxy cut can hit them.
// Short steps (Extract, query rewrite, ranking) finish before the cut.
const LONG_TASKS = new Set(['draft', 'review-critique', 'citation-review']);

// The simulation compresses time 10×: a real 60s cut happens after 6s. The sim
// server sets LLM_LONG_DROP_MS to match (4.5s ≈ the real 45s threshold).
export const SIM_CUT_MS = 6000;

function targeted(state, task) {
  if (state.target === 'all') return true;
  return state.target.endsWith(':') ? task.startsWith(state.target) : task === state.target;
}

/** Decide whether this Gemini call should fail, given the scenario. Returns a failure or null. */
function geminiFailure(state, call, primaryModel) {
  const scope = SCENARIOS[state.scenario]?.scope;
  if (scope === 'request' && !targeted(state, call.task)) return null;
  const isPrimary = call.model === primaryModel;
  switch (state.scenario) {
    case 'overloaded-recovers': {
      // Fail the first two attempts of each request, then succeed.
      const count = state.failureCounts[call.task] || 0;
      if (count < 2) {
        state.failureCounts[call.task] = count + 1;
        return { status: 503, message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.' };
      }
      state.failureCounts[call.task] = 0;
      return null;
    }
    case 'overloaded-fallback':
      return isPrimary ? { status: 503, message: 'This model is currently experiencing high demand.' } : null;
    case 'quota':
      return isPrimary ? { status: 429, message: 'You exceeded your current quota, please check your plan and billing details.' } : null;
    case 'connection-drop':
      // Only long requests on the slower main model get cut, like the real proxy drop.
      if (state.target === 'all' && !LONG_TASKS.has(call.task)) return null;
      return isPrimary ? { hangup: true, delayMs: SIM_CUT_MS } : null;
    case 'outage':
      return { status: 503, message: 'The service is currently unavailable.' };
    case 'bad-json':
      return { text: 'Sure! Here is the JSON you asked for: {"oops": ' };
    default:
      return null;
  }
}

export function createHandlers(state, { primaryModel }) {
  const latency = (task) => {
    // Long steps take longer, like the real thing (scaled down).
    const factor = task === 'draft' ? 3 : task === 'review-critique' || task === 'citation-review' ? 2 : 1;
    return state.latencyMs * factor;
  };

  return {
    gemini(call) {
      const failure = geminiFailure(state, call, primaryModel);
      if (failure) return { delayMs: 300, ...failure };
      const payload = safeParse(call.userText);
      const build = REPLIES[call.task] || REPLIES[call.task.split(':')[0]];
      return { delayMs: latency(call.task), json: build ? build(payload, call) : {} };
    },
    s2(call) {
      if (state.scenario === 's2-ratelimited') return { delayMs: 150, status: 429, json: { message: 'Too Many Requests' } };
      if (state.scenario === 's2-bad-key' && call.headers['x-api-key']) return { delayMs: 150, status: 403, json: { message: 'Forbidden' } };
      return { delayMs: 400, json: { data: fakePapers(call.query, Math.min(call.limit, 8), 's2') } };
    },
    arxiv(call) {
      if (state.scenario === 'arxiv-down') return { delayMs: 150, status: 503, xml: '' };
      const query = String(call.query || '').replace(/^all:/, '');
      return { delayMs: 500, xml: atomFeedFromPapers(fakePapers(query, Math.min(call.limit, 8), 'arxiv')) };
    }
  };
}

// ─── Realistic replies per step ───────────────────────────────────────────────

const REPLIES = {
  start: (p) => startReply(p),
  'integrate-answer': (p) => integrateReply(p),
  'literature:rewrite-queries': (p) => ({ queries: [topicOf(p), `${topicOf(p)} survey`, `${topicOf(p)} evaluation benchmarks`] }),
  'literature:rank-papers': (p) => ({
    ranked: (p.papers || []).map((paper, i) => ({
      paperKey: paper.paperKey,
      relevanceScore: Math.max(40, 96 - i * 4),
      summary: `Studies ${lower(paper.title)} and reports results on standard benchmarks.`,
      whyRelevant: i < 4 ? 'Directly addresses the core problem.' : 'Useful related method or dataset.'
    }))
  }),
  'continuations:extract-evidence': (p) => ({
    paperAnalyses: (p.papers || []).map((paper) => ({
      paperKey: paper.paperKey,
      title: paper.title,
      mainProblem: `How to improve ${lower(paper.title)}.`,
      method: 'Supervised learning on a public benchmark.',
      datasetDomain: 'Single public dataset',
      evaluationMetrics: 'Accuracy, macro-F1',
      limitations: 'Evaluated on one dataset from a single domain.',
      futureWork: 'Test on more diverse data and settings.',
      extractionConfidence: 70
    }))
  }),
  'continuations:suggest': (p) => {
    const titles = (p.paperAnalyses || []).map((a) => a.title).filter(Boolean);
    const topic = p.topic || 'this topic';
    return {
      suggestions: [
        { id: 'sim-generalize', title: 'Test generalization beyond the original dataset', type: 'limitation', description: `The authors noted that results were reported on a single dataset; a follow-up could evaluate ${topic} methods across more diverse data.`, basedOnPapers: titles.slice(0, 2), possibleResearchQuestion: 'How much does performance drop on out-of-domain data?', possibleMethod: 'Re-run the strongest published models on two new datasets and compare.', feasibility: 82 },
        { id: 'sim-future-work', title: 'Pursue the authors\' stated future work', type: 'future_work', description: 'This paper left open whether the approach holds in more realistic settings.', basedOnPapers: titles.slice(1, 3), possibleResearchQuestion: 'Does the method still help under realistic noise and variation?', possibleMethod: 'Construct a realistic test split and run ablations.', feasibility: 74 },
        { id: 'sim-evaluation', title: 'Stronger evaluation with human judgments', type: 'evaluation', description: 'The authors noted that automatic metrics may not reflect human judgments.', basedOnPapers: titles.slice(0, 1), possibleResearchQuestion: 'Do automatic metrics agree with human ratings?', possibleMethod: 'Collect a small human-rated set and measure correlation with metrics.', feasibility: 68 }
      ]
    };
  },
  draft: (p) => {
    const latex = buildLatex(p);
    return { proposalLatex: latex, complianceMatrix: matrixFor(p.checklist), evaluationReport: evalReportFor(p.roughInputs?.title || p.roughInputs?.topic), questions: ['Which datasets will you use first?'] };
  },
  'eval-report': (p) => ({ evaluationReport: evalReportFor(p.project?.title || p.project?.topic), complianceMatrix: matrixFor(p.checklist), questions: ['Is the timeline realistic for the data collection?'] }),
  'review-critique': () => ({ reviewSummary: 'Simulated reviewer: the proposal is coherent but several sections need concrete detail.', critiques: CRITIQUES }),
  'section-patch': (p) => ({
    sectionLatex: `${String(p.sectionContent || '').trim()}\n\n${(p.selectedCritiques || []).length ? `To address the reviewer's point (${lower((p.selectedCritiques[0].issue || 'clarity').slice(0, 80))}), we specify concrete datasets, metrics and checkpoints for this part of the work.` : `${p.userInstruction || 'Revised for clarity.'}`}`
  }),
  'review-revise': (p) => ({ project: p.project || {}, appliedChanges: ['Simulated revision applied.'] }),
  'citation-review': (p) => citationReply(p),
  'figures:plan': () => ({ suggestions: [] }),
  'figures:generate': () => ({ figureLatex: '', caption: '' })
};

function startReply(p) {
  const topic = topicOf(p);
  return {
    project: { title: titleCase(topic) },
    fieldSuggestions: [
      { field: 'problem', label: 'Problem', value: `Current approaches to ${topic} are evaluated on narrow benchmarks, so it is unclear how well they hold up in realistic settings.`, confidence: 'High', reason: 'Common gap in this area.' },
      { field: 'method', label: 'Method', value: `Build a controlled comparison of leading ${topic} methods, then propose one targeted improvement and test it with ablations.`, confidence: 'Medium', reason: 'Feasible scope for one project.' },
      { field: 'evaluation', label: 'Evaluation Plan', value: 'Compare against two strong baselines on in-domain and out-of-domain test sets using standard metrics plus a small human study.', confidence: 'Medium', reason: 'Shows both accuracy and robustness.' },
      { field: 'timeline', label: 'Research Milestones', value: 'Months 1-2: literature and data. Months 3-5: baselines. Months 6-9: proposed method. Months 10-12: evaluation and write-up.', confidence: 'Medium', reason: 'Standard 12-month plan.' },
      { field: 'resources', label: 'Resources', value: 'One GPU workstation, public datasets, and annotation time for a small human study.', confidence: 'Low', reason: 'Estimate; confirm availability.' }
    ],
    decisions: [
      { id: 'scope', title: 'Choose the scope', field: 'problem', question: `Which part of ${topic} should the project focus on?`, options: [
        { label: 'Robustness', value: `Focus on how ${topic} methods degrade on out-of-domain data.`, rationale: 'Clear, measurable gap.' },
        { label: 'Efficiency', value: `Focus on making ${topic} methods cheaper to train and run.`, rationale: 'Good if compute is limited.' }
      ] },
      { id: 'contribution', title: 'Choose the contribution type', field: 'method', question: 'What kind of contribution do you want to make?', options: [
        { label: 'New method', value: 'Propose and evaluate a new method.', rationale: 'Higher risk, higher reward.' },
        { label: 'Benchmark study', value: 'Build a benchmark and compare existing methods carefully.', rationale: 'Lower risk, very useful to the field.' }
      ] }
    ],
    questions: [{ field: 'resources', question: 'Do you have access to a GPU?', reason: 'Affects which models are feasible.', priority: 'Medium' }],
    updates: [`Structured the idea "${topic}" into suggested fields and decisions.`]
  };
}

function integrateReply(p) {
  const field = p.activeQuestion?.field || 'method';
  const project = { ...(p.project || {}) };
  project[field] = `${project[field] ? `${project[field]} ` : ''}${p.answer || ''}`.trim();
  return { project, fieldSuggestions: [], decisions: [], questions: [], updates: [`Integrated your note into ${field}.`] };
}

const CRITIQUES = [
  ['abstract', 'abstract clarity', 'The abstract does not state the expected contribution in one sentence.', 'Add a final sentence naming the concrete contribution.'],
  ['motivation', 'novelty', 'The gap is described generally and is not clearly separated from prior work.', 'Name the two closest prior papers and say what they leave open.'],
  ['goal', 'goal clarity', 'The goal is not falsifiable as written.', 'State a measurable target, e.g. "reduce the out-of-domain drop by half".'],
  ['method', 'method realism', 'The method lists components but not how they are trained or compared.', 'Specify the training setup and which baselines are used.'],
  ['milestones', 'milestones', 'Milestones are not tied to deliverables.', 'Attach one deliverable to each milestone.'],
  ['evaluation', 'evaluation', 'Metrics are named but success criteria are not.', 'Define what result counts as success for each metric.'],
  ['risks', 'risk coverage', 'Data availability risk has no concrete mitigation.', 'Name a backup dataset.'],
  ['resources', 'resources', 'Compute needs are not estimated.', 'Estimate GPU hours for the main experiments.'],
  ['references', 'assumptions', 'Key assumptions are implicit.', 'List the two assumptions the plan depends on most.']
].map(([targetField, dimension, issue, suggestedFix], i) => ({
  id: `sim-critique-${i + 1}`,
  dimension,
  issue,
  analysis: `Simulated reviewer analysis: ${issue}`,
  severity: i % 3 === 0 ? 3 : 2,
  targetField,
  suggestedFix
}));

function citationReply(p) {
  const sentences = String(p.proposalLatex || '')
    .replace(/\\(begin|end)\{[^}]*\}/g, ' ')
    .replace(/\\[a-zA-Z]+\*?(\[[^\]]*\])?(\{([^{}]*)\})?/g, (_, __, ___, ____, inner) => inner || ' ')
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length > 40 && s.length < 300);
  const pick = (i) => sentences[i % Math.max(sentences.length, 1)] || 'Prior work shows strong results on standard benchmarks.';
  const findings = [
    { claim: pick(1), classification: 'needs_citation', supportingEvidenceIds: [], explanation: 'States a fact about prior work without a citation.', suggestedRewrite: 'Add a citation, or soften to "prior work suggests".' },
    { claim: pick(3), classification: 'unsupported', supportingEvidenceIds: [], explanation: 'Strong claim with no evidence in the proposal.', suggestedRewrite: 'Rephrase as a hypothesis to be tested.' },
    { claim: pick(5), classification: 'assumption', supportingEvidenceIds: [], explanation: 'Reasonable planning assumption.' },
    { claim: pick(7), classification: 'proposed_contribution', supportingEvidenceIds: [], explanation: 'Describes what this project will contribute.' }
  ];
  return { coverageScore: 50, findings };
}

function matrixFor(checklist) {
  return (Array.isArray(checklist) ? checklist : []).map((requirement, i) => ({
    requirement,
    status: i % 4 === 3 ? 'Needs work' : 'Covered',
    evidence: i % 4 === 3 ? 'Mentioned only briefly.' : 'Present in the corresponding section.',
    fix: i % 4 === 3 ? 'Add specific detail.' : 'Keep as is.'
  }));
}

function evalReportFor(title) {
  return `# Evaluation Report (simulated)

## Summary
The proposal on **${title || 'this topic'}** covers the required sections. The method and evaluation need more specific detail.

## Weak Claims
- The motivation states the gap without naming the closest prior work.
- Success criteria for the evaluation are not defined.

## Revision Priorities
1. Make the goal measurable.
2. Name baselines and datasets in the method.
3. Estimate compute in the resources section.`;
}

function buildLatex(p) {
  const r = p.roughInputs || {};
  const title = esc(r.title || r.topic || 'Research Proposal');
  const topic = esc(lower(r.topic || r.title || 'this topic'));
  const para = (text, fallback) => esc(text || fallback);
  return String.raw`\documentclass[11pt]{article}
\usepackage[margin=1in]{geometry}
\title{${title}}
\author{}
\date{}
\begin{document}
\maketitle
\begin{abstract}
This proposal studies ${topic}. Existing methods report strong benchmark results, yet their behaviour in realistic settings is poorly understood. We propose a controlled comparison of leading approaches and one targeted improvement, evaluated on in-domain and out-of-domain data.
\end{abstract}

\section{Motivation and Research Gap}
${para(r.problem, `Prior work on ${topic} mostly reports results on a small number of benchmarks. Studies have shown that performance can drop sharply when the data distribution changes. This project addresses that gap.`)} Prior work suggests that robustness is the main open problem in this area.

\section{Project Goal}
The goal is to measure how much current methods for ${topic} degrade outside their training distribution and to reduce that degradation with a targeted method.

\section{Method}
${para(r.method, `We will reproduce two strong baselines and design one improvement targeted at the observed failure modes.`)} Each component will be evaluated with ablations.

\section{Expected Results and Milestones}
${para(r.timeline, 'Months 1-3: data and baselines. Months 4-8: proposed method. Months 9-12: evaluation and write-up.')}

\section{Evaluation Plan}
${para(r.evaluation, 'We will report standard metrics on in-domain and out-of-domain test sets and run a small human study.')} The proposed method is expected to reduce the out-of-domain performance drop.

\section{Risks and Mitigation}
The main risk is limited data for some settings; we will use public alternatives if needed. As with any study of this kind, results may not transfer to every domain.

\section{Resources}
${para(r.resources, 'One GPU workstation and public datasets.')}

\section{References and Assumptions}
We assume that public benchmarks are representative enough to reveal the main failure modes. Citations will be added during refinement.

\end{document}
`;
}

// ─── Fake papers ──────────────────────────────────────────────────────────────

const PAPER_PATTERNS = [
  (t) => `${t}: A Survey`,
  (t) => `Benchmarking ${t} Methods`,
  (t) => `Robust ${t} under Distribution Shift`,
  (t) => `Self-Supervised Pretraining for ${t}`,
  (t) => `A Large-Scale Dataset for ${t}`,
  (t) => `Efficient ${t} with Lightweight Models`,
  (t) => `Evaluating ${t}: Metrics and Pitfalls`,
  (t) => `Cross-Domain Transfer in ${t}`,
  (t) => `Few-Shot Learning for ${t}`,
  (t) => `Interpretable Models for ${t}`,
  (t) => `Multimodal Approaches to ${t}`,
  (t) => `Annotation Disagreement in ${t} Datasets`,
  (t) => `Contrastive Representation Learning for ${t}`,
  (t) => `Human Evaluation Protocols for ${t}`
];

function fakePapers(query, count, source) {
  const topic = titleCase(String(query || 'the topic').replace(/\b(survey|limitations|challenges|benchmark|evaluation|recent advances)\b/gi, '').replace(/\s+/g, ' ').trim() || 'the topic');
  // Each query starts at a different pattern, and the two sources are offset by
  // 2, so results partly overlap and de-duplication is visible.
  const offset = hash(String(query)) % PAPER_PATTERNS.length + (source === 'arxiv' ? 2 : 0);
  return Array.from({ length: count }, (_, i) => {
    const title = PAPER_PATTERNS[(i + offset) % PAPER_PATTERNS.length](topic);
    return {
      paperId: `${source}-${slug(title)}`,
      id: `http://arxiv.org/abs/sim.${slug(title).slice(0, 12)}`,
      title,
      abstract: `We study ${lower(topic)}. ${title} reports results on public benchmarks. Limitations include evaluation on a single domain; future work includes broader datasets.`,
      year: 2019 + (i % 6),
      citationCount: 400 - i * 37,
      authors: [{ name: ['A. Rivera', 'J. Chen', 'S. Okafor', 'M. Haddad'][i % 4] }],
      author: ['A. Rivera', 'J. Chen', 'S. Okafor', 'M. Haddad'][i % 4],
      venue: source === 's2' ? 'ICASSP' : 'arXiv'
    };
  });
}

function atomFeedFromPapers(papers) {
  const x = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">${papers.map((p) => `<entry><id>${x(p.id)}</id><published>${p.year}-01-01T00:00:00Z</published><title>${x(p.title)}</title><summary>${x(p.abstract)}</summary><author><name>${x(p.author)}</name></author></entry>`).join('')}</feed>`;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function safeParse(text) {
  try { return JSON.parse(text); } catch { return {}; }
}

function topicOf(p) {
  return String(p.project?.title || p.project?.topic || p.topic || 'your topic').trim();
}

function lower(value) {
  const s = String(value || '');
  return s.charAt(0).toLowerCase() + s.slice(1);
}

function titleCase(value) {
  return String(value || '').replace(/\b\w/g, (c) => c.toUpperCase());
}

function hash(value) {
  let h = 0;
  for (const ch of value) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

function slug(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function esc(value) {
  return String(value || '')
    .replace(/\\/g, '\u0000')
    .replace(/([&%$#_{}])/g, '\\$1')
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}')
    .replace(/\u0000/g, '\\textbackslash{}');
}
