import { assertLlmConfigured, callLlm, callLlmJson, LlmError, parseJsonObject, repairJsonString } from './llm.js';

function log(tag, msg) {
  console.log(`[proposal:${tag}] ${msg}`);
}

// All model calls go through the shared client (server/llm.js), which handles
// retries, the fallback model and error reporting.
function callModel({ systemPrompt, payload, temperature, task }) {
  return callLlm({ task: task || payload?.task || 'proposal', systemPrompt, payload, temperature });
}

function badResponse(message, task) {
  return new LlmError(message, { code: 'bad_response', task, retryable: true });
}

const DEFAULT_REQUIREMENTS = `Proposal must include:
- Project title
- Abstract
- Motivation and gap
- Project goal
- Method
- Figure or diagram with caption
- Expected results
- Research milestones with timeline estimates
- Evaluation plan
- Risks and mitigation
- Resources or budget
- References, assumptions, or source notes`;

const EMPTY_PROJECT_FOR_SERVER = {
  title: '',
  topic: '',
  problem: '',
  method: '',
  timeline: '',
  evaluation: '',
  resources: '',
  references: '',
  requirements: DEFAULT_REQUIREMENTS
};

const SYSTEM_PROMPT = `You are a research proposal writer. Your job is to turn a rough research direction into a complete, specific, academically credible research proposal in LaTeX.

The project fields you receive are ROUGH INPUTS — direction-setting notes, not final prose. Your job is to expand them into fully developed, specific content using your knowledge of the research area. Do NOT copy the field values verbatim into the proposal. Instead:
- Make claims specific to the actual topic and domain (methods, datasets, metrics, prior work)
- Replace vague phrases like "known technical limitations" with the actual limitations in this field
- Replace generic methods like "build a model" with a concrete technical approach appropriate to the topic
- Fill gaps using your knowledge of the research area, marking anything speculative as an assumption

Return strict JSON with this shape:
{
  "proposalLatex": "complete, compile-ready LaTeX source for proposal.tex",
  "complianceMatrix": [
    {
      "requirement": "requirement text",
      "status": "Covered | Needs work",
      "evidence": "short evidence",
      "fix": "short next action"
    }
  ],
  "evaluationReport": "plain text or Markdown report with missing items, weak claims, timeline risks, and revision priorities",
  "questions": ["short clarifying question"]
}

Rules:
- The proposal is about the research topic given in roughInputs.topic and roughInputs.title. Write about that research only.
- The proposal must read like a real academic research proposal with specific claims, not a template skeleton.
- The proposal artifact must be LaTeX, not Markdown.
- Return a complete LaTeX document with \\documentclass[11pt]{article}, 1-inch margins, title, sections, and bibliography/source notes.
- Use compile-safe LaTeX. Avoid minted, shell-escape, external images, custom fonts, or packages that require extra system tools.
- Do not use \\includegraphics or reference external image files. Build figures directly in LaTeX with text boxes, minipages, tabular layouts, lists, or simple arrows.
- Keep the proposed research plan credible, appropriately scoped, and supported by milestones, resources, risks, and evaluation criteria.
- Mark unsupported claims as assumptions rather than inventing citations.
- Include at least one LaTeX-native figure, diagram, workflow chart, or architecture sketch with a caption.
- If literatureContext.selectedPapers are provided, reference only those papers for claims they actually support. Do not invent citation details or author names.
- If literatureContext.continuationIdeas are provided, use them to frame the motivation and gap sections. Use cautious language: "this work builds on limitations noted in prior work" rather than "no prior work exists" or "this is the first."
- Avoid absolute novelty claims. Use language like "this proposal addresses a direction suggested by prior work" or "we explore an extension identified in the literature."`;

const QUESTION_SYSTEM_PROMPT = `You help a researcher turn a rough research idea into a structured research proposal plan. Everything you suggest must be about the researcher's stated topic.

Return strict JSON:
{
  "project": {
    "title": "",
    "problem": "",
    "method": "",
    "timeline": "",
    "evaluation": "",
    "resources": "",
    "references": ""
  },
  "fieldSuggestions": [
    {
      "field": "title | problem | method | timeline | evaluation | resources | references",
      "label": "human-readable label",
      "value": "specific suggested content",
      "confidence": "High | Medium | Low",
      "reason": "why this suggestion fits the rough idea"
    }
  ],
  "decisions": [
    {
      "id": "short-stable-id",
      "title": "decision title",
      "field": "problem | method | timeline | evaluation | resources | references",
      "question": "context-aware decision prompt",
      "options": [
        {
          "label": "short option label",
          "value": "content to write into the project state",
          "rationale": "when this option is a good fit"
        }
      ]
    }
  ],
  "questions": [
    {
      "field": "problem | method | evaluation | timeline | resources | references",
      "question": "one concise question",
      "reason": "why this answer matters",
      "priority": "High | Medium | Low"
    }
  ],
  "updates": ["short state update"]
}

First infer concrete proposal data from the rough idea. Give the user suggested data and selectable options before asking open-ended questions. Ask open-ended questions only for information that cannot be reasonably inferred.`;

