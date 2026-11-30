import { callLlmJson } from './llm.js';

function log(tag, msg) {
  console.log(`[citations:${tag}] ${msg}`);
}

const SYSTEM_PROMPT = `You are an academic citation reviewer. Analyze a research proposal and classify every claim that needs a citation.

You receive:
- proposalLatex: the full LaTeX source
- citationBank: user-verified evidence entries, each with an id, citationKey, title, evidenceType, evidenceText, and supports array

For each important factual claim, classify it as one of:
- "supported"            — evidence in the citationBank directly backs this claim
- "needs_citation"       — a prior-work/empirical claim with no \\cite{} present nearby
- "unsupported"          — strong factual assertion, no supporting evidence in the bank at all
- "assumption"           — a reasonable assumption stated without evidence (acceptable)
- "hypothesis"           — a stated hypothesis of the proposed work (no citation needed)
- "proposed_contribution"— what this work will contribute (no citation needed)

Watch especially for phrases like "prior work shows", "studies have shown", "research demonstrates",
"it is well known", "existing literature indicates", "has been proven", "widely established" —
these are almost always "needs_citation" if no \\cite{...} appears nearby.

For "supported" claims, list the matching evidence IDs from citationBank.
For "needs_citation" / "unsupported", provide a suggestedRewrite rephrasing as assumption/hypothesis.

Return strict JSON (no markdown fences):
{
  "coverageScore": <0–100 integer>,
  "findings": [
    {
      "claim": "<exact short quote ≤150 chars from the proposal>",
      "classification": "supported|needs_citation|unsupported|assumption|hypothesis|proposed_contribution",
      "supportingEvidenceIds": ["<id>"],
      "explanation": "<one sentence>",
      "suggestedRewrite": "<only for needs_citation/unsupported>"
    }
  ]
}

Focus on the 12 most important findings. Prioritise flagging needs_citation/unsupported first.`;

export async function reviewCitations({ proposalLatex, citationBank }) {
  log('reviewCitations', `latex=${proposalLatex?.length ?? 0} chars | bank=${(citationBank || []).length} entries`);

  const bankSummary = (citationBank || []).map(e => ({
    id: e.id,
    citationKey: e.citationKey || '',
    title: e.title,
    evidenceType: e.evidenceType,
    evidenceText: e.evidenceText,
    supports: e.supports || []
  }));

  const latexSnippet = (proposalLatex || '').length > 7000
    ? proposalLatex.slice(0, 7000) + '\n...[truncated]'
    : proposalLatex;

  const result = await callLlmJson({
    task: 'citation-review',
    systemPrompt: SYSTEM_PROMPT,
    temperature: 0.1,
    payload: { proposalLatex: latexSnippet, citationBank: bankSummary }
  });

  log('reviewCitations', `done | score=${result.coverageScore} | findings=${result.findings?.length ?? 0}`);
  return {
    coverageScore: Number(result.coverageScore) || 0,
    findings: Array.isArray(result.findings) ? result.findings : []
  };
}
