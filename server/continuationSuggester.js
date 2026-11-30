// Continuation suggestions: reads the user's selected papers and proposes
// follow-up research directions grounded in what those papers say about their
// own limitations and future work.
//
// Two LLM steps:
//   1. extract limitations / future work / method / domain from each abstract
//   2. turn that evidence into 3–6 traceable continuation directions

import { assertLlmConfigured, callLlmJson, LlmError } from './llm.js';

function log(tag, msg) {
  console.log(`[continuations:${tag}] ${msg}`);
}

const EXTRACT_PROMPT = 'Extract structured evidence from title and abstract only. Focus on explicit author statements about limitations and future work. Do not infer claims not supported by metadata. Return strict JSON.';
const SUGGEST_PROMPT = 'Generate paper-based continuation suggestions from author-stated limitations and future work. Do not claim global novelty. Return strict JSON.';
const VALID_TYPES = new Set(['limitation', 'future_work', 'weakness', 'extension', 'application', 'evaluation']);

export async function suggestContinuations(payload = {}) {
  const topic = clean(payload.topic);
  const papers = normalizePapers(payload.papers || []).slice(0, 20);
  log('start', `topic="${topic}" | selectedPapers=${papers.length}`);

  if (!topic) throw new Error('Topic is required for continuation suggestions.');
  if (!papers.length) throw new Error('At least 1 selected paper is required for continuation suggestions.');
  assertLlmConfigured('continuations');

  const paperAnalyses = await extractPaperEvidence(topic, papers);
  log('start', `step 1/2 done → ${paperAnalyses.length} paper analyses`);

  const suggestions = await proposeContinuations(topic, paperAnalyses);
  log('start', `step 2/2 done → ${suggestions.length} suggestions`);

  return {
    topic,
    paperCount: papers.length,
    paperAnalyses,
    suggestions,
    runMessage: `Analyzed ${papers.length} selected paper(s) and produced ${suggestions.length} continuation suggestion(s).`
  };
}

async function extractPaperEvidence(topic, papers) {
  const result = await callLlmJson({
    task: 'continuations:extract-evidence',
    systemPrompt: EXTRACT_PROMPT,
    thinking: false,
    payload: {
      topic,
      papers: papers.map((paper) => ({
        paperKey: paperStableId(paper),
        title: paper.title,
        abstract: truncate(paper.abstract, 2200),
        venue: paper.venue,
        year: paper.year
      })),
      outputContract: {
        paperAnalyses: [
          {
            paperKey: 'same paperKey',
            title: 'paper title',
            mainProblem: 'main research problem from title+abstract',
            method: 'method used',
            datasetDomain: 'dataset/domain/population',
            evaluationMetrics: 'metrics reported',
            limitations: 'explicit limitations stated by the authors',
            futureWork: 'future work explicitly stated by the authors',
            extractionConfidence: 0
          }
        ]
      }
    }
  });

  const rows = (Array.isArray(result.paperAnalyses) ? result.paperAnalyses : [])
    .map((row) => ({
      paperKey: clean(row.paperKey),
      title: clean(row.title),
      mainProblem: clean(row.mainProblem),
      method: clean(row.method),
      datasetDomain: clean(row.datasetDomain),
      evaluationMetrics: clean(row.evaluationMetrics),
      limitations: clean(row.limitations),
      futureWork: clean(row.futureWork),
      extractionConfidence: clampNumber(row.extractionConfidence, 0, 100, 65)
    }))
    .filter((row) => row.paperKey || row.title);

  if (!rows.length) {
    throw new LlmError('The AI model did not extract any evidence from the selected papers.', {
      code: 'bad_response',
      task: 'continuations:extract-evidence',
      retryable: true
    });
  }
  return rows;
}

async function proposeContinuations(topic, paperAnalyses) {
  const result = await callLlmJson({
    task: 'continuations:suggest',
    systemPrompt: SUGGEST_PROMPT,
    payload: {
      topic,
      paperAnalyses: paperAnalyses.map((pa) => ({
        paperKey: pa.paperKey,
        title: pa.title,
        limitations: pa.limitations,
        futureWork: pa.futureWork,
        method: pa.method,
        datasetDomain: pa.datasetDomain,
        evaluationMetrics: pa.evaluationMetrics
      })),
      instructions: [
        'Generate continuation suggestions based ONLY on what these specific papers say.',
        'Look for: explicit author limitations, stated future work, narrow dataset/domain, weak evaluation, method gaps, missing applications.',
        'Do NOT claim these are globally novel. Use language like "the authors noted" or "this paper left open".',
        'Each suggestion must be traceable to evidence in the provided papers.',
        'Generate 3 to 6 suggestions across different types.'
      ],
      outputContract: {
        suggestions: [
          {
            id: 'short-kebab-id',
            title: 'Concise continuation title (under 12 words)',
            type: 'limitation | future_work | weakness | extension | application | evaluation',
            description: 'Specific continuation direction. Start with "The authors noted..." or "This paper left open..."',
            basedOnPapers: ['paper title'],
            possibleResearchQuestion: 'One concrete research question this continuation could answer',
            possibleMethod: 'Brief method sketch (1-2 sentences)',
            feasibility: 75
          }
        ]
      }
    }
  });

  const suggestions = (Array.isArray(result.suggestions) ? result.suggestions : [])
    .map(normalizeSuggestion)
    .filter((row) => row.title && row.description);

  if (!suggestions.length) {
    throw new LlmError('The AI model did not return any usable continuation suggestions.', {
      code: 'bad_response',
      task: 'continuations:suggest',
      retryable: true
    });
  }
  return suggestions;
}

function normalizeSuggestion(row, index) {
  const type = VALID_TYPES.has(clean(row.type)) ? clean(row.type) : 'limitation';
  return {
    id: clean(row.id) || `cont-${index + 1}`,
    title: clean(row.title),
    type,
    description: clean(row.description),
    basedOnPapers: Array.isArray(row.basedOnPapers) ? row.basedOnPapers.map(clean).filter(Boolean) : [],
    possibleResearchQuestion: clean(row.possibleResearchQuestion),
    possibleMethod: clean(row.possibleMethod),
    feasibility: clampNumber(row.feasibility, 0, 100, 65)
  };
}

function normalizePapers(papers) {
  return Array.isArray(papers)
    ? papers
      .map((paper) => ({
        paperId: clean(paper.paperId),
        doi: clean(paper.doi),
        title: clean(paper.title),
        abstract: truncate(clean(paper.abstract), 2800),
        venue: clean(paper.venue),
        year: paper.year || ''
      }))
      .filter((paper) => paper.title)
    : [];
}

function paperStableId(paper) {
  if (paper?.paperId) return `pid:${paper.paperId}`;
  if (paper?.doi) return `doi:${paper.doi}`;
  return `title:${clean(paper?.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
}

function truncate(value, max) {
  const text = clean(value);
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}...`;
}

function clampNumber(value, min, max, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(min, Math.min(max, Math.round(numeric)));
}

function clean(value) {
  return String(value || '').trim();
}