const REVIEW_CRITIQUE_PROMPT = `You are a strict Reviewer Agent for a CS research proposal.

The proposal has exactly these nine sections. Generate at least one critique per section:
0. Abstract                         → targetField: "abstract"
1. Motivation and Research Gap       → targetField: "motivation"
2. Project Goal                      → targetField: "goal"
3. Method                            → targetField: "method"
4. Expected Results and Milestones   → targetField: "milestones"
5. Evaluation Plan                   → targetField: "evaluation"
6. Risks and Mitigation              → targetField: "risks"
7. Resources                         → targetField: "resources"
8. References and Assumptions        → targetField: "references"

For each section use the corresponding targetField value exactly as shown above.

Required checks to distribute across sections:
- abstract:    Does the abstract accurately summarise the gap, approach, and contribution in a few sentences? Is it self-contained enough for a reviewer to assess scope without reading further?
- motivation:  Is the gap clearly distinguished from prior work? Is the motivation grounded in a concrete real-world problem or mainly theoretical?
- goal:        Is the goal specific and falsifiable (can you clearly say "achieved" or "not achieved")? Is there one coherent contribution or several loosely bundled goals?
- method:      Is the method realistic given the timeline? Are there missing baselines? Is the strongest remaining weakness addressed?
- milestones:  Are milestones concrete and time-bound? Are expected results calibrated to what the method can actually deliver?
- evaluation:  Is the evaluation convincing? Are metrics well-defined and measurable? Are contributions overstated relative to what the evaluation can show?
- risks:       Are the identified risks the most significant ones, or are obvious failure modes missing? Does each risk have a concrete mitigation, or are they just acknowledged? Are there any catastrophic risks that would invalidate the whole approach?
- resources:   Are compute/data requirements specified and accessible? Are there external dependencies (datasets, APIs, hardware) that could block progress?
- references:  Are core assumptions explicitly stated? Are any assumptions so strong that if wrong the whole approach fails? Are prior-work claims backed by references?

Return strict JSON:
{
  "reviewSummary": "short paragraph",
  "critiques": [
    {
      "id": "stable short id",
      "dimension": "novelty | scope | method realism | evaluation | baselines | contribution claims | milestones | resources | assumptions | goal clarity | abstract clarity | risk coverage",
      "issue": "specific concern",
      "analysis": "counter-argument with evidence from proposal text",
      "severity": 1,
      "targetField": "abstract | motivation | goal | method | milestones | evaluation | risks | resources | references",
      "suggestedFix": "concrete actionable fix"
    }
  ]
}

Rules:
- Return at least one critique per targetField (all 9 sections must be covered).
- Severity is 1-5 where 5 is a glaring issue.
- Counter-argue weak claims; do not be polite filler.
- Suggest fixes, but do not force final decisions.
- Return only JSON.`;

const REVIEW_REVISE_PROMPT = `You are a revision agent that updates proposal project state based on reviewer critiques and user choices.

Return strict JSON:
{
  "project": {
    "title": "",
    "problem": "",
    "method": "",
    "timeline": "",
    "evaluation": "",
    "resources": "",
    "references": ""
  },
  "appliedChanges": ["short change note"]
}

Rules:
- Apply only selected critiques and user instruction.
- Keep scope realistic and claims defensible.
- Preserve existing useful content; edit surgically.
- Return only JSON.`;

const FIELD_TO_SECTION_HINTS = {
  abstract: ['abstract'],
  problem: ['Motivation', 'Gap', 'Problem', 'Introduction'],
  motivation: ['Motivation', 'Gap', 'Problem', 'Introduction'],
  topic: ['Motivation', 'Gap', 'Project Goal', 'Introduction'],
  goal: ['Project Goal', 'Goal', 'Objective', 'Introduction'],
  method: ['Method', 'Methodology', 'Approach', 'Proposed'],
  evaluation: ['Evaluation', 'Expected Results', 'Baselines', 'Milestones'],
  milestones: ['Expected Results', 'Milestones', 'Timeline', 'Schedule'],
  timeline: ['Timeline', 'Milestones', 'Expected Results', 'Schedule'],
  resources: ['Resources', 'Feasibility', 'Budget'],
  references: ['References', 'Related Work', 'Background', 'Assumptions'],
  assumptions: ['References', 'Assumptions', 'Limitations'],
  risks: ['Risks and Mitigation', 'Risks', 'Limitations', 'Mitigation'],
  title: ['Motivation', 'Project Goal']
};

const BANNED_REVIEW_LANGUAGE = [
  'scope is too broad', 'claims are unsupported', 'missing evidence',
  'insufficient detail', 'not well-motivated', 'poorly defined',
  'lacks novelty', 'needs more work', 'is too vague'
];

const SECTION_EDIT_SYSTEM_PROMPT = `You are editing one section of an academic research proposal. Rewrite ONLY the provided section to address the selected reviewer critiques and user instruction.

Return strict JSON:
{ "sectionLatex": "rewritten section LaTeX here" }

Rules:
- sectionLatex must start with \\\\section{...} (or \\\\begin{abstract} for the abstract) exactly as in the original — do NOT rename the section.
- Do NOT include \\\\documentclass, \\\\begin{document}, \\\\end{document}, or any preamble.
- Do NOT rewrite sections not provided.
- Do NOT invent citations — only use papers already in the project references or literatureContext.
- Risks/Limitations: phrase as considered limitations with mitigation plans, not harsh self-critique.
- Do NOT include reviewer critique language (e.g. "scope is too broad", "claims are unsupported") directly in the proposal prose.
- Evaluation: add concrete baselines and measurable criteria only where realistic.
- Novelty/Problem: frame contributions cautiously; do not claim universal novelty.
- Keep proposal tone academic and confident.
- Return only JSON.`;

// ─── Section extraction / replacement helpers ────────────────────────────────

function extractLatexSections(latex) {
  const text = String(latex || '');
  const sections = [];

  // Abstract (environment-based)
  const abstractMatch = /\\begin\{abstract\}[\s\S]*?\\end\{abstract\}/i.exec(text);
  if (abstractMatch) {
    sections.push({
      name: 'abstract',
      startIndex: abstractMatch.index,
      endIndex: abstractMatch.index + abstractMatch[0].length,
      content: abstractMatch[0]
    });
  }

  // Named \section{...} blocks
  const sectionPattern = /\\section\{([^}]+)\}/g;
  const found = [];
  let m;
  while ((m = sectionPattern.exec(text)) !== null) {
    found.push({ name: m[1], index: m.index });
  }

  const docEndIdx = text.lastIndexOf('\\end{document}');
  const docEnd = docEndIdx !== -1 ? docEndIdx : text.length;

  for (let i = 0; i < found.length; i++) {
    const start = found[i].index;
    const end = i + 1 < found.length ? found[i + 1].index : docEnd;
    sections.push({
      name: found[i].name,
      startIndex: start,
      endIndex: end,
      content: text.slice(start, end).trimEnd()
    });
  }

  return sections;
}

function findSectionsForField(sections, targetField) {
  const hints = FIELD_TO_SECTION_HINTS[String(targetField).toLowerCase()] || [];
  if (!hints.length) return [];
  return sections.filter((s) =>
    hints.some((hint) => s.name.toLowerCase().includes(hint.toLowerCase()))
  );
}

function replaceLatexSection(latex, section, newContent) {
  return latex.slice(0, section.startIndex) + newContent + latex.slice(section.endIndex);
}

