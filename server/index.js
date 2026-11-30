import 'dotenv/config';
import cors from 'cors';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { retrieveLiterature } from './literatureRetriever.js';
import { proposalLatexToPdf } from './pdfExport.js';
import {
  answerAgentQuestion,
  critiqueProposal,
  generateEvalReport,
  generateProposal,
  patchProposal,
  reviseProposalFromCritique,
  startAgentSession
} from './proposalGenerator.js';
import { suggestContinuations } from './continuationSuggester.js';
import { reviewCitations } from './citationReviewer.js';
import { planFigures, generateFigure } from './figurePlanner.js';
import { getLlmConfig, getModelCooldowns, toHttpError } from './llm.js';

export const app = express();
const port = Number(process.env.PORT || 8787);

app.use(cors({ origin: process.env.CORS_ORIGIN || true }));
app.use(express.json({ limit: '1mb' }));

class ValidationError extends Error {}

function requireText(value, message) {
  if (!String(value || '').trim()) throw new ValidationError(message);
}

/**
 * Wrap a JSON endpoint. `step` is the user-facing name of the agent step, used
 * in error messages so the UI can say exactly where the workflow stopped.
 */
function route(path, step, handler) {
  app.post(path, async (request, response) => {
    try {
      response.json(await handler(request.body || {}));
    } catch (error) {
      if (error instanceof ValidationError) {
        response.status(400).json({ error: error.message, step, code: 'invalid_input', retryable: false });
        return;
      }
      const { status, body } = toHttpError(error, step);
      console.error(`[api] ${path} → ${status} ${body.code}: ${body.detail}`);
      response.status(status).json(body);
    }
  });
}

app.get('/api/health', (_request, response) => {
  const config = getLlmConfig();
  response.json({
    ok: config.ready,
    provider: config.provider,
    model: config.model || null,
    fallbackModel: config.fallbackModel || null,
    problems: config.problems,
    warnings: config.warnings,
    modelCooldowns: getModelCooldowns(),
    semanticScholarKey: Boolean(String(process.env.SEMANTIC_SCHOLAR_API_KEY || '').trim()),
    // Shown as a banner by the app. Set in simulation mode so fake output is never mistaken for real.
    notice: process.env.SIM_MODE === '1'
      ? `SIMULATION MODE: AI and literature results are fake (no tokens used). Control failures at http://127.0.0.1:${process.env.SIM_PORT || 8790}/control`
      : ''
  });
});

route('/api/agent/start', 'Extract', (payload) => {
  requireText(payload.topic, 'Topic is required.');
  return startAgentSession(payload);
});

route('/api/agent/answer', 'Integrate input', (payload) => {
  requireText(payload.answer, 'Answer is required.');
  return answerAgentQuestion(payload);
});

route('/api/proposal', 'Draft', (payload) => {
  requireText(payload.topic, 'Topic is required.');
  return generateProposal(payload);
});

route('/api/literature', 'Literature search', (payload) => {
  requireText(payload.topic, 'Topic is required.');
  return retrieveLiterature(payload);
});

route('/api/continuations', 'Continuation suggestions', (payload) => {
  requireText(payload.topic, 'Topic is required.');
  if (!Array.isArray(payload.papers) || !payload.papers.length) throw new ValidationError('papers is required.');
  return suggestContinuations(payload);
});

route('/api/eval-report', 'Evaluation report', (payload) => {
  requireText(payload.project?.topic || payload.project?.title || payload.topic, 'Project topic is required.');
  return generateEvalReport(payload);
});

route('/api/review/patch', 'Apply edits', (payload) => {
  requireText(payload.proposalLatex, 'proposalLatex is required.');
  if (!Array.isArray(payload.selectedCritiques) || (!payload.selectedCritiques.length && !String(payload.userInstruction || '').trim())) {
    throw new ValidationError('selectedCritiques or userInstruction is required.');
  }
  return patchProposal(payload);
});

route('/api/review/critique', 'Reviewer critique', (payload) => {
  requireText(payload?.project?.title || payload?.project?.topic || payload?.topic, 'Project topic or title is required.');
  return critiqueProposal(payload);
});

route('/api/review/revise', 'Reviewer revision', (payload) => {
  if (!payload.project) throw new ValidationError('project is required.');
  return reviseProposalFromCritique(payload);
});

route('/api/citations/review', 'Citation review', (payload) => {
  requireText(payload.proposalLatex, 'proposalLatex is required.');
  return reviewCitations(payload);
});

route('/api/figures/plan', 'Figure planning', (payload) => {
  requireText(payload.proposalLatex, 'proposalLatex is required.');
  return planFigures(payload);
});

route('/api/figures/generate', 'Figure generation', (payload) => {
  if (!payload.suggestion?.type) throw new ValidationError('suggestion.type is required.');
  return generateFigure(payload);
});

app.post('/api/export/pdf', async (request, response) => {
  try {
    const payload = request.body || {};
    const latex = String(payload.proposalLatex || '').trim();

    if (!latex) {
      response.status(400).json({ error: 'proposalLatex is required.', step: 'PDF export', code: 'invalid_input' });
      return;
    }

    const title = String(payload.title || 'proposal').trim();
    const pdf = await proposalLatexToPdf(latex, title);

    response.setHeader('Content-Type', 'application/pdf');
    response.setHeader('Content-Disposition', 'attachment; filename="proposal.pdf"');
    response.send(pdf);
  } catch (error) {
    response.status(500).json({
      error: 'PDF export failed.',
      step: 'PDF export',
      code: 'latex_error',
      detail: error instanceof Error ? error.message : String(error)
    });
  }
});

// Only start listening when run directly (node server/index.js); tests import `app`.
if (process.argv[1] === fileURLToPath(import.meta.url)) app.listen(port, () => {
  const config = getLlmConfig();
  console.log(`Proposal API listening on http://127.0.0.1:${port}`);
  if (config.ready) {
    console.log(`AI model: ${config.provider} / ${config.model}${config.fallbackModel ? ` (fallback: ${config.fallbackModel})` : ''}`);
  }
  config.warnings.forEach((warning) => console.warn(`⚠ ${warning}`));
  if (!config.ready) {
    console.warn(`⚠ AI model NOT configured: ${config.problems.join('; ')}. Agent steps will fail until .env is fixed.`);
  }
});