function stripSentencesContaining(text, phrase) {
  const lower = phrase.toLowerCase();
  return text
    .split('\n')
    .map((line) => {
      if (!line.toLowerCase().includes(lower)) return line;
      // Try to remove just the offending sentence within the line
      const stripped = line
        .split(/(?<=[.!?])\s+/)
        .filter((s) => !s.toLowerCase().includes(lower))
        .join(' ');
      return stripped;
    })
    .filter((line, i, arr) => !(line.trim() === '' && arr[i - 1]?.trim() === ''))
    .join('\n')
    .trim();
}

function validatePatchedSection(sectionName, rawContent) {
  let content = stripCodeFence(clean(rawContent));
  if (!content) return null;

  // Reject if model returned a full LaTeX document
  if (content.includes('\\documentclass') || content.includes('\\begin{document}')) {
    log('validatePatch', `full doc returned for "${sectionName}" — rejecting`);
    return null;
  }

  // Strip banned review language leaking into proposal prose
  for (const phrase of BANNED_REVIEW_LANGUAGE) {
    if (content.toLowerCase().includes(phrase)) {
      log('validatePatch', `reviewer language "${phrase}" in "${sectionName}" — stripping sentence`);
      content = stripSentencesContaining(content, phrase);
    }
  }

  if (!content.trim()) return null;

  // Restore section heading if the model dropped it
  const isAbstract = sectionName.toLowerCase() === 'abstract';
  if (isAbstract) {
    if (!content.includes('\\begin{abstract}')) {
      content = `\\begin{abstract}\n${content}\n\\end{abstract}`;
    }
  } else if (!content.includes(`\\section{${sectionName}}`)) {
    content = `\\section{${sectionName}}\n${content}`;
  }

  return content.trim();
}

async function patchSectionWithApi({ sectionName, sectionContent, critiques, userInstruction, project }) {
  const promptPayload = {
    task: 'section-patch',
    sectionName,
    sectionContent,
    projectContext: {
      title: project.title,
      topic: project.topic,
      problem: project.problem,
      method: project.method,
      evaluation: project.evaluation,
      references: truncateForModel(project.references, 1000)
    },
    selectedCritiques: critiques.map((c) => ({
      issue: c.question || c.title,
      analysis: c.analysis,
      suggestedFix: c.suggestedFix,
      severity: c.severity
    })),
    userInstruction: userInstruction || undefined
  };

  const content = await callModel({
    systemPrompt: SECTION_EDIT_SYSTEM_PROMPT,
    payload: promptPayload,
    temperature: 0.1
  });

  const parsed = parseJsonContent(content);
  const raw = clean(parsed.sectionLatex || parsed.latex || parsed.content || '');
  return validatePatchedSection(sectionName, raw);
}

async function patchWithApi({ project, proposalLatex, sections, byField, userInstruction }) {
  const warnings = [];

  // Build map: sectionName → { section, critiques, fields }
  const sectionPatchMap = new Map();

  for (const [field, critiques] of Object.entries(byField)) {
    const matched = findSectionsForField(sections, field);
    if (!matched.length) {
      warnings.push(`No LaTeX section matched field "${field}" — skipped.`);
      continue;
    }
    for (const section of matched) {
      if (!sectionPatchMap.has(section.name)) {
        sectionPatchMap.set(section.name, { section, critiques: [], fields: [] });
      }
      const entry = sectionPatchMap.get(section.name);
      entry.critiques.push(...critiques);
      if (!entry.fields.includes(field)) entry.fields.push(field);
    }
  }

  // If only a userInstruction (no critiques), apply to the method/approach section
  if (userInstruction && sectionPatchMap.size === 0) {
    const fallback = findSectionsForField(sections, 'method');
    if (fallback.length) {
      const s = fallback[0];
      sectionPatchMap.set(s.name, { section: s, critiques: [], fields: ['method'] });
    }
  }

  if (sectionPatchMap.size === 0) {
    return {
      proposalLatex,
      patchedSections: [],
      warnings: [...warnings, 'No matching sections found. Check that the proposal has the expected section headings.'],
      summary: 'No sections were patched.'
    };
  }

  // Make one LLM call per unique section, collect results
  const patchResults = [];
  const llmErrors = [];
  for (const [sectionName, { section, critiques, fields }] of sectionPatchMap) {
    log('patchWithApi', `patching "${sectionName}" (fields: ${fields.join(', ')}, critiques: ${critiques.length})`);
    try {
      const patchedContent = await patchSectionWithApi({
        sectionName,
        sectionContent: section.content,
        critiques,
        userInstruction,
        project
      });
      if (patchedContent) {
        patchResults.push({ section, patchedContent, sectionName, fields, critiques });
      } else {
        warnings.push(`Patch for "${sectionName}" was rejected by guardrails — section unchanged.`);
      }
    } catch (err) {
      if (err instanceof LlmError) llmErrors.push(err);
      warnings.push(`Patch for "${sectionName}" failed: ${err.message}`);
    }
  }

  // Every section failed because the model was unreachable: that's an error, not a partial result.
  if (!patchResults.length && llmErrors.length === sectionPatchMap.size) {
    throw llmErrors[0];
  }

  // Apply patches bottom-to-top so earlier position indices stay valid
  patchResults.sort((a, b) => b.section.startIndex - a.section.startIndex);

  let updatedLatex = proposalLatex;
  const patchedSections = [];

  for (const { section, patchedContent, sectionName, fields, critiques } of patchResults) {
    updatedLatex = replaceLatexSection(updatedLatex, section, patchedContent);
    patchedSections.push({
      sectionName,
      targetField: fields.join(', '),
      before: section.content.slice(0, 300),
      after: patchedContent.slice(0, 300),
      appliedCritiques: critiques.map((c) => c.question || c.title).filter(Boolean)
    });
  }

  const summary = patchedSections.length
    ? `Patched ${patchedSections.length} section(s): ${patchedSections.map((s) => s.sectionName).join(', ')}.`
    : `No sections were patched. ${warnings.join(' ')}`;

  return {
    proposalLatex: updatedLatex,
    patchedSections,
    warnings,
    summary
  };
}

export async function patchProposal(payload) {
  const project = normalizePayload(payload.project || payload);
  const proposalLatex = clean(payload.proposalLatex) || '';
  const selectedCritiques = Array.isArray(payload.selectedCritiques) ? payload.selectedCritiques : [];
  const userInstruction = clean(payload.userInstruction) || '';

  log('patchProposal', `title="${project.title}" | critiques=${selectedCritiques.length} | instruction=${Boolean(userInstruction)}`);

  if (!proposalLatex) throw new Error('proposalLatex is required for patching.');
  assertLlmConfigured('section-patch');

  // Group critiques by targetField
  const byField = {};
  for (const critique of selectedCritiques) {
    const field = normalizeRevisionField(critique.targetField) || 'method';
    if (!byField[field]) byField[field] = [];
    byField[field].push(critique);
  }

  // userInstruction with no critiques → still patch
  if (!selectedCritiques.length && userInstruction) {
    byField.method = byField.method || [];
  }

  const sections = extractLatexSections(proposalLatex);
  log('patchProposal', `extracted ${sections.length} sections: ${sections.map((s) => s.name).join(', ')}`);

  return patchWithApi({ project, proposalLatex, sections, byField, userInstruction });
}

export async function startAgentSession(payload) {
  const project = normalizePayload(payload);
  const checklist = extractChecklist(project.requirements || DEFAULT_REQUIREMENTS);
  log('startAgentSession', `topic="${project.title || project.topic}"`);

  const result = await refineProjectWithApi({
    task: 'start',
    project,
    checklist,
    activeQuestion: null,
    answer: ''
  });

  log('startAgentSession', `LLM ok → ${result.fieldSuggestions.length} suggestions, ${result.decisions.length} decisions`);
  return {
    ...result,
    project: keepOnlyAcceptedStartFields(project, result.project),
    checklist,
    inputSummary: summarizeProjectInput(result.project),
    runMessage: `Initialized topic and prepared ${result.fieldSuggestions.length} suggested field(s) and ${result.decisions.length} decision card(s).`
  };
}

export async function answerAgentQuestion(payload) {
  const project = normalizePayload(payload.project || payload);
  const checklist = extractChecklist(project.requirements || payload.requirements || DEFAULT_REQUIREMENTS);
  const activeQuestion = normalizeQuestion(payload.question);
  const answer = clean(payload.answer);
  log('answerAgentQuestion', `integrating answer for field="${activeQuestion?.field}" answer="${answer.slice(0, 60)}..."`);

  const result = await refineProjectWithApi({
    task: 'integrate-answer',
    project,
    checklist,
    activeQuestion,
    answer
  });

  return {
    ...result,
    checklist,
    inputSummary: summarizeProjectInput(result.project),
    runMessage: result.updates.join(' ') || 'Integrated answer with model reasoning.'
  };
}

export async function generateProposal(payload) {
  const project = normalizePayload(payload);
  const requirements = project.requirements || DEFAULT_REQUIREMENTS;
  const checklist = extractChecklist(requirements);
  log('generateProposal', `title="${project.title}"`);

  const result = await generateWithApi(project, checklist);
  log('generateProposal', `LLM ok → latex=${result.proposalLatex?.length} chars, matrix=${result.complianceMatrix?.length} rows`);
  return result;
}

const EVAL_REPORT_SYSTEM_PROMPT = `You are a research proposal quality reviewer. You will receive an existing LaTeX proposal and the project inputs used to generate it. Your job is to assess the proposal quality and return ONLY the evaluation fields — do NOT rewrite or reproduce the LaTeX.

Return strict JSON with this exact shape:
{
  "evaluationReport": "Markdown report: summary, weak claims, gaps, timeline risks, revision priorities",
  "complianceMatrix": [
    { "requirement": "requirement text", "status": "Covered | Needs work", "evidence": "brief evidence from the proposal", "fix": "brief next action" }
  ],
  "questions": ["short clarifying question"]
}

Rules:
- evaluationReport must be Markdown (headers, bullets). Include: Summary, Weak Claims, Missing Sections, Revision Priorities.
- complianceMatrix must cover every item in the provided checklist.
- questions should be 0–5 remaining clarifying questions about the project.
- Do NOT return proposalLatex. Do NOT reproduce any LaTeX.`;

const EVAL_REPORT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    evaluationReport: { type: 'STRING' },
    complianceMatrix: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          requirement: { type: 'STRING' },
          status: { type: 'STRING', enum: ['Covered', 'Needs work'] },
          evidence: { type: 'STRING' },
          fix: { type: 'STRING' }
        },
        required: ['requirement', 'status', 'evidence', 'fix']
      }
    },
    questions: { type: 'ARRAY', items: { type: 'STRING' } }
  },
  required: ['evaluationReport', 'complianceMatrix', 'questions']
};

export async function generateEvalReport(payload) {
  const project = normalizePayload(payload.project || payload);
  const proposalLatex = clean(payload.proposalLatex) || '';
  const checklist = extractChecklist(project.requirements || DEFAULT_REQUIREMENTS);
  log('generateEvalReport', `title="${project.title}" | latex=${proposalLatex.length} chars`);

  const promptPayload = {
    project: {
      title: project.title,
      topic: project.topic,
      problem: project.problem,
      method: project.method,
      timeline: project.timeline,
      evaluation: project.evaluation
    },
    proposalLatex: truncateForModel(proposalLatex, 8000),
    checklist
  };
  const parsed = await callLlmJson({
    task: 'eval-report',
    systemPrompt: EVAL_REPORT_SYSTEM_PROMPT,
    payload: promptPayload,
    temperature: 0.1,
    schema: EVAL_REPORT_SCHEMA,
    parse: (text) => {
      const obj = parseJsonObject(text);
      return obj && clean(obj.evaluationReport) ? obj : null;
    }
  });

  const matrix = Array.isArray(parsed.complianceMatrix)
    ? parsed.complianceMatrix.map((row) => ({
      requirement: clean(row.requirement),
      status: clean(row.status) || 'Needs work',
      evidence: clean(row.evidence),
      fix: clean(row.fix)
    }))
    : [];
  const questions = Array.isArray(parsed.questions) ? parsed.questions.map(clean).filter(Boolean).slice(0, 5) : [];
  return { evaluationReport: clean(parsed.evaluationReport), complianceMatrix: matrix, questions };
}

export async function critiqueProposal(payload) {
  log('critiqueProposal', `title="${payload.project?.title || payload.topic}"`);
  const project = normalizePayload(payload.project || payload);
  const checklist = extractChecklist(project.requirements || DEFAULT_REQUIREMENTS);
  const proposalLatex = clean(payload.proposalLatex);
  const evaluationReport = clean(payload.evaluationReport);
  const priorCritiques = Array.isArray(payload.priorCritiques) ? payload.priorCritiques : [];

  return critiqueWithApi({ project, checklist, proposalLatex, evaluationReport, priorCritiques });
}

export async function reviseProposalFromCritique(payload) {
  log('reviseProposalFromCritique', `${payload.selectedCritiques?.length || 0} critiques selected, userInstruction="${(payload.userInstruction || '').slice(0, 60)}"`);
  const project = normalizePayload(payload.project || payload);
  const selectedCritiques = Array.isArray(payload.selectedCritiques) ? payload.selectedCritiques : [];
  const userInstruction = clean(payload.userInstruction);

  return reviseWithApi({ project, selectedCritiques, userInstruction });
}

async function critiqueWithApi({ project, checklist, proposalLatex, evaluationReport, priorCritiques }) {

  const payload = {
    project,
    checklist,
    proposalLatex: truncateForModel(proposalLatex, 12000),
    evaluationReport: truncateForModel(evaluationReport, 6000),
    priorCritiqueCount: priorCritiques.length,
    requiredChecks: [
      'Is the question actually novel?',
      'Is the scope too broad?',
      'Is the method realistic?',
      'Is the evaluation convincing?',
      'Are there missing baselines?',
      'Are the expected contributions overstated?'
    ]
  };

  const content = await callModel({
    task: 'review-critique',
    systemPrompt: REVIEW_CRITIQUE_PROMPT,
    payload,
    temperature: 0.2
  });

  const parsed = parseJsonContent(content);
  const critiques = normalizeReviewCritiques(parsed.critiques);
  if (!critiques.length) {
    throw badResponse('The reviewer returned no critiques (the reply was empty or unreadable).', 'review-critique');
  }

  return {
    reviewSummary: clean(parsed.reviewSummary) || 'Reviewer identified risks and revision opportunities.',
    critiques,
    transcript: {
      prompt: payload,
      rawResponse: content
    }
  };
}

async function reviseWithApi({ project, selectedCritiques, userInstruction }) {

  const payload = {
    project,
    selectedCritiques,
    userInstruction
  };

  const content = await callModel({
    task: 'review-revise',
    systemPrompt: REVIEW_REVISE_PROMPT,
    payload,
    temperature: 0.2
  });

  const parsed = parseJsonContent(content);
  const revisedProject = mergeProject(project, normalizePayload(parsed.project || {}));
  const appliedChanges = Array.isArray(parsed.appliedChanges) ? parsed.appliedChanges.map(clean).filter(Boolean) : [];

  return {
    project: { ...revisedProject, literatureContext: project.literatureContext },
    appliedChanges: appliedChanges.length ? appliedChanges : ['Applied selected reviewer critiques.'],
    runMessage: 'Applied selected critique fixes to project state.',
    transcript: {
      prompt: payload,
      rawResponse: content
    }
  };
}

function normalizeReviewCritiques(critiques) {
  if (!Array.isArray(critiques)) {
    return [];
  }

  return critiques
    .map((item, index) => ({
      id: clean(item.id) || `critique-${index + 1}`,
      question: clean(item.question) || reviewQuestionFromDimension(item.dimension),
      title: clean(item.issue) || clean(item.title) || 'Reviewer concern',
      analysis: clean(item.analysis) || 'The reviewer found this part under-justified.',
      severity: clampNumber(item.severity, 1, 5, 3),
      targetField: normalizeRevisionField(item.targetField),
      suggestedFix: clean(item.suggestedFix) || 'Revise this section with a more concrete and testable claim.',
      dimension: clean(item.dimension) || 'rubric'
    }))
    .filter((item) => item.question || item.title)
    .sort((a, b) => Number(b.severity || 0) - Number(a.severity || 0));
}

function reviewQuestionFromDimension(value) {
  const dimension = clean(value).toLowerCase();
  if (dimension.includes('novel')) return 'Is the question actually novel?';
  if (dimension.includes('scope')) return 'Is the scope too broad?';
  if (dimension.includes('method')) return 'Is the method realistic given the timeline?';
  if (dimension.includes('evaluation')) return 'Is the evaluation convincing?';
  if (dimension.includes('baseline')) return 'Are there missing baselines?';
  if (dimension.includes('contribution')) return 'Are the expected contributions overstated?';
  if (dimension.includes('milestone')) return 'Are milestones concrete and time-bound?';
  if (dimension.includes('resource')) return 'Are compute and data requirements specified and accessible?';
  if (dimension.includes('assumption')) return 'Are core assumptions explicitly stated?';
  if (dimension.includes('goal')) return 'Is the goal specific and falsifiable?';
  if (dimension.includes('abstract')) return 'Does the abstract clearly summarise the gap and contribution?';
  if (dimension.includes('risk')) return 'Are the identified risks adequate and concretely mitigated?';
  if (dimension.includes('reference')) return 'Are prior-work claims backed by references?';
  if (dimension.includes('motivation')) return 'Is the motivation grounded in a concrete real-world problem?';
  return 'What is the strongest remaining weakness in this proposal?';
}

function normalizeRevisionField(field) {
  const value = clean(field).toLowerCase();
  const allowed = new Set(['abstract', 'title', 'problem', 'motivation', 'goal', 'method', 'milestones', 'timeline', 'evaluation', 'risks', 'resources', 'references', 'assumptions']);
  if (allowed.has(value)) return value;
  // map legacy / synonym values
  if (value === 'topic') return 'goal';
  if (value === 'assumptions') return 'references';
  return 'method';
}

function truncateForModel(value, max) {
  const text = clean(value);
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}...`;
}

function clampNumber(value, min, max, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(min, Math.min(max, Math.round(numeric)));
}

async function refineProjectWithApi(payload) {

  const content = await callModel({
    systemPrompt: QUESTION_SYSTEM_PROMPT,
    payload,
    temperature: 0.2
  });
  const parsed = parseJsonContent(content);
  const nextProject = mergeProject(payload.project, normalizePayload(parsed.project || {}));
  const fieldSuggestions = normalizeFieldSuggestions(parsed.fieldSuggestions, nextProject);
  const decisions = normalizeDecisions(parsed.decisions, nextProject);
  const questions = normalizeQuestions(parsed.questions, nextProject);

  if (payload.task === 'start' && !fieldSuggestions.length && !decisions.length) {
    throw badResponse('The AI model did not return any suggestions or decisions for this topic.', 'start');
  }

  return {
    project: nextProject,
    suggestedProject: nextProject,
    fieldSuggestions,
    decisions,
    questions,
    updates: Array.isArray(parsed.updates) ? parsed.updates.map(clean).filter(Boolean) : ['Updated project state.'],
    transcript: {
      prompt: payload,
      rawResponse: content
    }
  };
}

async function generateWithApi(project, checklist) {

  const litCtx = project.literatureContext || { selectedPapers: [], continuationIdeas: [], evidenceNotes: [] };

  const promptPayload = {
    roughInputs: {
      title: project.title,
      topic: project.topic,
      problem: project.problem,
      method: project.method,
      timeline: project.timeline,
      evaluation: project.evaluation,
      resources: project.resources,
      references: project.references
    },
    literatureContext: {
      selectedPapers: (litCtx.selectedPapers || []).slice(0, 10).map((p) => ({
        title: p.title,
        authors: p.authors,
        year: p.year,
        venue: p.venue,
        url: p.url,
        summary: p.summary || p.abstract
      })),
      continuationIdeas: (litCtx.continuationIdeas || []).slice(0, 5).map((idea) => ({
        title: idea.title,
        description: idea.description,
        possibleResearchQuestion: idea.possibleResearchQuestion || idea.researchQuestion,
        possibleMethod: idea.possibleMethod || '',
        basedOnPapers: idea.basedOnPapers || idea.supportingPaperKeys || []
      })),
      evidenceNotes: (litCtx.evidenceNotes || []).slice(0, 5)
    },
    checklist,
    instructions: 'The roughInputs fields are direction-setting notes. Expand them into a complete, specific, academically detailed research proposal about the stated research topic. Use your knowledge of the topic to add concrete methods, datasets, metrics, and prior work context. Do not copy the field values verbatim. The proposal must be about the research topic, not about any software tool.',
    outputContract: {
      proposalLatex: 'Complete compile-ready LaTeX source for proposal.tex — specific claims, real methods, concrete evaluation',
      complianceMatrix: 'Array of requirement coverage rows',
      evaluationReport: 'Plain text or Markdown self-evaluation',
      questions: 'Remaining clarifying questions'
    }
  };

  const content = await callModel({
    task: 'draft',
    systemPrompt: SYSTEM_PROMPT,
    payload: promptPayload,
    temperature: 0.2
  });
  const parsed = parseJsonContent(content);
  const result = coerceResult(parsed, project, checklist);
  if (!result.proposalLatex) {
    throw badResponse('The AI model did not return a usable LaTeX proposal.', 'draft');
  }

  return {
    ...result,
    transcript: { prompt: promptPayload, rawResponse: content }
  };
}

function buildQuestionObjects(project) {
  const questions = [];
  const add = (field, question, reason, priority = 'High') => {
    questions.push({
      id: `${field}-${questions.length + 1}`,
      field,
      question,
      reason,
      priority
    });
  };

  if (!isSpecific(project.problem, 80)) {
    add(
      'problem',
      'What concrete problem does this proposal solve, and who experiences it?',
      'The proposal needs a specific motivation and user or stakeholder.'
    );
  }

  if (!isSpecific(project.method, 80)) {
    add(
      'method',
      'What exact workflow or technical method will the project implement?',
      'The method should describe stages, inputs, outputs, and the API-backed loop.'
    );
  }

  if (!isSpecific(project.evaluation, 60)) {
    add(
      'evaluation',
      'What measurable checks will prove the revised proposal is better than the first draft?',
      'The evaluation plan needs concrete tests or metrics.'
    );
  }

  if (!isSpecific(project.timeline, 40)) {
    add(
      'timeline',
      'What research milestones and timeline estimates make this proposal credible?',
      'The proposal needs scoped milestones, feasibility evidence, and realistic risks.'
    );
  }

  if (!isSpecific(project.resources, 30)) {
    add(
      'resources',
      'What tools, APIs, files, or fallback mode will make this reproducible?',
      'The proposal needs implementation resources and API-key handling.',
      'Medium'
    );
  }

  if (!isSpecific(project.references, 30)) {
    add(
      'references',
      'What sources or assumptions should ground the claims?',
      'Unsupported claims should be marked as assumptions or tied to source notes.',
      'Medium'
    );
  }

  if (!questions.length) {
    add(
      'next-step',
      'The project state looks draftable. Should I generate the proposal now?',
      'No required missing field remains in the basic checker.',
      'Low'
    );
  }

  return questions.slice(0, 5);
}

function normalizeFieldSuggestions(suggestions, project) {
  const parsed = Array.isArray(suggestions)
    ? suggestions
      .map((item) => ({
        field: clean(item.field),
        label: clean(item.label) || labelForField(item.field),
        value: clean(item.value),
        confidence: clean(item.confidence) || 'Medium',
        reason: clean(item.reason) || 'Suggested by the model from the rough idea.'
      }))
      .filter((item) => item.field && item.value)
    : [];

  return parsed;
}

function normalizeDecisions(decisions, project) {
  const parsed = Array.isArray(decisions)
    ? decisions
      .map((decision, index) => ({
        id: clean(decision.id) || `decision-${index + 1}`,
        title: clean(decision.title) || 'Decision Needed',
        field: clean(decision.field) || 'problem',
        question: clean(decision.question) || 'Which option best fits the project?',
        options: Array.isArray(decision.options)
          ? decision.options
            .map((option) => ({
              label: clean(option.label),
              value: clean(option.value),
              rationale: clean(option.rationale)
            }))
            .filter((option) => option.label && option.value)
          : []
      }))
      .filter((decision) => decision.options.length)
    : [];

  return parsed;
}

function keepOnlyAcceptedStartFields(originalProject, suggestedProject) {
  return {
    ...EMPTY_PROJECT_FOR_SERVER,
    ...originalProject,
    title: suggestedProject.title || originalProject.title,
    topic: originalProject.topic || originalProject.title,
    requirements: originalProject.requirements || DEFAULT_REQUIREMENTS
  };
}

function labelForField(field) {
  const labels = {
    title: 'Project Title',
    problem: 'Problem Framing',
    method: 'Method',
    timeline: 'Research Milestones',
    evaluation: 'Evaluation Plan',
    resources: 'Resources',
    references: 'Sources / Assumptions'
  };

  return labels[clean(field)] || titleCase(field);
}

function summarizeProjectInput(project) {
  const fields = [
    ['Topic', project.title || project.topic],
    ['Problem', project.problem],
    ['Method', project.method],
    ['Timeline', project.timeline],
    ['Evaluation', project.evaluation],
    ['Resources', project.resources],
    ['References', project.references]
  ];
  const missing = buildQuestionObjects(project)
    .filter((question) => question.field !== 'next-step')
    .map((question) => question.reason);

  return {
    fields,
    missing,
    markdown: `# Intake Summary

${fields.map(([label, value]) => `- ${label}: ${clean(value) || 'Missing'}`).join('\n')}

## Missing or Weak Inputs
${missing.length ? missing.map((item) => `- ${item}`).join('\n') : '- None detected by the basic checker.'}
`
  };
}

function normalizeQuestions(questions, project) {
  const parsed = Array.isArray(questions)
    ? questions.map(normalizeQuestion).filter((question) => question.question)
    : [];

  return parsed.slice(0, 5);
}

function normalizeQuestion(question) {
  if (!question) return null;

  if (typeof question === 'string') {
    return {
      id: `question-${question.slice(0, 18)}`,
      field: 'method',
      question: clean(question),
      reason: 'The model requested this clarification.',
      priority: 'High'
    };
  }

  return {
    id: clean(question.id) || `${clean(question.field) || 'question'}-${clean(question.question).slice(0, 18)}`,
    field: clean(question.field) || 'method',
    question: clean(question.question),
    reason: clean(question.reason) || 'This detail will improve the proposal.',
    priority: clean(question.priority) || 'High'
  };
}

function mergeProject(current, incoming) {
  const next = { ...current };

  Object.entries(incoming).forEach(([key, value]) => {
    const cleaned = clean(value);
    if (cleaned) next[key] = cleaned;
  });

  return next;
}

function normalizePayload(payload) {
  return {
    topic: clean(payload.topic),
    title: clean(payload.title) || clean(payload.topic),
    problem: clean(payload.problem),
    method: clean(payload.method),
    timeline: clean(payload.timeline),
    evaluation: clean(payload.evaluation),
    resources: clean(payload.resources),
    references: clean(payload.references),
    requirements: clean(payload.requirements) || DEFAULT_REQUIREMENTS,
    literatureContext: normalizeLiteratureContext(payload.literatureContext)
  };
}

function normalizeLiteratureContext(ctx) {
  if (!ctx) return { selectedPapers: [], evidenceNotes: [], continuationIdeas: [], citationCandidates: [] };
  return {
    selectedPapers: Array.isArray(ctx.selectedPapers) ? ctx.selectedPapers : [],
    evidenceNotes: Array.isArray(ctx.evidenceNotes) ? ctx.evidenceNotes : [],
    continuationIdeas: Array.isArray(ctx.continuationIdeas) ? ctx.continuationIdeas : [],
    citationCandidates: Array.isArray(ctx.citationCandidates) ? ctx.citationCandidates : []
  };
}

function extractChecklist(requirements) {
  const items = clean(requirements)
    .split(/\n|;/)
    .map((line) => line.replace(/^[-*]\s*/, '').replace(/^\d+\.\s*/, '').trim())
    .filter((line) => line.length > 4)
    .filter((line) => !/^proposal must include:?$/i.test(line));

  return [...new Set(items.length ? items : DEFAULT_REQUIREMENTS.split('\n').slice(1).map((line) => line.replace(/^-\s*/, '')))];
}

function parseJsonContent(content) {
  const trimmed = clean(content);

  // 1. Try fenced code block first
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    try { return JSON.parse(fenced[1]); } catch { /* fall through */ }
    try { return JSON.parse(repairJsonString(fenced[1])); } catch { /* fall through */ }
  }

  // 2. Try the raw content directly
  try { return JSON.parse(trimmed); } catch (e2) {
    log('parseJsonContent', `step2 raw parse failed: ${e2.message}`);
  }

  // 3. Try to find the outermost {...} block (handles prose wrapping the JSON)
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try { return JSON.parse(trimmed.slice(start, end + 1)); } catch { /* fall through */ }
    // 3b. Repair unescaped backslashes and literal newlines inside strings
    try { return JSON.parse(repairJsonString(trimmed.slice(start, end + 1))); } catch (e3b) {
      log('parseJsonContent', `step3b repair failed: ${e3b.message}`);
    }
  }

  // 4. LaTeX escape fallback — the most common failure mode: the LLM embeds a LaTeX
  //    document inside JSON but doesn't escape backslashes/quotes, making JSON.parse fail.
  //    Extract the LaTeX document directly via regex, then try to parse the rest.
  const latexMatch = trimmed.match(/\\documentclass[\s\S]*?\\end\{document\}/i);
  if (latexMatch) {
    const extractedLatex = latexMatch[0];
    // Strip the LaTeX out and try to parse the remaining JSON fields
    const withoutLatex = trimmed.replace(latexMatch[0], '""');
    let extras = {};
    try {
      const partial = JSON.parse(withoutLatex.slice(withoutLatex.indexOf('{')));
      extras = partial;
    } catch { /* best effort */ }
    log('parseJsonContent', `JSON parse failed but recovered LaTeX (${extractedLatex.length} chars) via regex`);
    return {
      proposalLatex: extractedLatex,
      complianceMatrix: extras.complianceMatrix || [],
      evaluationReport: extras.evaluationReport || '# Evaluation Report\n\nRecovered LaTeX from malformed response. Compliance details unavailable.',
      questions: extras.questions || []
    };
  }

  // 5. If it looks like raw LaTeX with no JSON at all, salvage the LaTeX
  if (looksLikeLatex(trimmed)) {
    log('parseJsonContent', 'Response is raw LaTeX without JSON wrapper — salvaging');
    return {
      proposalLatex: trimmed,
      complianceMatrix: [],
      evaluationReport: '# Evaluation Report\n\nModel returned raw LaTeX without JSON wrapper. Regenerate or check model output format.',
      questions: []
    };
  }

  // 6. Best-effort salvage for malformed JSON where one field (commonly
  //    evaluationReport) includes unescaped quotes and breaks full parsing.
  const salvagedEval = extractMalformedField(trimmed, 'evaluationReport', ['complianceMatrix', 'questions']);
  const salvagedMatrix = extractMalformedArray(trimmed, 'complianceMatrix');
  const salvagedQuestions = extractMalformedArray(trimmed, 'questions');
  if (salvagedEval || salvagedMatrix || salvagedQuestions) {
    log('parseJsonContent', 'Recovered partial fields from malformed JSON response');
    return {
      proposalLatex: '',
      complianceMatrix: Array.isArray(salvagedMatrix) ? salvagedMatrix : [],
      evaluationReport: salvagedEval || '# Evaluation Report\n\nRecovered partial evaluation report from malformed model output.',
      questions: Array.isArray(salvagedQuestions) ? salvagedQuestions : []
    };
  }

  log('parseJsonContent', `Parse failed entirely. Raw response (first 500 chars): ${trimmed.slice(0, 500)}`);
  return {
    proposalLatex: '',
    complianceMatrix: [],
    evaluationReport: '# Evaluation Report\n\nThe model response could not be parsed. Try regenerating.',
    questions: []
  };
}

function coerceResult(result, project, checklist) {
  return {
    proposalLatex: extractProposalLatex(result, project),
    complianceMatrix: Array.isArray(result.complianceMatrix) && result.complianceMatrix.length
      ? result.complianceMatrix.map((row) => ({
        requirement: clean(row.requirement),
        status: clean(row.status) || 'Needs work',
        evidence: clean(row.evidence),
        fix: clean(row.fix)
      }))
      : [],
    evaluationReport: clean(result.evaluationReport) || '# Evaluation Report\n\nNo evaluation report returned.',
    questions: Array.isArray(result.questions) ? result.questions.map(clean).filter(Boolean).slice(0, 5) : []
  };
}

function extractProposalLatex(result, project) {
  const candidates = [
    result?.proposalLatex,
    result?.proposalTex,
    result?.latex,
    result?.tex
  ]
    .map(clean)
    .filter(Boolean);

  for (const candidate of candidates) {
    const unwrapped = unwrapLatexCandidate(candidate);
    if (looksLikeLatex(unwrapped)) {
      return unwrapped;
    }
  }

  return '';
}

function unwrapLatexCandidate(value) {
  let candidate = stripCodeFence(clean(value));

  for (let index = 0; index < 3; index += 1) {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('"')) break;

    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        candidate = stripCodeFence(parsed);
        continue;
      }

      const nested = parsed?.proposalLatex || parsed?.proposalTex || parsed?.latex || parsed?.tex;
      if (nested) {
        candidate = stripCodeFence(String(nested));
        continue;
      }

      break;
    } catch {
      const extracted = extractNestedLatexString(trimmed);
      if (extracted) {
        candidate = stripCodeFence(extracted);
        continue;
      }
      break;
    }
  }

  return candidate;
}

function stripCodeFence(value) {
  const trimmed = clean(value);
  const fenced = trimmed.match(/```(?:latex|tex)?\s*([\s\S]*?)```/i);
  return fenced?.[1]?.trim() || trimmed;
}

function isSpecific(value, length) {
  return clean(value).length >= length;
}

function clean(value) {
  return String(value || '').trim();
}

function looksLikeLatex(value) {
  return /^\\(?:documentclass\b|begin\{document\}|section\{)/.test(String(value || '').trim());
}

function extractNestedLatexString(value) {
  const match = String(value || '').match(/"proposalLatex"\s*:\s*"([\s\S]*?)"\s*,\s*"(?:complianceMatrix|evaluationReport|questions)"/);

  if (!match?.[1]) {
    return '';
  }

  return match[1]
    .replace(/\\n/g, '\n')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function extractMalformedField(value, field, nextKeys = []) {
  const source = String(value || '');
  const fieldPattern = new RegExp(`"${field}"\\s*:\\s*"`, 'i');
  const startMatch = source.match(fieldPattern);
  if (!startMatch || startMatch.index == null) return '';

  const valueStart = startMatch.index + startMatch[0].length;
  const nextKeyPattern = nextKeys.length
    ? new RegExp(`"(?:${nextKeys.join('|')})"\\s*:`, 'i')
    : null;

  let valueEnd = source.length;
  if (nextKeyPattern) {
    const tail = source.slice(valueStart);
    const nextMatch = tail.match(nextKeyPattern);
    if (nextMatch && nextMatch.index != null) {
      valueEnd = valueStart + nextMatch.index;
      const commaIndex = source.lastIndexOf(',', valueEnd);
      if (commaIndex >= valueStart) {
        valueEnd = commaIndex;
      }
    }
  }

  const raw = source.slice(valueStart, valueEnd).trim();
  if (!raw) return '';

  // Unwrap a trailing quote if one exists and decode common JSON escapes.
  const unwrapped = raw.endsWith('"') ? raw.slice(0, -1) : raw;
  return unwrapped
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .trim();
}

function extractMalformedArray(value, key) {
  const source = String(value || '');
  const keyPattern = new RegExp(`"${key}"\\s*:\\s*\\[`, 'i');
  const match = source.match(keyPattern);
  if (!match || match.index == null) return null;

  const arrayStart = source.indexOf('[', match.index);
  if (arrayStart === -1) return null;

  const arrayEnd = findBalancedArrayEnd(source, arrayStart);
  if (arrayEnd === -1) return null;

  const slice = source.slice(arrayStart, arrayEnd + 1);
  try {
    return JSON.parse(slice);
  } catch {
    try {
      return JSON.parse(repairJsonString(slice));
    } catch {
      return null;
    }
  }
}

function findBalancedArrayEnd(source, startIndex) {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIndex; i < source.length; i += 1) {
    const ch = source[i];

    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '[') {
      depth += 1;
      continue;
    }

    if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }

  return -1;
}

function escapeLatex(value) {
  return String(value || '')
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/&/g, '\\&')
    .replace(/%/g, '\\%')
    .replace(/\$/g, '\\$')
    .replace(/#/g, '\\#')
    .replace(/_/g, '\\_')
    .replace(/{/g, '\\{')
    .replace(/}/g, '\\}')
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}');
}

function titleCase(value) {
  return clean(value)
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`)
    .join(' ');
}
