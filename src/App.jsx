import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookMarked,
  BookOpen,
  Image,
  PenLine,
  CheckCircle2,
  ClipboardCheck,
  Download,
  FileText,
  ListChecks,
  Loader2,
  Menu,
  Play,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  UserCircle,
  X
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useAuth } from './context/useAuth.js';
import { db } from './firebase.js';
import { collection, doc, setDoc, getDoc, getDocs, deleteDoc, query, orderBy } from 'firebase/firestore';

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

const EMPTY_LITERATURE_CONTEXT = {
  selectedPapers: [],
  evidenceNotes: [],
  continuationIdeas: [],
  citationCandidates: []
};

const EMPTY_PROJECT = {
  title: '',
  topic: '',
  problem: '',
  method: '',
  timeline: '',
  evaluation: '',
  resources: '',
  references: '',
  requirements: DEFAULT_REQUIREMENTS,
  literatureContext: EMPTY_LITERATURE_CONTEXT,
  citationBank: [],
  figures: []
};

const EMPTY_EVIDENCE_DRAFT = { type: 'claim', text: '', supports: '', key: '' };

const PROJECT_FIELDS = [
  ['problem', 'Problem'],
  ['method', 'Method'],
  ['evaluation', 'Evaluation'],
  ['timeline', 'Timeline'],
  ['resources', 'Resources'],
  ['references', 'Sources']
];

const STAGES = [
  ['1', 'Extract', 'LLM turns the rough idea into structured proposal data'],
  ['2', 'Decide', 'You choose or edit candidate framings'],
  ['3', 'Assemble', 'Accepted fields become project state'],
  ['4', 'Draft', 'LLM writes proposal artifacts'],
  ['5', 'Review', 'Matrix and critique check weak spots']
];


const MEMORY_KEY = 'proposal-agent-final-project-memory-v1';
const SAVES_KEY = 'proposal-agent-saves-v1';
const MAX_SAVES = 50;
const EMPTY_LITERATURE = {
  topic: '',
  queriesEnhanced: false,
  warnings: [],
  queries: [],
  papers: [],
  sourceStats: { semanticScholar: 0, arxiv: 0 },
  dedupeStats: { raw: 0, unique: 0 }
};

const EMPTY_GAP_RESULT = {
  topic: '',
  paperCount: 0,
  paperAnalyses: [],
  explorationChecks: [],
  suggestions: [],
  runMessage: ''
};

const EMPTY_REVIEW_CYCLE = {
  rounds: [],
  selectedCritiqueIds: [],
  userInstruction: ''
};

function App() {
  const [topicInput, setTopicInput] = useState('');
  const [project, setProject] = useState(EMPTY_PROJECT);
  const [fieldSuggestions, setFieldSuggestions] = useState([]);
  const [decisions, setDecisions] = useState([]);
  const [questions, setQuestions] = useState([]);
  const [customNote, setCustomNote] = useState('');
  const [result, setResult] = useState(null);
  const [pdfUrl, setPdfUrl] = useState('');
  const [runLog, setRunLog] = useState([]);
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState('');
  const [serverProblem, setServerProblem] = useState('');
  const [activeTab, setActiveTab] = useState('evaluation');
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [decisionIndex, setDecisionIndex] = useState(0);
  const [memorySavedAt, setMemorySavedAt] = useState('');
  const [memoryReady, setMemoryReady] = useState(false);
  const [activeStage, setActiveStage] = useState(0);
  const [literature, setLiterature] = useState(EMPTY_LITERATURE);
  const [selectedPaperIds, setSelectedPaperIds] = useState([]);
  const [selectedPapersOpen, setSelectedPapersOpen] = useState(false);
  const [activeSelectedPaperId, setActiveSelectedPaperId] = useState('');
  const [gapStatus, setGapStatus] = useState('idle');
  const [gapResult, setGapResult] = useState(EMPTY_GAP_RESULT);
  const [selectedGapId, setSelectedGapId] = useState('');
  const [reviewStatus, setReviewStatus] = useState('idle');
  const [reviewCycle, setReviewCycle] = useState(EMPTY_REVIEW_CYCLE);
  const [patchResult, setPatchResult] = useState(null);
  const [enhanceQueriesWithAI, setEnhanceQueriesWithAI] = useState(false);

  const [citationReviewStatus, setCitationReviewStatus] = useState('idle');
  const [citationReview, setCitationReview] = useState(null);
  const [findingLinks, setFindingLinks] = useState({});
  const [adoptedFindings, setAdoptedFindings] = useState({});
  const [findingErrors, setFindingErrors] = useState({});
  const [evidenceDraft, setEvidenceDraft] = useState(EMPTY_EVIDENCE_DRAFT);

  const [figurePlanStatus, setFigurePlanStatus] = useState('idle');
  const [figureSuggestions, setFigureSuggestions] = useState([]);
  const [selectedSuggestionId, setSelectedSuggestionId] = useState(null);
  const [figureGenStatus, setFigureGenStatus] = useState('idle');
  const [generatedFigure, setGeneratedFigure] = useState(null);
  const figurePlanAbortRef = useRef(null);
  const figureGenAbortRef = useRef(null);

  const abortRef = useRef(null);
  const gapAbortRef = useRef(null);
  const reviewAbortRef = useRef(null);
  const evalReportAbortRef = useRef(null);
  const citationReviewAbortRef = useRef(null);
  const manualSaveRef = useRef(null);
  const [evalReportStatus, setEvalReportStatus] = useState('idle');
  const [latexEditorValue, setLatexEditorValue] = useState('');
  const [latexExportStatus, setLatexExportStatus] = useState('idle');

  const { user, loading: authLoading, login, logout, authError } = useAuth();
  const [savedFlash, setSavedFlash] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [savesOpen, setSavesOpen] = useState(false);
  const [saves, setSaves] = useState([]);
  const menuRef = useRef(null);

  const litCtx = (proj) => proj.literatureContext || EMPTY_LITERATURE_CONTEXT;

  const matrixStats = useMemo(() => {
    const rows = result?.complianceMatrix || [];
    const covered = rows.filter((row) => /^covered$/i.test(row.status)).length;
    return { covered, total: rows.length };
  }, [result]);

  const acceptedCount = PROJECT_FIELDS.filter(([field]) => Boolean(project[field])).length;
  const acceptedSuggestionCount = fieldSuggestions.filter((suggestion) =>
    suggestionIsAccepted(project[suggestion.field], suggestion.value)
  ).length;
  const currentSuggestion = fieldSuggestions[suggestionIndex] || null;
  const currentDecision = decisions[decisionIndex] || null;
  const currentQuestion = questions[0];
  const selectedPaperCount = selectedPaperIds.length;
  const allPapersSelected = literature.papers.length > 0 && selectedPaperCount === literature.papers.length;
  const hasStructuredData = Boolean(fieldSuggestions.length || decisions.length || acceptedCount || result || literature.papers.length);
  const hasDraftInputs = Boolean(acceptedCount || project.title);
  const hasDraftResult = Boolean(result);
  const maxUnlockedStage = hasDraftResult ? 4 : hasDraftInputs ? 3 : hasStructuredData ? 2 : 0;
  const visibleStageCount = Math.min(STAGES.length, maxUnlockedStage + 2);
  const selectedPapers = useMemo(() => {
    const idSet = new Set(selectedPaperIds);

    return (literature.papers || [])
      .filter((paper) => idSet.has(paperStableId(paper)))
      .sort((a, b) => Number(b.relevanceScore || 0) - Number(a.relevanceScore || 0));
  }, [literature.papers, selectedPaperIds]);
  const activeSelectedPaper = selectedPapers.find((paper) => paperStableId(paper) === activeSelectedPaperId) || selectedPapers[0] || null;
  const activeGap = (gapResult.suggestions || []).find((gap) => gap.id === selectedGapId) || null;
  const selectedSuggestion = figureSuggestions.find(s => s.id === selectedSuggestionId) || null;
  const latestReviewRound = reviewCycle.rounds[reviewCycle.rounds.length - 1] || null;
  const selectedCritiques = (latestReviewRound?.critiques || []).filter((critique) => reviewCycle.selectedCritiqueIds.includes(critique.id));

  useEffect(() => {
    loadSavedMemory({ silent: true });
    setMemoryReady(true);
  }, []);

  // Check once on load that the API is up and the AI model is configured, so a
  // broken setup is visible before the user starts a long step.
  useEffect(() => {
    fetch('/api/health')
      .then((response) => response.json())
      .then((health) => {
        if (!health.ok) setServerProblem(`AI model is not configured on the server: ${(health.problems || []).join('; ')}. Agent steps will fail until .env is fixed.`);
        else if (health.notice) setServerProblem(health.notice);
      })
      .catch(() => setServerProblem('Cannot reach the API server. Start it with npm run dev.'));
  }, []);

  // Clear all workspace state on logout (not on initial mount while auth is still loading).
  useEffect(() => {
    if (authLoading || user !== null) return;
    setTopicInput('');
    setProject(EMPTY_PROJECT);
    setFieldSuggestions([]);
    setDecisions([]);
    setQuestions([]);
    setCustomNote('');
    setResult(null);
    setPdfUrl('');
    setRunLog([]);
    setStatus('idle');
    setError('');
    setActiveTab('evaluation');
    setSuggestionIndex(0);
    setDecisionIndex(0);
    setMemorySavedAt('');
    setLiterature(EMPTY_LITERATURE);
    setSelectedPaperIds([]);
    setGapResult(EMPTY_GAP_RESULT);
    setSelectedGapId('');
    setReviewCycle(EMPTY_REVIEW_CYCLE);
    setPatchResult(null);
    setCitationReview(null);
    setFindingLinks({});
    setAdoptedFindings({});
    setFindingErrors({});
    setLatexEditorValue('');
    setSaves([]);
    setSavesOpen(false);
    setFigureSuggestions([]);
    setSelectedSuggestionId(null);
    setGeneratedFigure(null);
    localStorage.removeItem(SAVES_KEY);
    localStorage.removeItem(MEMORY_KEY);
  }, [user, authLoading]);

  // When a user logs in, load their latest workspace from Firestore (overrides localStorage).
  useEffect(() => {
    if (!user?.uid) return;
    (async () => {
      try {
        const memSnap = await getDoc(doc(db, 'users', user.uid, 'memory', 'current'));
        if (memSnap.exists()) {
          const { snapshot } = memSnap.data();
          await applySnapshot(snapshot);
          setMemorySavedAt(snapshot?.savedAt || '');
        }
      } catch (err) {
        console.error('[firestore] load memory error:', err);
      }
    })();
  }, [user?.uid]);


  useEffect(() => {
    return () => {
      if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    };
  }, [pdfUrl]);

  useEffect(() => {
    setEvidenceDraft(EMPTY_EVIDENCE_DRAFT);
  }, [activeSelectedPaperId]);

  useEffect(() => {
    if (!selectedPapers.length) {
      setSelectedPapersOpen(false);
      setActiveSelectedPaperId('');
      return;
    }

    if (!selectedPapers.some((paper) => paperStableId(paper) === activeSelectedPaperId)) {
      setActiveSelectedPaperId(paperStableId(selectedPapers[0]));
    }
  }, [selectedPapers, activeSelectedPaperId]);

  useEffect(() => {
    if (activeStage > maxUnlockedStage) {
      setActiveStage(maxUnlockedStage);
    }
  }, [activeStage, maxUnlockedStage]);

  useEffect(() => {
    if (!menuOpen) return;
    function handleOutsideClick(e) {
      if (menuRef.current && !menuRef.current.contains(e.target)) setMenuOpen(false);
    }
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [menuOpen]);

  useEffect(() => {
    function handleKeyDown(e) {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault();
        manualSaveRef.current?.();
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Sync editor when a new proposal is generated (but not while user is editing)
  useEffect(() => {
    if (result?.proposalLatex) {
      setLatexEditorValue(result.proposalLatex);
    }
  }, [result?.proposalLatex]);


  useEffect(() => {
    if (!memoryReady) return;

    if (!topicInput && !fieldSuggestions.length && !decisions.length && !result && !literature.papers.length && !selectedPaperIds.length) {
      return;
    }

    saveMemory({ silent: true });
  }, [
    memoryReady,
    topicInput,
    project,
    fieldSuggestions,
    decisions,
    questions,
    result,
    literature,
    selectedPaperIds,
    gapResult,
    reviewCycle,
    runLog,
    activeTab,
    suggestionIndex,
    decisionIndex,
    activeStage
  ]);

  async function startAgent() {
    return startAgentForTopic(topicInput);
  }

  async function startSampleAgent() {
    const sampleTopic = 'Cross-cultural generalization of music emotion recognition models';
    setTopicInput(sampleTopic);
    return startAgentForTopic(sampleTopic);
  }

  async function startAgentForTopic(nextTopic) {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setStatus('starting');
    setError('');
    clearArtifacts();

    try {
      const data = await postJson('/api/agent/start', {
        topic: nextTopic,
        requirements: DEFAULT_REQUIREMENTS
      }, controller.signal);

      setProject({ ...EMPTY_PROJECT, ...data.project });
      setFieldSuggestions(data.fieldSuggestions || []);
      setDecisions(data.decisions || []);
      setQuestions(data.questions || []);
      setSuggestionIndex(0);
      setDecisionIndex(0);
      setRunLog([
        logEntry('Extract', data.runMessage || 'LLM prepared structured suggestions.'),
        logEntry('Decide', `Review ${(data.fieldSuggestions || []).length} fields and ${(data.decisions || []).length} decision card(s).`)
      ]);

      const literatureData = await postJson('/api/literature', {
        topic: nextTopic,
        queryCount: 3,
        maxPerQuery: 12,
        topPapers: 36,
        enhanceWithAI: enhanceQueriesWithAI
      }, controller.signal);
      setLiterature({ ...EMPTY_LITERATURE, ...literatureData });
      setSelectedPaperIds([]);
      setGapResult(EMPTY_GAP_RESULT);
      setSelectedGapId('');
      setRunLog((current) => [
        ...current,
        logEntry('Explore', `Retrieved ${literatureData.papers?.length || 0} deduplicated papers from ${literatureData.queries?.length || 0} queries.`),
        ...(literatureData.warnings || []).map((warning) => logEntry('Warning', warning))
      ]);
      setActiveStage(1);
      setCustomNote('');
    } catch (requestError) {
      if (isAbortError(requestError)) {
        console.log('[LLM] Request cancelled by user: structure/start generation');
        setRunLog((current) => [...current, logEntry('Canceled', 'Generation stopped.')]);
        return;
      }
      setError(readError(requestError));
    } finally {
      setStatus('idle');
      abortRef.current = null;
    }
  }

  async function submitCustomNote() {
    const trimmed = customNote.trim();
    if (!trimmed) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setStatus('answering');
    setError('');

    const projectSnapshot = project;

    try {
      const data = await postJson('/api/agent/answer', {
        project,
        question: currentQuestion || {
          field: 'method',
          question: 'Integrate this user note into the project state.',
          reason: 'The user provided a custom refinement.',
          priority: 'Medium'
        },
        answer: trimmed,
        requirements: DEFAULT_REQUIREMENTS
      }, controller.signal);

      const merged = mergeProjectStates(projectSnapshot, data.project);
      const changedFields = computeChangedFields(projectSnapshot, merged);
      setProject(merged);
      setQuestions(data.questions || []);
      const updateMsg = changedFields.length > 0
        ? `Updated: ${changedFields.join(', ')}.`
        : 'No project fields were updated.';
      setRunLog((current) => [
        ...current,
        logEntry('Update', updateMsg)
      ]);
      setCustomNote('');
      clearArtifacts();
      setActiveStage(2);
    } catch (requestError) {
      if (isAbortError(requestError)) {
        console.log('[LLM] Request cancelled by user: LLM integrate (answer agent question)');
        setRunLog((current) => [...current, logEntry('Canceled', 'Integration stopped.')]);
        return;
      }
      setError(readError(requestError));
    } finally {
      setStatus('idle');
      abortRef.current = null;
    }
  }

  async function generateProposal() {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setStatus('drafting');
    setError('');

    try {
      const data = await postJson('/api/proposal', {
        ...project,
        topic: project.topic || project.title,
        literatureContext: litCtx(project),
        requirements: DEFAULT_REQUIREMENTS
      }, controller.signal);
      const nextPdfUrl = await exportPdfUrl(data.proposalLatex, project.title || 'proposal');

      setResult(data);
      updatePdfUrl(nextPdfUrl);
      setRunLog((current) => [
        ...current,
        logEntry('Draft', 'Generated proposal draft.'),
        logEntry('Review', `Coverage ${countCovered(data.complianceMatrix)}/${data.complianceMatrix?.length || 0}.`)
      ]);
      setActiveStage(3);
    } catch (requestError) {
      if (isAbortError(requestError)) {
        console.log('[LLM] Request cancelled by user: proposal draft generation');
        setRunLog((current) => [...current, logEntry('Canceled', 'Draft generation stopped.')]);
        return;
      }
      setError(readError(requestError));
    } finally {
      setStatus('idle');
      abortRef.current = null;
    }
  }

  function acceptSuggestion(suggestion) {
    mergeProjectField(suggestion.field, suggestion.value);
    advanceSuggestion();
    setRunLog((current) => [...current, logEntry('Accept', `Accepted ${suggestion.label || suggestion.field}.`)]);
  }

  function skipSuggestion() {
    if (!currentSuggestion) return;
    advanceSuggestion();
    setRunLog((current) => [...current, logEntry('Skip', `Skipped ${currentSuggestion.label || currentSuggestion.field}.`)]);
  }

  function advanceSuggestion() {
    setSuggestionIndex((current) => Math.min(current + 1, Math.max(fieldSuggestions.length - 1, 0)));
  }

  function chooseOption(decision, option) {
    mergeProjectField(decision.field, option.value);
    setDecisions((current) => {
      const next = current.filter((item) => item.id !== decision.id);
      setDecisionIndex((index) => Math.min(index, Math.max(next.length - 1, 0)));
      return next;
    });
    setRunLog((current) => [...current, logEntry('Decision', `Selected ${option.label} for ${decision.title}.`)]);
  }

  function skipDecision() {
    if (!currentDecision) return;
    advanceDecision();
    setRunLog((current) => [...current, logEntry('Skip', `Skipped ${currentDecision.title}.`)]);
  }

  function advanceDecision() {
    setDecisionIndex((current) => Math.min(current + 1, Math.max(decisions.length - 1, 0)));
  }

  function updateProjectField(field, value) {
    setProject((current) => ({
      ...current,
      [field]: value,
      topic: current.topic || current.title || topicInput
    }));
    clearArtifacts();
  }

  function mergeProjectField(field, value) {
    setProject((current) => ({
      ...current,
      [field]: mergeTextField(current[field], value),
      topic: current.topic || current.title || topicInput
    }));
    clearArtifacts();
  }

  function clearArtifacts() {
    setResult(null);
    updatePdfUrl('');
    setReviewCycle(EMPTY_REVIEW_CYCLE);
    setReviewStatus('idle');
    setPatchResult(null);
  }

  function updatePdfUrl(nextUrl) {
    setPdfUrl((currentUrl) => {
      if (currentUrl) URL.revokeObjectURL(currentUrl);
      return nextUrl;
    });
  }

  function reset() {
    setTopicInput('');
    setProject(EMPTY_PROJECT);
    setFieldSuggestions([]);
    setDecisions([]);
    setQuestions([]);
    setCustomNote('');
    clearArtifacts();
    setRunLog([]);
    setError('');
    setActiveTab('pdf');
    setSuggestionIndex(0);
    setDecisionIndex(0);
    setActiveStage(0);
    setLiterature(EMPTY_LITERATURE);
    setSelectedPaperIds([]);
    setGapStatus('idle');
    setGapResult(EMPTY_GAP_RESULT);
    setSelectedGapId('');
    setReviewStatus('idle');
    setReviewCycle(EMPTY_REVIEW_CYCLE);
    setPatchResult(null);
  }

  function cancelStatus() { abortRef.current?.abort(); }
  function cancelGap() { gapAbortRef.current?.abort(); }
  function cancelReview() { reviewAbortRef.current?.abort(); }
  function cancelEvalReport() { evalReportAbortRef.current?.abort(); }
  function cancelCitationReview() { citationReviewAbortRef.current?.abort(); }

  function addToBank() {
    if (!activeSelectedPaper || !evidenceDraft.text.trim()) return;
    const lastName = (activeSelectedPaper.authors?.[0] || '').split(' ').pop().toLowerCase() || 'unknown';
    const autoKey = `${lastName}${activeSelectedPaper.year || ''}`;
    const entry = {
      id: `ev-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      paperId: activeSelectedPaper.paperId || '',
      citationKey: evidenceDraft.key.trim() || autoKey,
      title: activeSelectedPaper.title || '',
      authors: activeSelectedPaper.authors || [],
      year: activeSelectedPaper.year || null,
      venue: activeSelectedPaper.venue || '',
      url: activeSelectedPaper.url || '',
      evidenceType: evidenceDraft.type,
      evidenceText: evidenceDraft.text.trim(),
      supports: evidenceDraft.supports.split(',').map(s => s.trim()).filter(Boolean),
      userVerified: true
    };
    setProject(current => ({
      ...current,
      citationBank: [...(current.citationBank || []), entry]
    }));
    setEvidenceDraft(EMPTY_EVIDENCE_DRAFT);
    setRunLog(current => [...current, logEntry('Citations', `Added evidence from: ${activeSelectedPaper.title?.slice(0, 50) || 'paper'}`)]);
  }

  function linkFinding(index, evidenceId) {
    setFindingLinks((current) => ({ ...current, [index]: evidenceId }));
  }

  function unlinkFinding(index) {
    setFindingLinks((current) => { const next = { ...current }; delete next[index]; return next; });
  }

  function setFindingError(index, msg) {
    setFindingErrors((current) => ({ ...current, [index]: msg }));
    setTimeout(() => setFindingErrors((current) => { const next = { ...current }; delete next[index]; return next; }), 3500);
  }

  function adoptSuggestion(finding, index) {
    const target = finding.resolvedSentence;
    const replacement = finding.suggestedRewrite;
    if (!replacement || !latexEditorValue) return;
    if (!target) {
      setFindingError(index, 'Re-run Citation Review to locate this sentence.');
      return;
    }

    const idx = latexEditorValue.indexOf(target);
    if (idx === -1) {
      setFindingError(index, "Sentence no longer in editor — edit manually.");
      return;
    }

    const updated = latexEditorValue.slice(0, idx) + replacement + latexEditorValue.slice(idx + target.length);
    setLatexEditorValue(updated);
    setResult((current) => ({ ...current, proposalLatex: updated }));
    setAdoptedFindings((current) => ({ ...current, [index]: 'rewrite' }));
    setRunLog((current) => [...current, logEntry('Citations', `Rephrased: "${target.slice(0, 60)}…"`)]);
  }

  function insertCite(finding, index) {
    const linkedId = findingLinks[index];
    const ev = (project.citationBank || []).find((e) => e.id === linkedId);
    if (!ev?.citationKey || !latexEditorValue) return;

    const target = finding.resolvedSentence;
    const citeStr = `~\\cite{${ev.citationKey}}`;
    if (!target) {
      setFindingError(index, 'Re-run Citation Review to locate this sentence.');
      return;
    }

    const idx = latexEditorValue.indexOf(target);
    if (idx === -1) {
      setFindingError(index, `Sentence no longer in editor — add \\cite{${ev.citationKey}} manually.`);
      return;
    }

    // Insert before trailing sentence punctuation so result is: ...claim~\cite{key}.
    const trailingPunct = target.search(/[.!?]\s*$/);
    const insertAt = idx + (trailingPunct !== -1 ? trailingPunct : target.length);
    const updated = latexEditorValue.slice(0, insertAt) + citeStr + latexEditorValue.slice(insertAt);
    setLatexEditorValue(updated);
    setResult((current) => ({ ...current, proposalLatex: updated }));
    setAdoptedFindings((current) => ({ ...current, [index]: 'cite' }));
    setRunLog((current) => [...current, logEntry('Citations', `Inserted \\cite{${ev.citationKey}}`)]);
  }

  async function runFigurePlanner() {
    if (!result?.proposalLatex) return;
    figurePlanAbortRef.current?.abort();
    const controller = new AbortController();
    figurePlanAbortRef.current = controller;
    setFigurePlanStatus('running');
    setFigureSuggestions([]);
    setSelectedSuggestionId(null);
    setGeneratedFigure(null);
    setError('');
    try {
      const data = await postJson('/api/figures/plan', {
        project,
        proposalLatex: result.proposalLatex,
        evaluationReport: result?.evaluationReport || '',
        reviewerCritiques: (latestReviewRound?.critiques || [])
      }, controller.signal);
      setFigureSuggestions(data.suggestions || []);
      setRunLog(c => [...c, logEntry('Figures', `${data.suggestions?.length ?? 0} figure suggestions generated`)]);
    } catch (err) {
      if (isAbortError(err)) return;
      setError(readError(err));
    } finally {
      setFigurePlanStatus('idle');
      figurePlanAbortRef.current = null;
    }
  }

  async function generateFigureLatex(suggestion) {
    figureGenAbortRef.current?.abort();
    const controller = new AbortController();
    figureGenAbortRef.current = controller;
    setFigureGenStatus('running');
    setGeneratedFigure(null);
    setError('');
    try {
      const data = await postJson('/api/figures/generate', {
        project,
        proposalLatex: result?.proposalLatex || '',
        suggestion
      }, controller.signal);
      const record = {
        id: suggestion.id,
        type: suggestion.type,
        title: suggestion.title,
        caption: data.caption,
        targetSection: data.targetSection,
        latex: data.figureLatex,
        inserted: false,
        createdAt: new Date().toISOString()
      };
      setGeneratedFigure({ ...data, figureId: suggestion.id });
      setProject(c => ({ ...c, figures: [...(c.figures || []).filter(f => f.id !== suggestion.id), record] }));
      setRunLog(c => [...c, logEntry('Figures', `Generated: "${suggestion.title}"`)]);
    } catch (err) {
      if (isAbortError(err)) return;
      setError(readError(err));
    } finally {
      setFigureGenStatus('idle');
      figureGenAbortRef.current = null;
    }
  }

  function insertFigure(generated) {
    let latex = latexEditorValue;

    // Ensure TikZ packages exist in preamble
    if (!latex.includes('\\usepackage{tikz}')) {
      const beginDoc = latex.indexOf('\\begin{document}');
      if (beginDoc !== -1) {
        latex = latex.slice(0, beginDoc) +
          '\\usepackage{tikz}\n\\usetikzlibrary{arrows.meta, positioning, shapes.geometric}\n' +
          latex.slice(beginDoc);
      }
    }

    // Find target section; insert figure before the NEXT section or \end{document}
    const sectionMatches = [...latex.matchAll(/\\section\{([^}]+)\}/g)];
    const targetIdx = sectionMatches.findIndex(m =>
      m[1].toLowerCase().includes((generated.targetSection || '').toLowerCase())
    );
    let insertPos;
    if (targetIdx !== -1 && sectionMatches[targetIdx + 1]) {
      insertPos = sectionMatches[targetIdx + 1].index;
    } else {
      insertPos = latex.lastIndexOf('\\end{document}');
      if (insertPos === -1) insertPos = latex.length;
    }

    const updated = latex.slice(0, insertPos) + '\n\n' + generated.figureLatex + '\n\n' + latex.slice(insertPos);
    setLatexEditorValue(updated);
    setResult(c => ({ ...c, proposalLatex: updated }));
    setProject(c => ({
      ...c,
      figures: (c.figures || []).map(f => f.id === generated.figureId ? { ...f, inserted: true } : f)
    }));
    setRunLog(c => [...c, logEntry('Figures', `Inserted figure into ${generated.targetSection} — click Update PDF`)]);
  }

  function removeFromBank(id) {
    if (!window.confirm('Remove this evidence entry from the citation bank?')) return;
    setProject(current => ({
      ...current,
      citationBank: (current.citationBank || []).filter(e => e.id !== id)
    }));
  }

  async function runCitationReview() {
    if (!result?.proposalLatex) return;
    citationReviewAbortRef.current?.abort();
    const controller = new AbortController();
    citationReviewAbortRef.current = controller;
    setCitationReviewStatus('running');
    setError('');
    try {
      const data = await postJson('/api/citations/review', {
        proposalLatex: result.proposalLatex,
        citationBank: project.citationBank || []
      }, controller.signal);
      const resolvedFindings = (data.findings || []).map(f => {
        const range = findClaimRange(f.claim, latexEditorValue);
        const resolvedSentence = range ? expandToSentence(latexEditorValue, range.start, range.end) : null;
        return { ...f, resolvedSentence };
      });
      setCitationReview({ ...data, findings: resolvedFindings });
      setFindingLinks({});
      setAdoptedFindings({});
      setFindingErrors({});
      setRunLog(current => [...current, logEntry('Citations', `Coverage score: ${data.coverageScore}% | ${data.findings?.length ?? 0} findings`)]);
    } catch (requestError) {
      if (isAbortError(requestError)) return;
      setError(readError(requestError));
    } finally {
      setCitationReviewStatus('idle');
      citationReviewAbortRef.current = null;
    }
  }

  function regenerateFullProposal() {
    if (!window.confirm('Regenerate the full proposal from project state?\n\nThis rewrites every section from scratch and may change unrelated content. Use targeted edits for small fixes.')) return;
    generateProposal();
  }

  async function applyLatexEdits() {
    const latex = latexEditorValue.trim();
    if (!latex) return;
    setLatexExportStatus('exporting');
    setError('');
    try {
      const newPdfUrl = await exportPdfUrl(latex, project.title || 'proposal');
      setResult((current) => ({ ...current, proposalLatex: latex }));
      updatePdfUrl(newPdfUrl);
      setActiveTab('pdf');
      setRunLog((current) => [...current, logEntry('LaTeX Edit', 'PDF updated from manual edits.')]);
    } catch (err) {
      setError(readError(err));
    } finally {
      setLatexExportStatus('idle');
    }
  }

  async function retryEvalReport() {
    if (!result?.proposalLatex) return;
    evalReportAbortRef.current?.abort();
    const controller = new AbortController();
    evalReportAbortRef.current = controller;
    setEvalReportStatus('loading');
    setError('');
    try {
      const data = await postJson('/api/eval-report', {
        project,
        proposalLatex: result.proposalLatex
      }, controller.signal);
      setResult((current) => ({
        ...current,
        evaluationReport: data.evaluationReport || current.evaluationReport,
        complianceMatrix: Array.isArray(data.complianceMatrix) && data.complianceMatrix.length
          ? data.complianceMatrix
          : current.complianceMatrix
      }));
      setRunLog((current) => [...current, logEntry('Eval Report', 'Evaluation report regenerated.')]);
    } catch (requestError) {
      if (isAbortError(requestError)) {
        console.log('[LLM] Request cancelled by user: eval report retry');
        setRunLog((current) => [...current, logEntry('Canceled', 'Eval report generation stopped.')]);
        return;
      }
      setError(readError(requestError));
    } finally {
      setEvalReportStatus('idle');
      evalReportAbortRef.current = null;
    }
  }

  function togglePaperSelection(paper) {
    const paperKey = paperStableId(paper);

    setSelectedPaperIds((current) => {
      const exists = current.includes(paperKey);
      const next = exists ? current.filter((id) => id !== paperKey) : [...current, paperKey];

      setProject((currentProject) => {
        const currentSelected = litCtx(currentProject).selectedPapers;
        const nextSelected = exists
          ? currentSelected.filter((p) => paperStableId(p) !== paperKey)
          : currentSelected.some((p) => paperStableId(p) === paperKey)
            ? currentSelected
            : [...currentSelected, curatedPaper(paper)];
        return { ...currentProject, literatureContext: { ...litCtx(currentProject), selectedPapers: nextSelected } };
      });

      setGapResult(EMPTY_GAP_RESULT);
      setSelectedGapId('');

      setRunLog((log) => [
        ...log,
        logEntry('Explore', `${exists ? 'Unselected' : 'Selected'} paper: ${paper.title}.`)
      ]);

      return next;
    });
  }

  function selectAllPapers() {
    const allIds = (literature.papers || []).map((paper) => paperStableId(paper));
    setSelectedPaperIds(allIds);
    setGapResult(EMPTY_GAP_RESULT);
    setSelectedGapId('');
    if (allIds.length) {
      setActiveSelectedPaperId(allIds[0]);
    }
    setProject((currentProject) => ({
      ...currentProject,
      literatureContext: { ...litCtx(currentProject), selectedPapers: (literature.papers || []).map(curatedPaper) }
    }));
    setRunLog((current) => [...current, logEntry('Explore', `Selected all ${allIds.length} papers.`)]);
  }

  function deselectAllPapers() {
    setSelectedPaperIds([]);
    setGapResult(EMPTY_GAP_RESULT);
    setSelectedGapId('');
    setProject((currentProject) => ({
      ...currentProject,
      literatureContext: { ...litCtx(currentProject), selectedPapers: [] }
    }));
    setRunLog((current) => [...current, logEntry('Explore', 'Cleared all selected papers.')]);
  }

  async function detectResearchGaps() {
    if (selectedPapers.length < 3) {
      setError('Select at least 3 papers first to get continuation suggestions.');
      return;
    }

    gapAbortRef.current?.abort();
    const controller = new AbortController();
    gapAbortRef.current = controller;

    setGapStatus('running');
    setError('');

    try {
      const data = await postJson('/api/continuations', {
        topic: topicInput || project.title || project.topic,
        papers: selectedPapers.map(curatedPaper)
      }, controller.signal);
      setGapResult({ ...EMPTY_GAP_RESULT, ...data });
      setSelectedGapId(data.suggestions?.[0]?.id || '');
      setRunLog((current) => [
        ...current,
        logEntry('Continuation', data.runMessage || `Found ${data.suggestions?.length || 0} continuation suggestions.`)
      ]);
    } catch (requestError) {
      if (isAbortError(requestError)) {
        console.log('[LLM] Request cancelled by user: continuation/gap suggestions');
        setRunLog((current) => [...current, logEntry('Canceled', 'Continuation suggestions stopped.')]);
        return;
      }
      setError(readError(requestError));
    } finally {
      setGapStatus('idle');
      gapAbortRef.current = null;
    }
  }

  function openSelectedPapersModal() {
    if (!selectedPapers.length) return;
    setSelectedPapersOpen(true);
    if (!activeSelectedPaperId) {
      setActiveSelectedPaperId(paperStableId(selectedPapers[0]));
    }
  }

  function closeSelectedPapersModal() {
    setSelectedPapersOpen(false);
  }

  function adoptGap(gap) {
    if (!gap) return;

    const basedOnTitles = (gap.basedOnPapers || gap.supportingPaperKeys || []).slice(0, 5).filter(Boolean);
    const methodAddition = gap.possibleMethod || `Investigate: "${gap.title}" using targeted methodology, baselines, and evaluation.`;

    setProject((current) => {
      const currentCtx = litCtx(current);
      const alreadyAdded = currentCtx.continuationIdeas.some((idea) => idea.id === gap.id);
      return {
        ...current,
        problem: mergeTextField(current.problem, gap.description || ''),
        method: mergeTextField(current.method, methodAddition),
        references: mergeArrayField(
          current.references ? current.references.split('\n').filter(Boolean) : [],
          basedOnTitles
        ).join('\n'),
        literatureContext: {
          ...currentCtx,
          continuationIdeas: alreadyAdded ? currentCtx.continuationIdeas : [...currentCtx.continuationIdeas, gap]
        }
      };
    });

    setSelectedGapId(gap.id);
    setRunLog((current) => [...current, logEntry('Continuation', `Added to proposal: ${gap.title}.`)]);
    setActiveStage(2);
  }

  function downloadLatex() {
    const proposal = result?.proposalLatex || '';
    const blob = new Blob([proposal], { type: 'text/x-tex;charset=utf-8' });
    const href = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.download = 'proposal.tex';
    anchor.click();
    URL.revokeObjectURL(href);
  }

  async function downloadPdf() {
    if (!result?.proposalLatex) return;

    setStatus('exporting');
    setError('');

    try {
      const href = pdfUrl || (await exportPdfUrl(result.proposalLatex, project.title || 'proposal'));
      const anchor = document.createElement('a');
      anchor.href = href;
      anchor.download = 'proposal.pdf';
      anchor.click();
      if (!pdfUrl) URL.revokeObjectURL(href);
      setRunLog((current) => [...current, logEntry('Export', 'Downloaded proposal.pdf.')]);
    } catch (requestError) {
      setError(readError(requestError));
    } finally {
      setStatus('idle');
    }
  }

  async function runReviewerCritique() {
    if (!result?.proposalLatex) {
      setError('Generate a proposal before running the reviewer critique cycle.');
      return;
    }

    reviewAbortRef.current?.abort();
    const controller = new AbortController();
    reviewAbortRef.current = controller;

    setReviewStatus('critiquing');
    setError('');
    setPatchResult(null);

    try {
      const previousCritiques = reviewCycle.rounds.flatMap((round) => round.critiques || []);
      const data = await postJson('/api/review/critique', {
        project,
        proposalLatex: result.proposalLatex,
        evaluationReport: result.evaluationReport,
        priorCritiques: previousCritiques
      }, controller.signal);

      const critiques = Array.isArray(data.critiques) ? data.critiques : [];
      const round = {
        id: `review-round-${Date.now()}`,
        summary: data.reviewSummary || 'Reviewer completed one critique pass.',
        critiques
      };

      setReviewCycle((current) => ({
        ...current,
        rounds: [...current.rounds, round],
        selectedCritiqueIds: []
      }));
      setRunLog((current) => [
        ...current,
        logEntry('Review', `Reviewer produced ${critiques.length} critique item(s).`)
      ]);
      setActiveTab('evaluation');
    } catch (requestError) {
      if (isAbortError(requestError)) {
        console.log('[LLM] Request cancelled by user: reviewer critique');
        setRunLog((current) => [...current, logEntry('Canceled', 'Reviewer critique stopped.')]);
        return;
      }
      setError(readError(requestError));
    } finally {
      setReviewStatus('idle');
      reviewAbortRef.current = null;
    }
  }

  function toggleCritiqueSelection(critiqueId) {
    setReviewCycle((current) => {
      const exists = current.selectedCritiqueIds.includes(critiqueId);
      return {
        ...current,
        selectedCritiqueIds: exists
          ? current.selectedCritiqueIds.filter((id) => id !== critiqueId)
          : [...current.selectedCritiqueIds, critiqueId]
      };
    });
  }

  async function applyReviewChanges() {
    if (!selectedCritiques.length && !reviewCycle.userInstruction.trim()) {
      setError('Select at least one critique or add revision instructions before applying changes.');
      return;
    }
    if (!result?.proposalLatex) {
      setError('Generate a proposal before applying review changes.');
      return;
    }

    reviewAbortRef.current?.abort();
    const controller = new AbortController();
    reviewAbortRef.current = controller;

    setReviewStatus('revising');
    setError('');

    try {
      const patch = await postJson('/api/review/patch', {
        project,
        proposalLatex: result.proposalLatex,
        selectedCritiques,
        userInstruction: reviewCycle.userInstruction
      }, controller.signal);

      const nextPdfUrl = await exportPdfUrl(patch.proposalLatex, project.title || 'proposal');

      // Persist patched LaTeX to localStorage immediately — before React re-renders — so a
      // reload between here and the auto-save useEffect doesn't lose the change.
      try {
        const raw = localStorage.getItem(MEMORY_KEY);
        if (raw) {
          const snap = JSON.parse(raw);
          if (snap.result) snap.result.proposalLatex = patch.proposalLatex;
          else snap.result = { proposalLatex: patch.proposalLatex };
          snap.savedAt = new Date().toISOString();
          localStorage.setItem(MEMORY_KEY, JSON.stringify(snap));
        }
      } catch { /* non-fatal */ }

      // Atomic: only update state after both succeed
      setResult((current) => ({ ...current, proposalLatex: patch.proposalLatex }));
      updatePdfUrl(nextPdfUrl);
      setReviewCycle((current) => ({ ...current, userInstruction: '' }));
      setPatchResult({ patchedSections: patch.patchedSections || [], summary: patch.summary, warnings: patch.warnings || [] });
      setRunLog((current) => [...current, logEntry('Patch', patch.summary || 'Applied targeted section edits.')]);
      setActiveStage(3);
    } catch (requestError) {
      if (isAbortError(requestError)) {
        console.log('[LLM] Request cancelled by user: review patch');
        setRunLog((current) => [...current, logEntry('Canceled', 'Review patch stopped.')]);
        return;
      }
      setError(readError(requestError));
    } finally {
      setReviewStatus('idle');
      reviewAbortRef.current = null;
    }
  }

  function buildSnapshot() {
    return {
      savedAt: new Date().toISOString(),
      topicInput,
      project,
      fieldSuggestions,
      decisions,
      questions,
      result: compactResult(result),
      literature,
      selectedPaperIds,
      gapResult,
      selectedGapId,
      reviewCycle,
      patchResult,
      citationReview,
      findingLinks,
      adoptedFindings,
      runLog,
      activeTab,
      suggestionIndex,
      decisionIndex,
      activeStage,
      enhanceQueriesWithAI
    };
  }

  function saveMemory({ silent = false } = {}) {
    const snapshot = buildSnapshot();
    localStorage.setItem(MEMORY_KEY, JSON.stringify(snapshot));
    setMemorySavedAt(snapshot.savedAt);

    if (!silent) {
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 2000);
      setRunLog((current) => [...current, logEntry('Memory', 'Saved workspace memory.')]);
    }
  }

  async function applySnapshot(snapshot) {
    setTopicInput(snapshot.topicInput || '');
    setProject({ ...EMPTY_PROJECT, ...(snapshot.project || {}) });
    setFieldSuggestions(Array.isArray(snapshot.fieldSuggestions) ? snapshot.fieldSuggestions : []);
    setDecisions(Array.isArray(snapshot.decisions) ? snapshot.decisions : []);
    setQuestions(Array.isArray(snapshot.questions) ? snapshot.questions : []);
    setResult(snapshot.result || null);
    setLiterature({ ...EMPTY_LITERATURE, ...(snapshot.literature || {}) });
    setSelectedPaperIds(Array.isArray(snapshot.selectedPaperIds) ? snapshot.selectedPaperIds : []);
    setGapResult({ ...EMPTY_GAP_RESULT, ...(snapshot.gapResult || {}) });
    setSelectedGapId(snapshot.selectedGapId || '');
    setReviewCycle({ ...EMPTY_REVIEW_CYCLE, ...(snapshot.reviewCycle || {}) });
    setPatchResult(snapshot.patchResult || null);
    setCitationReview(snapshot.citationReview || null);
    setFindingLinks(snapshot.findingLinks || {});
    setAdoptedFindings(snapshot.adoptedFindings || {});
    setRunLog(Array.isArray(snapshot.runLog) ? snapshot.runLog : []);
    setActiveTab(['evaluation', 'matrix', 'refine', 'citations', 'figures'].includes(snapshot.activeTab) ? snapshot.activeTab : 'evaluation');
    setSuggestionIndex(Number(snapshot.suggestionIndex || 0));
    setDecisionIndex(Number(snapshot.decisionIndex || 0));
    setActiveStage(Number.isFinite(Number(snapshot.activeStage)) ? Number(snapshot.activeStage) : 0);
    setEnhanceQueriesWithAI(Boolean(snapshot.enhanceQueriesWithAI));
    setMemorySavedAt(snapshot.savedAt || '');
    setError('');

    if (snapshot.result?.proposalLatex) {
      try {
        updatePdfUrl(await exportPdfUrl(snapshot.result.proposalLatex, snapshot.project?.title || 'proposal'));
      } catch {
        updatePdfUrl('');
      }
    } else {
      updatePdfUrl('');
    }
  }

  async function loadSavedMemory({ silent = false } = {}) {
    const raw = localStorage.getItem(MEMORY_KEY);
    if (!raw) {
      if (!silent) setError('No saved memory found.');
      return;
    }
    try {
      await applySnapshot(JSON.parse(raw));
      if (!silent) {
        setRunLog((current) => [...current, logEntry('Memory', 'Reloaded saved workspace memory.')]);
      }
    } catch {
      setError('Saved memory is unreadable. Clear it and save again.');
    }
  }


  function readSavesFromStorage() {
    try { return JSON.parse(localStorage.getItem(SAVES_KEY) || '[]'); } catch { return []; }
  }

  async function manualSave() {
    const snapshot = buildSnapshot();
    const id = Date.now();
    const entry = { id, savedAt: snapshot.savedAt, proposalTitle: project.title || '', snapshot };
    const existing = readSavesFromStorage();
    const updated = [entry, ...existing].slice(0, MAX_SAVES);
    localStorage.setItem(SAVES_KEY, JSON.stringify(updated));
    localStorage.setItem(MEMORY_KEY, JSON.stringify(snapshot));
    setMemorySavedAt(snapshot.savedAt);
    setSavedFlash(true);
    setTimeout(() => setSavedFlash(false), 2000);
    setMenuOpen(false);
    setRunLog((current) => [...current, logEntry('Save', `Version #${updated.length} saved${entry.proposalTitle ? ` — ${entry.proposalTitle}` : ''}.`)]);
    if (user?.uid) {
      try {
        // JSON round-trip strips undefined values which Firestore rejects
        const toFs = (obj) => JSON.parse(JSON.stringify(obj));
        await setDoc(doc(db, 'users', user.uid, 'saves', String(id)), toFs(entry));
        await setDoc(doc(db, 'users', user.uid, 'memory', 'current'), { snapshot: toFs(snapshot) });
      } catch (err) {
        console.error('[firestore] save error:', err);
        setError('Save stored locally only — Firestore write failed. Check Firebase rules.');
      }
    }
  }
  // Keep ref in sync so the keyboard shortcut always calls the latest version
  manualSaveRef.current = manualSave;

  async function openSavesPicker() {
    setMenuOpen(false);
    setSaves([]);
    setSavesOpen(true);
    if (user?.uid) {
      try {
        const snap = await getDocs(query(collection(db, 'users', user.uid, 'saves'), orderBy('savedAt', 'desc')));
        const fsSaves = snap.docs.map(d => d.data());
        // Fall back to localStorage if Firestore has nothing (e.g. rules not yet configured)
        setSaves(fsSaves.length > 0 ? fsSaves : readSavesFromStorage());
      } catch (err) {
        console.error('[firestore] load saves error:', err);
        setSaves(readSavesFromStorage());
      }
    } else {
      setSaves(readSavesFromStorage());
    }
  }

  async function restoreSave(entry) {
    await applySnapshot(entry.snapshot);
    localStorage.setItem(MEMORY_KEY, JSON.stringify(entry.snapshot));
    setMemorySavedAt(entry.savedAt);
    setSavesOpen(false);
    setRunLog((current) => [...current, logEntry('Restore', `Restored${entry.proposalTitle ? ` — ${entry.proposalTitle}` : ''}`)]);
    if (user?.uid) {
      try {
        await setDoc(doc(db, 'users', user.uid, 'memory', 'current'), { snapshot: entry.snapshot });
      } catch (err) { console.error('[firestore] restore write error:', err); }
    }
  }

  async function deleteSave(id) {
    if (!window.confirm('Delete this save?\n\nThis cannot be undone.')) return;
    const updated = saves.filter((s) => s.id !== id);
    localStorage.setItem(SAVES_KEY, JSON.stringify(updated));
    setSaves(updated);
    if (user?.uid) {
      try {
        await deleteDoc(doc(db, 'users', user.uid, 'saves', String(id)));
      } catch (err) { console.error('[firestore] delete error:', err); }
    }
  }

  async function clearAllSaves() {
    if (!window.confirm('Clear all saves?\n\nThis permanently deletes every saved version and cannot be undone.')) return;
    localStorage.removeItem(SAVES_KEY);
    localStorage.removeItem(MEMORY_KEY);
    setMemorySavedAt('');
    setSaves([]);
    setMenuOpen(false);
    setRunLog((current) => [...current, logEntry('Clear', 'All saves cleared.')]);
    if (user?.uid) {
      try {
        const snap = await getDocs(collection(db, 'users', user.uid, 'saves'));
        await Promise.all(snap.docs.map(d => deleteDoc(d.ref)));
        await deleteDoc(doc(db, 'users', user.uid, 'memory', 'current'));
      } catch (err) { console.error('[firestore] clear error:', err); }
    }
  }

  if (authLoading) {
    return (
      <div className="auth-init-screen">
        <Loader2 size={28} className="spin" />
        <span>Loading…</span>
      </div>
    );
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        {/* Hamburger — top left */}
        <div className="topbar-left" ref={menuRef}>
          <button
            className="hamburger-btn"
            type="button"
            onClick={() => setMenuOpen((o) => !o)}
            aria-label="Menu"
          >
            <Menu size={22} />
            {savedFlash && <span className="hamburger-saved-badge">✓</span>}
          </button>

          {menuOpen && (
            <div className="hamburger-dropdown">
              <span className="hamburger-timestamp">
                {memorySavedAt ? `Auto-saved ${formatSavedAt(memorySavedAt)}` : 'Not yet saved'}
              </span>
              <button className="hm-item" type="button" onClick={manualSave}>
                Save
              </button>
              <button className="hm-item" type="button" onClick={openSavesPicker}>
                Load version…
              </button>
              <button className="hm-item danger" type="button" onClick={clearAllSaves}>
                Clear all saves
              </button>
            </div>
          )}
        </div>

        {/* Title — center */}
        <div className="topbar-center">
          <h1>Research Proposal Agent</h1>
          <span className="status-pill">
            <Sparkles size={16} aria-hidden="true" />
            {status !== 'idle' ? status : result ? 'draft ready' : fieldSuggestions.length ? 'structuring' : 'ready'}
          </span>
        </div>

        {/* Auth — top right */}
        <div className="topbar-right">
          {user ? (
            <div className="nav-auth-user">
              <div className="nav-auth-info">
                <span className="nav-user-name">{user.displayName}</span>
                <span className="nav-user-email">{user.email}</span>
              </div>
              <button className="nav-avatar-btn" type="button" onClick={() => { if (window.confirm('Sign out?')) logout(); }} title="Sign out">
                {user.photoURL
                  ? <img src={user.photoURL} alt={user.displayName} className="nav-avatar" referrerPolicy="no-referrer" />
                  : <UserCircle size={36} strokeWidth={1.5} />}
              </button>
            </div>
          ) : (
            <div className="nav-signin-wrap">
              <button className="nav-signin-btn" type="button" onClick={login} title="Sign in with Google">
                <UserCircle size={30} strokeWidth={1.5} />
                <span>Sign in</span>
              </button>
              {authError && <span className="nav-auth-error" title={authError}>!</span>}
            </div>
          )}
        </div>
      </header>

      {/* Saves picker overlay */}
      {savesOpen && (
        <div className="saves-overlay" onClick={() => setSavesOpen(false)}>
          <div className="saves-modal" onClick={(e) => e.stopPropagation()}>
            <div className="saves-modal-head">
              <h3>Load Version</h3>
              <button className="icon-btn" type="button" onClick={() => setSavesOpen(false)}>
                <X size={18} />
              </button>
            </div>
            {saves.length === 0 ? (
              <p className="saves-empty">No saves yet. Use the menu to save a version first.</p>
            ) : (
              <ul className="saves-list">
                {saves.map((entry, i) => (
                  <li key={entry.id} className="saves-item" onClick={() => restoreSave(entry)}>
                    <span className="saves-number">#{saves.length - i}</span>
                    <div className="saves-meta">
                      <span className="saves-title">{entry.proposalTitle || 'Untitled'}</span>
                      <span className="saves-date">{formatSavedAt(entry.savedAt)}</span>
                    </div>
                    <button
                      className="saves-item-delete"
                      type="button"
                      title="Delete this save"
                      onClick={(e) => { e.stopPropagation(); deleteSave(entry.id); }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <section className="workspace single-pane">
        <section className="workflow-artifact">
          <div className="workflow-grid" aria-label="Workflow stages">
            {STAGES.slice(0, visibleStageCount).map(([number, title, description], index) => (
              <button
                className={[`stage-card`, 'stage-tab', activeStage === index ? 'stage-active' : ''].join(' ')}
                type="button"
                key={title}
                onClick={() => setActiveStage(index)}
                disabled={index > maxUnlockedStage}
              >
                <div className="stage-topline">
                  <span className="stage-number">{number}</span>
                  <span className={`stage-status ${stageStatus(index, fieldSuggestions, decisions, project, result)}`}>
                    {stageLabel(index, fieldSuggestions, decisions, project, result)}
                  </span>
                </div>
                <h3>{title}</h3>
                <p>{description}</p>
              </button>
            ))}
          </div>


          {serverProblem ? <p className="error-banner">{serverProblem}</p> : null}
          {error ? <p className="error-banner">{error}</p> : null}

          {activeStage === 0 ? (
            <>
              <div className="topic-launch">
                <label htmlFor="project-topic">
                  Rough Idea
                  <input
                    id="project-topic"
                    value={topicInput}
                    onChange={(event) => setTopicInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') startAgent();
                    }}
                    placeholder="Example: Agent for citation-grounded literature review"
                  />
                </label>
                <div className="actions framework-actions">
                  <button className="primary" disabled={!topicInput.trim() || status !== 'idle'} onClick={startAgent} type="button">
                    {status === 'starting' ? <Loader2 className="spin" size={18} aria-hidden="true" /> : <Play size={18} aria-hidden="true" />}
                    Structure Idea
                  </button>
                  {status === 'starting' ? (
                    <button className="secondary" type="button" onClick={cancelStatus} aria-label="Cancel">
                      <X size={18} aria-hidden="true" /> Cancel
                    </button>
                  ) : (
                    <button className="secondary" disabled={status !== 'idle'} onClick={startSampleAgent} type="button">
                      <Sparkles size={18} aria-hidden="true" />
                      Sample
                    </button>
                  )}
                  <button className="secondary icon-button" onClick={reset} type="button" aria-label="Reset">
                    <RefreshCw size={18} aria-hidden="true" />
                  </button>
                </div>
              </div>
              <div className="query-options">
                <label className="query-enhance-toggle">
                  <input
                    type="checkbox"
                    checked={enhanceQueriesWithAI}
                    onChange={(event) => setEnhanceQueriesWithAI(event.target.checked)}
                  />
                  Enhance search queries with AI
                </label>
                <span className="query-enhance-hint">
                  {enhanceQueriesWithAI
                    ? 'LLM will generate varied query phrasings — useful for vague or broad topics.'
                    : 'Using preset queries (topic, survey, review, limitations, evaluation).'}
                </span>
              </div>
            </>
          ) : null}

          {activeStage === 0 ? (
            <div className="workspace-grid stage-single">
              <section className="workspace-panel">
                <section className="literature-inline">
                  <PanelHeader title="Literature Explorer" meta={`${selectedPaperCount} selected`} />
                  <div className="selected-papers-bar">
                    <div className="selected-papers-bar-info">
                      <span>Selected Papers Workspace</span>
                      <strong>{selectedPaperCount}</strong>
                    </div>
                    <div className="selected-papers-bar-actions">
                      <button
                        className={`secondary icon-button selected-papers-bar-toggle${allPapersSelected ? ' bar-toggle-active' : ''}`}
                        type="button"
                        onClick={allPapersSelected ? deselectAllPapers : selectAllPapers}
                        disabled={!literature.papers.length}
                        title={allPapersSelected ? 'Deselect all papers' : 'Select all papers'}
                        aria-label={allPapersSelected ? 'Deselect all papers' : 'Select all papers'}
                      >
                        {allPapersSelected ? <X size={16} aria-hidden="true" /> : <CheckCircle2 size={16} aria-hidden="true" />}
                      </button>
                      <button
                        className="secondary"
                        type="button"
                        onClick={openSelectedPapersModal}
                        disabled={!selectedPaperCount}
                      >
                        Open Reader
                      </button>
                    </div>
                  </div>
                  {literature.warnings?.length ? (
                    <ul className="warning-list">
                      {literature.warnings.map((warning) => <li key={warning}>{warning}</li>)}
                    </ul>
                  ) : null}
                  {literature.papers.length ? (
                    <>
                      <div className="literature-scroll literature-inline-card" aria-label="Retrieved papers">
                        {literature.papers.map((paper) => {
                          const paperKey = paperStableId(paper);
                          const isSelected = selectedPaperIds.includes(paperKey);

                          return (
                            <article className="paper-card" key={paperKey}>
                              <div className="paper-headline">
                                <a href={paper.url || '#'} target="_blank" rel="noreferrer">
                                  {paper.title}
                                </a>
                                {paper.relevanceScore != null ? <span className="priority medium">{paper.relevanceScore}</span> : null}
                              </div>
                              <p className="paper-meta">
                                {(paper.authors || []).slice(0, 3).join(', ') || 'Unknown authors'}
                                {paper.year ? ` • ${paper.year}` : ''}
                                {paper.venue ? ` • ${paper.venue}` : ''}
                              </p>
                              <p>{paper.summary || paper.abstract || 'No abstract available.'}</p>
                              {paper.whyRelevant ? <small>{paper.whyRelevant}</small> : null}
                              {literature.queriesEnhanced ? (
                                <div className="paper-tags">
                                  {(paper.queryHits || []).slice(0, 3).map((query) => (
                                    <span key={`${paperKey}-${query}`}>{queryTagLabel(query, literature.topic)}</span>
                                  ))}
                                </div>
                              ) : null}
                              <div className="deck-actions">
                                <button
                                  className={`secondary icon-button paper-read-icon${isSelected ? ' paper-read-selected' : ''}`}
                                  type="button"
                                  onClick={() => togglePaperSelection(paper)}
                                  title={isSelected ? 'Selected for reading' : 'Select for reading'}
                                  aria-label={isSelected ? 'Selected for reading' : 'Select for reading'}
                                >
                                  <BookOpen size={16} aria-hidden="true" />
                                </button>
                              </div>
                            </article>
                          );
                        })}
                      </div>

                      <div className="literature-summary literature-inline-card">
                        <span>
                          Queries: {literature.queries.join(' | ')}
                        </span>
                        <span>
                          Semantic Scholar: {literature.sourceStats?.semanticScholar || 0} | arXiv: {literature.sourceStats?.arxiv || 0}
                        </span>
                        <span>
                          Deduped: {literature.dedupeStats?.unique || literature.papers.length} unique from {literature.dedupeStats?.raw || literature.papers.length} fetched
                        </span>
                        <span>
                          {(() => {
                            // A paper found on both sources has source "mixed" and counts toward both.
                            const fromS2 = literature.papers.filter((paper) => paper.source === 'semantic-scholar' || paper.source === 'mixed').length;
                            const fromArxiv = literature.papers.filter((paper) => paper.source === 'arxiv' || paper.source === 'mixed').length;
                            const both = literature.papers.filter((paper) => paper.source === 'mixed').length;
                            return `Final: ${literature.papers.length} | from Semantic Scholar: ${fromS2} | from arXiv: ${fromArxiv}${both ? ` (${both} in both)` : ''}`;
                          })()}
                        </span>
                      </div>
                    </>
                  ) : (
                    <EmptyState text="Structure a topic to retrieve and rank related papers." compact />
                  )}
                </section>
              </section>
            </div>
          ) : null}

          {activeStage === 1 ? (
            <div className="workspace-grid stage-two">
              <section className="workspace-panel suggestions-panel">
                <PanelHeader title="LLM Suggested Structure" meta={`${fieldSuggestions.length} fields`} />
                {fieldSuggestions.length ? (
                  <div className="suggestion-deck">
                    <div className="deck-progress">
                      <span>{Math.min(suggestionIndex + 1, fieldSuggestions.length)} / {fieldSuggestions.length}</span>
                      <strong>{acceptedSuggestionCount} accepted</strong>
                    </div>
                    {currentSuggestion ? (
                      <article className="suggestion-card active-card" key={`${currentSuggestion.field}-${currentSuggestion.value}`}>
                        <div className="card-line">
                          <h3>{currentSuggestion.label || labelForField(currentSuggestion.field)}</h3>
                          <span className={`priority ${String(currentSuggestion.confidence || 'medium').toLowerCase()}`}>
                            {currentSuggestion.confidence || 'Medium'}
                          </span>
                        </div>
                        <p>{currentSuggestion.value}</p>
                        <small>{currentSuggestion.reason}</small>
                        <div className="deck-actions">
                          <button
                            className={suggestionIsAccepted(project[currentSuggestion.field], currentSuggestion.value) ? 'secondary accepted' : 'primary'}
                            type="button"
                            onClick={() => acceptSuggestion(currentSuggestion)}
                          >
                            <CheckCircle2 size={16} aria-hidden="true" />
                            {suggestionIsAccepted(project[currentSuggestion.field], currentSuggestion.value) ? 'Accepted' : 'Accept and Next'}
                          </button>
                          <button className="secondary" type="button" onClick={skipSuggestion}>
                            Skip
                          </button>
                        </div>
                      </article>
                    ) : null}
                    <div className="deck-nav">
                      <button
                        className="secondary"
                        type="button"
                        disabled={suggestionIndex === 0}
                        onClick={() => setSuggestionIndex((current) => Math.max(current - 1, 0))}
                      >
                        Previous
                      </button>
                      <button
                        className="secondary"
                        type="button"
                        disabled={suggestionIndex >= fieldSuggestions.length - 1}
                        onClick={() => setSuggestionIndex((current) => Math.min(current + 1, fieldSuggestions.length - 1))}
                      >
                        Next
                      </button>
                    </div>
                    <div className="deck-strip" aria-label="Suggestion progress">
                      {fieldSuggestions.map((suggestion, index) => (
                        <button
                          key={`${suggestion.field}-${index}`}
                          className={[
                            'deck-dot',
                            index === suggestionIndex ? 'current' : '',
                            suggestionIsAccepted(project[suggestion.field], suggestion.value) ? 'done' : ''
                          ].join(' ')}
                          type="button"
                          aria-label={`Open ${suggestion.label || labelForField(suggestion.field)}`}
                          onClick={() => setSuggestionIndex(index)}
                        />
                      ))}
                    </div>
                  </div>
                ) : (
                  <EmptyState text="Enter a rough idea, then let the model structure it." compact />
                )}

                <section className="custom-note">
                  <h3>Additional Input</h3>
                  <textarea
                    value={customNote}
                    onChange={(event) => setCustomNote(event.target.value)}
                    placeholder={currentQuestion?.question || 'Add a detail the options missed.'}
                  />
                  <div className="deck-actions">
                    <button className="primary" disabled={!customNote.trim() || status !== 'idle'} onClick={submitCustomNote} type="button">
                      {status === 'answering' ? <Loader2 className="spin" size={16} aria-hidden="true" /> : <Send size={16} aria-hidden="true" />}
                      Let LLM Integrate
                    </button>
                    {status === 'answering' ? (
                      <button className="secondary" type="button" onClick={cancelStatus}>
                        <X size={16} aria-hidden="true" /> Cancel
                      </button>
                    ) : null}
                  </div>
                </section>
              </section>

              <section className="workspace-panel decisions-panel">
                <PanelHeader title="Decision Needed" meta={`${decisions.length} open`} />
                {decisions.length ? (
                  <div className="decision-deck">
                    <div className="deck-progress">
                      <span>{Math.min(decisionIndex + 1, decisions.length)} / {decisions.length}</span>
                      <strong>{decisions.length} open</strong>
                    </div>
                    {currentDecision ? (
                      <article className="decision-card active-card" key={currentDecision.id}>
                        <h3>{currentDecision.title}</h3>
                        <p>{currentDecision.question}</p>
                        <div className="option-stack">
                          {currentDecision.options.map((option) => (
                            <button
                              className="option-button"
                              key={`${currentDecision.id}-${option.label}`}
                              type="button"
                              onClick={() => chooseOption(currentDecision, option)}
                            >
                              <strong>{option.label}</strong>
                              <span>{option.value}</span>
                              <small>{option.rationale}</small>
                            </button>
                          ))}
                        </div>
                        <div className="deck-actions">
                          <button className="secondary" type="button" onClick={skipDecision}>
                            Skip
                          </button>
                        </div>
                      </article>
                    ) : null}
                    <div className="deck-nav">
                      <button
                        className="secondary"
                        type="button"
                        disabled={decisionIndex === 0}
                        onClick={() => setDecisionIndex((current) => Math.max(current - 1, 0))}
                      >
                        Previous
                      </button>
                      <button
                        className="secondary"
                        type="button"
                        disabled={decisionIndex >= decisions.length - 1}
                        onClick={() => setDecisionIndex((current) => Math.min(current + 1, decisions.length - 1))}
                      >
                        Next
                      </button>
                    </div>
                    <div className="deck-strip" aria-label="Decision progress">
                      {decisions.map((decision, index) => (
                        <button
                          key={`${decision.id}-${index}`}
                          className={['deck-dot', index === decisionIndex ? 'current' : ''].join(' ')}
                          type="button"
                          aria-label={`Open ${decision.title}`}
                          onClick={() => setDecisionIndex(index)}
                        />
                      ))}
                    </div>
                  </div>
                ) : (
                  <EmptyState text="No major decision is open. Review the accepted state or draft the proposal." compact />
                )}

                <section className="gap-panel gap-decision-card">
                  <div className="gap-decision-header">
                    <h3>Continuation Suggestions</h3>
                    <div className="deck-actions">
                      <button
                        className="secondary"
                        type="button"
                        onClick={detectResearchGaps}
                        disabled={gapStatus !== 'idle' || selectedPaperCount < 3}
                      >
                        {gapStatus === 'running' ? <Loader2 className="spin" size={16} aria-hidden="true" /> : null}
                        Suggest Continuations
                      </button>
                      {gapStatus === 'running' ? (
                        <button className="secondary" type="button" onClick={cancelGap}>
                          <X size={16} aria-hidden="true" /> Cancel
                        </button>
                      ) : null}
                    </div>
                  </div>
                  <p className="gap-hint">Uses your selected papers to find continuation directions from limitations and future work.</p>
                  <p className="gap-hint">Selected papers: {selectedPaperCount} {selectedPaperCount < 3 ? '(select at least 3)' : ''}</p>
                  {gapResult.suggestions?.length ? (
                    <ol className="gap-list">
                      {gapResult.suggestions.map((gap) => {
                        const isAdopted = litCtx(project).continuationIdeas.some((idea) => idea.id === gap.id);

                        return (
                          <li key={gap.id} className={['gap-item', isAdopted ? 'gap-item-adopted' : ''].filter(Boolean).join(' ')}>
                            <div className="gap-item-topline">
                              <strong>{gap.title}</strong>
                              <span className="priority medium">{gap.feasibility || gap.overallScore}</span>
                            </div>
                            <p className="gap-addresses"><strong>{gap.type || gap.category || 'continuation'}</strong></p>
                            <p className="gap-description">{gap.description}</p>
                            <small className="gap-rationale">Possible continuation based on selected papers.</small>
                            {(gap.basedOnPapers || gap.supportingPaperKeys)?.length ? (
                              <small className="gap-rationale">Based on: {(gap.basedOnPapers || gap.supportingPaperKeys).slice(0, 3).join('; ')}</small>
                            ) : null}
                            {gap.researchQuestion || gap.possibleResearchQuestion ? (
                              <p className="gap-check gap-question">Research question: {gap.possibleResearchQuestion || gap.researchQuestion}</p>
                            ) : null}
                            <div className="deck-actions">
                              <button
                                className={isAdopted ? 'secondary accepted' : 'primary'}
                                type="button"
                                onClick={() => { if (!isAdopted) adoptGap(gap); }}
                                disabled={isAdopted}
                              >
                                {isAdopted ? <CheckCircle2 size={16} aria-hidden="true" /> : null}
                                {isAdopted ? 'Added to Proposal' : 'Add to Proposal'}
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ol>
                  ) : (
                    <p className="gap-hint">Select papers and click Suggest Continuations.</p>
                  )}
                </section>
              </section>
            </div>
          ) : null}

          {activeStage === 2 ? (
            <div className="workspace-grid stage-single">
              <section className="workspace-panel state-panel">
                <PanelHeader title="Accepted Project State" meta={`${acceptedCount}/${PROJECT_FIELDS.length} ready`} />
                <label>
                  Project Title
                  <input value={project.title} onChange={(event) => updateProjectField('title', event.target.value)} />
                </label>
                {PROJECT_FIELDS.map(([field, label]) => (
                  <label key={field}>
                    {label}
                    <textarea value={project[field] || ''} onChange={(event) => updateProjectField(field, event.target.value)} />
                  </label>
                ))}
                <div className="deck-actions">
                  <button className="primary" disabled={!project.title || status !== 'idle'} onClick={generateProposal} type="button">
                    {status === 'drafting' ? <Loader2 className="spin" size={16} aria-hidden="true" /> : <FileText size={16} aria-hidden="true" />}
                    Generate Proposal
                  </button>
                  {status === 'drafting' ? (
                    <button className="secondary" type="button" onClick={cancelStatus}>
                      <X size={16} aria-hidden="true" /> Cancel
                    </button>
                  ) : null}
                </div>
              </section>
            </div>
          ) : null}

          {activeStage === 3 ? (
            <div className="draft-split">
              <section className="draft-editor-panel">
                <div className="draft-editor-toolbar">
                  <div className="deck-actions">
                    <button className="primary" disabled={!project.title || status !== 'idle'} onClick={generateProposal} type="button">
                      {status === 'drafting' ? <Loader2 className="spin" size={16} aria-hidden="true" /> : <FileText size={16} aria-hidden="true" />}
                      {result ? 'Regenerate' : 'Generate Proposal'}
                    </button>
                    {status === 'drafting' ? (
                      <button className="secondary" type="button" onClick={cancelStatus}>
                        <X size={16} aria-hidden="true" /> Cancel
                      </button>
                    ) : null}
                    {latexEditorValue ? (
                      <button className="primary" type="button" onClick={applyLatexEdits} disabled={latexExportStatus !== 'idle'}>
                        {latexExportStatus === 'exporting' ? <Loader2 className="spin" size={16} aria-hidden="true" /> : null}
                        {latexExportStatus === 'exporting' ? 'Compiling…' : 'Update PDF'}
                      </button>
                    ) : null}
                    {latexEditorValue && latexEditorValue !== (result?.proposalLatex || '') ? (
                      <button className="secondary" type="button" onClick={() => setLatexEditorValue(result?.proposalLatex || '')} disabled={latexExportStatus !== 'idle'}>
                        Reset
                      </button>
                    ) : null}
                  </div>
                  <div className="deck-actions">
                    <button className="secondary" type="button" disabled={!result?.proposalLatex} onClick={downloadLatex}>
                      <Download size={15} aria-hidden="true" /> LaTeX
                    </button>
                    <button className="secondary" type="button" disabled={!result?.proposalLatex || status !== 'idle'} onClick={downloadPdf}>
                      {status === 'exporting' ? <Loader2 className="spin" size={15} aria-hidden="true" /> : <Download size={15} aria-hidden="true" />}
                      PDF
                    </button>
                  </div>
                </div>
                <textarea
                  className="latex-editor"
                  value={latexEditorValue}
                  onChange={(e) => setLatexEditorValue(e.target.value)}
                  spellCheck={false}
                  placeholder="LaTeX source appears here after generating a proposal. Edit freely — click Update PDF to recompile."
                />
              </section>
              <section className="draft-preview-panel">
                {pdfUrl ? (
                  <iframe className="pdf-preview" src={pdfUrl} title="Compiled proposal PDF" />
                ) : (
                  <EmptyState text={status === 'drafting' ? 'Generating proposal…' : 'Generate a proposal to see the PDF preview.'} />
                )}
              </section>
            </div>
          ) : null}

          {activeStage === 4 ? (
            <div className="workflow-columns">
              <section className="workflow-panel">
                <h2>Run Log</h2>
                {runLog.length ? (
                  <ol className="run-log">
                    {runLog.map((entry) => (
                      <li key={entry.id}>
                        <span>{entry.stage}</span>
                        <p>{entry.message}</p>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <EmptyState text="Run log appears after the idea is structured." compact />
                )}
              </section>

              <section className="workflow-panel review-panel">
                <div className="artifact-toolbar">
                  <nav className="tabs" aria-label="Review artifacts">
                    {[['evaluation', ListChecks, 'Evaluation'], ['matrix', ClipboardCheck, 'Matrix'], ['refine', PenLine, 'Refine'], ['citations', BookMarked, 'Citations']].map(([id, Icon, label]) => (
                      <button
                        key={id}
                        className={activeTab === id ? 'tab active' : 'tab'}
                        type="button"
                        onClick={() => setActiveTab(id)}
                      >
                        <Icon size={17} aria-hidden="true" />
                        {label}
                      </button>
                    ))}
                  </nav>
                  <div className="artifact-summary-inline">
                    <span>Coverage <strong>{matrixStats.total ? `${matrixStats.covered}/${matrixStats.total}` : '—'}</strong></span>
                  </div>
                </div>

                {activeTab === 'matrix' ? (
                  renderArtifact('matrix', result, pdfUrl)
                ) : activeTab === 'refine' ? (
                  <section className="review-cycle-panel">
                    <div className="review-cycle-header">
                      <h3>Reviewer Agent Cycle</h3>
                      <div className="deck-actions">
                        <button
                          className="secondary"
                          type="button"
                          onClick={runReviewerCritique}
                          disabled={reviewStatus !== 'idle' || !result?.proposalLatex}
                        >
                          {reviewStatus === 'critiquing' ? <Loader2 className="spin" size={16} aria-hidden="true" /> : null}
                          Run Reviewer Critique
                        </button>
                        {reviewStatus === 'critiquing' ? (
                          <button className="secondary" type="button" onClick={cancelReview}>
                            <X size={16} aria-hidden="true" /> Cancel
                          </button>
                        ) : null}
                      </div>
                    </div>
                    <p className="review-cycle-hint">Cycle pattern: critique {'→'} change {'→'} critique {'→'} change. You control which fixes are applied.</p>

                    {latestReviewRound ? (
                      <>
                        <p className="review-cycle-summary">{latestReviewRound.summary}</p>
                        {(() => {
                          const SECTION_ORDER = ['abstract', 'motivation', 'goal', 'method', 'milestones', 'evaluation', 'risks', 'resources', 'references'];
                          const SECTION_LABELS = { abstract: 'Abstract', motivation: 'Motivation & Research Gap', goal: 'Project Goal', method: 'Method', milestones: 'Expected Results & Milestones', evaluation: 'Evaluation Plan', risks: 'Risks & Mitigation', resources: 'Resources', references: 'References & Assumptions' };
                          const sorted = [...(latestReviewRound.critiques || [])].sort((a, b) => {
                            const ai = SECTION_ORDER.indexOf(a.targetField ?? '');
                            const bi = SECTION_ORDER.indexOf(b.targetField ?? '');
                            return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
                          });
                          let lastSection = null;
                          return (
                            <ol className="review-critique-list">
                              {sorted.map((critique) => {
                                const isSelected = reviewCycle.selectedCritiqueIds.includes(critique.id);
                                const sev = Number(critique.severity) || 3;
                                const sevClass = sev >= 4 ? 'sev-high' : sev >= 2 ? 'sev-mid' : 'sev-low';
                                const showHeader = critique.targetField !== lastSection;
                                lastSection = critique.targetField;
                                return (
                                  <li key={critique.id}>
                                    {showHeader && (
                                      <div className="critique-section-header">
                                        {SECTION_LABELS[critique.targetField] ?? critique.targetField}
                                      </div>
                                    )}
                                    <div className={isSelected ? 'review-critique-item selected' : 'review-critique-item'}>
                                      <label className="review-critique-toggle">
                                        <input
                                          type="checkbox"
                                          checked={isSelected}
                                          onChange={() => toggleCritiqueSelection(critique.id)}
                                        />
                                        <span>{critique.question || critique.issue || critique.title}</span>
                                      </label>
                                      <div className="review-critique-meta">
                                        <span className={`severity-pill ${sevClass}`}>Severity {sev}/5</span>
                                      </div>
                                      <p>{critique.analysis}</p>
                                      <small>Suggested fix: {critique.suggestedFix}</small>
                                    </div>
                                  </li>
                                );
                              })}
                            </ol>
                          );
                        })()}
                      </>
                    ) : (
                      <p className="review-cycle-hint">Run reviewer critique to generate severity-scored critique cards.</p>
                    )}

                    <label>
                      Your revision instruction (optional)
                      <textarea
                        value={reviewCycle.userInstruction}
                        onChange={(event) => setReviewCycle((current) => ({ ...current, userInstruction: event.target.value }))}
                        placeholder="Example: keep scope narrow to one MIR task and add one deterministic baseline"
                      />
                    </label>

                    <div className="deck-actions">
                      <button
                        className="primary"
                        type="button"
                        onClick={applyReviewChanges}
                        disabled={reviewStatus !== 'idle' || (!selectedCritiques.length && !reviewCycle.userInstruction.trim())}
                      >
                        {reviewStatus === 'revising' ? <Loader2 className="spin" size={16} aria-hidden="true" /> : null}
                        {reviewStatus === 'revising' ? 'Patching sections…' : 'Apply Targeted Edits'}
                      </button>
                      {reviewStatus === 'revising' ? (
                        <button className="secondary" type="button" onClick={cancelReview}>
                          <X size={16} aria-hidden="true" /> Cancel
                        </button>
                      ) : null}
                    </div>

                    {patchResult ? (
                      <div className="patch-summary">
                        <p className="patch-summary-title">{patchResult.summary}</p>
                        {patchResult.patchedSections.length > 0 ? (
                          <ul className="patch-section-list">
                            {patchResult.patchedSections.map((s) => (
                              <li key={s.sectionName}>
                                <strong>{s.sectionName}</strong>
                                {s.appliedCritiques.length > 0 ? (
                                  <span> — {s.appliedCritiques.join('; ')}</span>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        {patchResult.warnings.length > 0 ? (
                          <ul className="patch-warning-list">
                            {patchResult.warnings.map((w, i) => <li key={i}>{w}</li>)}
                          </ul>
                        ) : null}
                      </div>
                    ) : null}
                  </section>
                ) : activeTab === 'citations' ? (
                  <div className="citation-panel">

                    {/* Citation Bank */}
                    <section className="citation-bank-section">
                      <div className="citation-bank-header">
                        <div>
                          <h3>Citation Bank</h3>
                          <p className="citation-bank-hint">Add evidence from the Selected Papers reader. Only user-verified entries appear here.</p>
                        </div>
                        <span className="citation-bank-count">{(project.citationBank || []).length} entries</span>
                      </div>
                      {(project.citationBank || []).length === 0 ? (
                        <p className="citation-empty">No evidence recorded yet. Open the literature reader, select a paper, and use the Record Evidence form to add entries.</p>
                      ) : (
                        <ul className="citation-bank-list">
                          {(project.citationBank || []).map((entry) => (
                            <li key={entry.id} className="citation-entry">
                              <div className="citation-entry-top">
                                <span className={`citation-type-badge type-${entry.evidenceType}`}>{entry.evidenceType.replace('_', ' ')}</span>
                                {entry.citationKey && <code className="citation-key">\cite{'{'}{ entry.citationKey}{'}'}</code>}
                                <span className="citation-entry-source">{entry.title}{entry.year ? ` (${entry.year})` : ''}</span>
                              </div>
                              <p className="citation-entry-text">{entry.evidenceText}</p>
                              {(entry.supports || []).length > 0 && (
                                <div className="citation-entry-supports">
                                  {entry.supports.map((s) => <span key={s} className="citation-support-tag">{s}</span>)}
                                </div>
                              )}
                              <button className="citation-entry-delete" type="button" title="Remove entry" onClick={() => removeFromBank(entry.id)}>
                                <Trash2 size={13} />
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>

                    {/* Citation Coverage Review */}
                    <section className="citation-review-section">
                      <div className="citation-review-header">
                        <h3>Citation Coverage Review</h3>
                        <div className="deck-actions">
                          <button
                            className="secondary"
                            type="button"
                            disabled={citationReviewStatus !== 'idle' || !result?.proposalLatex}
                            onClick={runCitationReview}
                          >
                            {citationReviewStatus === 'running' ? <Loader2 className="spin" size={16} aria-hidden="true" /> : <BookMarked size={16} aria-hidden="true" />}
                            {citationReviewStatus === 'running' ? 'Reviewing…' : 'Run Citation Review'}
                          </button>
                          {citationReviewStatus === 'running' && (
                            <button className="secondary" type="button" onClick={cancelCitationReview}>
                              <X size={16} aria-hidden="true" /> Cancel
                            </button>
                          )}
                        </div>
                      </div>
                      <p className="citation-review-hint">Scans your proposal for unsupported prior-work claims. Needs a generated proposal to run.</p>

                      {citationReview ? (
                        <>
                          <div className="coverage-score-block">
                            <div className="coverage-score-main">
                              <span className="coverage-score-label">Coverage Score</span>
                              <span className={`coverage-score-value ${citationReview.coverageScore >= 70 ? 'score-good' : citationReview.coverageScore >= 40 ? 'score-mid' : 'score-low'}`}>
                                {citationReview.coverageScore}%
                              </span>
                            </div>
                            <div className="coverage-stats">
                              {['supported', 'needs_citation', 'unsupported', 'assumption', 'hypothesis', 'proposed_contribution'].map((cls) => {
                                const count = (citationReview.findings || []).filter((f) => f.classification === cls).length;
                                return count > 0 ? (
                                  <span key={cls} className={`coverage-stat cls-${cls}`}>
                                    {cls.replace(/_/g, ' ')}: <strong>{count}</strong>
                                  </span>
                                ) : null;
                              })}
                            </div>
                          </div>

                          {(citationReview.findings || []).length > 0 ? (
                            <ol className="finding-list">
                              {citationReview.findings.map((finding, i) => {
                                const noAction = ['assumption', 'hypothesis', 'proposed_contribution'].includes(finding.classification);
                                return (
                                <li key={i} className={`finding-item finding-${finding.classification}${noAction ? ' finding-passive' : ''}`}>
                                  <div className="finding-top">
                                    <span className={`finding-badge cls-${finding.classification}`}>
                                      {finding.classification.replace(/_/g, ' ')}
                                    </span>
                                    {noAction && (
                                      <span className="finding-no-action">
                                        <CheckCircle2 size={12} aria-hidden="true" />
                                        no action needed
                                      </span>
                                    )}
                                  </div>
                                  <blockquote className="finding-claim">"{finding.claim}"</blockquote>
                                  {finding.resolvedSentence && finding.resolvedSentence !== finding.claim && (
                                    <p className="finding-resolved-sentence">
                                      <span className="finding-resolved-label">Targets in editor:</span> {finding.resolvedSentence}
                                    </p>
                                  )}
                                  <p className="finding-explanation">{finding.explanation}</p>
                                  {finding.suggestedRewrite && (
                                    <div className="finding-rewrite">
                                      <p><strong>Suggested rewrite:</strong> {finding.suggestedRewrite}</p>
                                      {adoptedFindings[i] === 'rewrite' ? (
                                        <span className="finding-applied-pill">
                                          <CheckCircle2 size={12} aria-hidden="true" /> Applied — click Update PDF to recompile
                                        </span>
                                      ) : (
                                        <div className="finding-adopt-row">
                                          <button className="secondary finding-adopt-btn" type="button" onClick={() => adoptSuggestion(finding, i)}>
                                            Adopt this wording
                                          </button>
                                          {findingErrors[i] && (
                                            <span className="finding-inline-error">{findingErrors[i]}</span>
                                          )}
                                        </div>
                                      )}
                                    </div>
                                  )}
                                  {(finding.supportingEvidenceIds || []).length > 0 && (
                                    <div className="finding-evidence-refs">
                                      {(finding.supportingEvidenceIds).map((id) => {
                                        const ev = (project.citationBank || []).find((b) => b.id === id);
                                        return (
                                          <span key={id} className="finding-evidence-ref">
                                            {ev ? (ev.citationKey || ev.title?.slice(0, 30)) : id}
                                          </span>
                                        );
                                      })}
                                    </div>
                                  )}
                                  {(finding.classification === 'needs_citation' || finding.classification === 'unsupported') && (() => {
                                    const linkedId = findingLinks[i];
                                    const linkedEntry = linkedId ? (project.citationBank || []).find((e) => e.id === linkedId) : null;
                                    const matches = linkedId ? [] : findRelevantEvidence(finding.claim, project.citationBank || []);
                                    return (
                                      <div className="finding-resolve">
                                        {linkedEntry ? (
                                          <div className="finding-resolved-pill">
                                            <CheckCircle2 size={13} aria-hidden="true" />
                                            <span>Linked to <code>{linkedEntry.citationKey}</code></span>
                                            {adoptedFindings[i] === 'cite' ? (
                                              <span className="finding-cite-inserted">✓ <code>\cite{'{'}{ linkedEntry.citationKey}{'}'}</code> inserted — click Update PDF</span>
                                            ) : (
                                              <>
                                                <button className="secondary finding-insert-cite-btn" type="button" onClick={() => insertCite(finding, i)}>
                                                  Insert \cite{'{'}{'}'}
                                                </button>
                                                {findingErrors[i] && (
                                                  <span className="finding-inline-error">{findingErrors[i]}</span>
                                                )}
                                              </>
                                            )}
                                            <button className="finding-unlink-btn" type="button" onClick={() => unlinkFinding(i)} title="Unlink">×</button>
                                          </div>
                                        ) : matches.length > 0 ? (
                                          <>
                                            <p className="finding-resolve-label">Evidence in your bank that may support this:</p>
                                            {matches.map((ev) => (
                                              <div key={ev.id} className="finding-match-card">
                                                <div className="finding-match-top">
                                                  <code className="citation-key">{ev.citationKey}</code>
                                                  <span className="finding-match-title">{ev.title}</span>
                                                </div>
                                                <p className="finding-match-text">{ev.evidenceText.slice(0, 120)}{ev.evidenceText.length > 120 ? '…' : ''}</p>
                                                <button className="secondary" type="button" onClick={() => linkFinding(i, ev.id)}>
                                                  Use this evidence
                                                </button>
                                              </div>
                                            ))}
                                          </>
                                        ) : (
                                          <div className="finding-no-match">
                                            <span>No matching evidence in your bank yet.</span>
                                            <button className="secondary" type="button" onClick={openSelectedPapersModal} disabled={!selectedPapers.length}>
                                              <BookOpen size={13} aria-hidden="true" />
                                              Open paper reader to add evidence
                                            </button>
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })()}
                                </li>
                                );
                              })}
                            </ol>
                          ) : (
                            <p className="citation-empty">No findings returned. The proposal may already be well-scoped, or try adding evidence to the bank first.</p>
                          )}
                        </>
                      ) : (
                        <p className="citation-empty">Run Citation Review to analyse which claims in your proposal are supported, need citations, or are unsupported.</p>
                      )}
                    </section>
                  </div>
                ) : activeTab === 'figures' ? (
                  <div className="figure-panel">
                    <div className="figure-plan-header">
                      <div>
                        <h3>Figure Planner</h3>
                        <p className="figure-plan-hint">Suggests meaningful proposal figures — methodology diagrams, timelines, evaluation pipelines — without inventing results.</p>
                      </div>
                      <div className="deck-actions">
                        <button className="secondary" type="button" disabled={figurePlanStatus !== 'idle' || !result?.proposalLatex} onClick={runFigurePlanner}>
                          {figurePlanStatus === 'running' ? <Loader2 className="spin" size={16} aria-hidden="true" /> : <Image size={16} aria-hidden="true" />}
                          {figurePlanStatus === 'running' ? 'Analysing…' : 'Suggest Figures'}
                        </button>
                        {figurePlanStatus === 'running' && (
                          <button className="secondary" type="button" onClick={() => figurePlanAbortRef.current?.abort()}>
                            <X size={16} aria-hidden="true" /> Cancel
                          </button>
                        )}
                      </div>
                    </div>

                    {figureSuggestions.length > 0 ? (
                      <ul className="figure-suggestion-list">
                        {figureSuggestions.map(s => {
                          const isSelected = selectedSuggestionId === s.id;
                          const isInserted = (project.figures || []).find(f => f.id === s.id)?.inserted;
                          return (
                            <li key={s.id} className={`figure-suggestion-card${isSelected ? ' selected' : ''}`} onClick={() => setSelectedSuggestionId(isSelected ? null : s.id)}>
                              <div className="figure-card-top">
                                <span className={`figure-type-badge type-${s.type}`}>{s.type.replace(/_/g, ' ')}</span>
                                <span className={`severity-pill ${s.confidence >= 4 ? 'sev-high' : s.confidence >= 3 ? 'sev-mid' : 'sev-low'}`}>{s.confidence}/5</span>
                                <span className="figure-target-section">{s.targetSection}</span>
                                {isInserted && <span className="figure-inserted-badge"><CheckCircle2 size={11} /> inserted</span>}
                              </div>
                              <h4 className="figure-card-title">{s.title}</h4>
                              <p className="figure-card-reason">{s.reason}</p>
                              <div className="figure-card-components">
                                {(s.components || []).map((c, i) => <span key={i} className="figure-component-tag">{c}</span>)}
                              </div>
                              <p className="figure-card-caption"><em>Caption draft:</em> {s.captionDraft}</p>
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <p className="figure-empty">{result?.proposalLatex ? 'Click "Suggest Figures" to analyse your proposal.' : 'Generate a proposal first, then suggest figures.'}</p>
                    )}

                    {selectedSuggestion && (
                      <div className="figure-generate-section">
                        <div className="deck-actions">
                          <button className="primary" type="button" disabled={figureGenStatus !== 'idle'} onClick={() => generateFigureLatex(selectedSuggestion)}>
                            {figureGenStatus === 'running' ? <Loader2 className="spin" size={16} aria-hidden="true" /> : <Image size={16} aria-hidden="true" />}
                            {figureGenStatus === 'running' ? 'Generating…' : `Generate "${selectedSuggestion.title}"`}
                          </button>
                          {figureGenStatus === 'running' && (
                            <button className="secondary" type="button" onClick={() => figureGenAbortRef.current?.abort()}>
                              <X size={16} aria-hidden="true" /> Cancel
                            </button>
                          )}
                        </div>

                        {generatedFigure && generatedFigure.figureId === selectedSuggestion.id && (
                          <div className="figure-generated">
                            <div className="figure-generated-meta">
                              <span className="figure-generated-section">→ {generatedFigure.targetSection}</span>
                              {generatedFigure.insertionHint && <span className="figure-generated-hint">{generatedFigure.insertionHint}</span>}
                            </div>
                            <pre className="figure-latex-preview"><code>{generatedFigure.figureLatex}</code></pre>
                            <p className="figure-caption-preview"><em>Caption:</em> {generatedFigure.caption}</p>
                            <button className="primary" type="button" onClick={() => insertFigure(generatedFigure)}>
                              Insert into Proposal
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="markdown-output">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{result?.evaluationReport || ''}</ReactMarkdown>
                    </div>
                    <div className="deck-actions" style={{ margin: '0.75rem 0 0' }}>
                      <button
                        className="secondary"
                        type="button"
                        onClick={retryEvalReport}
                        disabled={evalReportStatus !== 'idle' || !result?.proposalLatex}
                      >
                        {evalReportStatus === 'loading' ? <Loader2 className="spin" size={16} aria-hidden="true" /> : null}
                        {evalReportStatus === 'loading' ? 'Generating…' : 'Retry Evaluation Report'}
                      </button>
                      {evalReportStatus === 'loading' ? (
                        <button className="secondary" type="button" onClick={cancelEvalReport}>
                          <X size={16} aria-hidden="true" /> Cancel
                        </button>
                      ) : null}
                    </div>
                    <div className="eval-refine-cta">
                      <button className="primary" type="button" onClick={() => setActiveTab('refine')} disabled={!result?.proposalLatex}>
                        <PenLine size={15} aria-hidden="true" />
                        Refine Proposal
                      </button>
                      <span className="eval-refine-hint">Run the reviewer agent to get targeted critique cards you can apply one by one.</span>
                    </div>
                  </>
                )}
              </section>
            </div>
          ) : null}

          {selectedPapersOpen ? (
            <div className="modal-overlay" role="presentation" onClick={closeSelectedPapersModal}>
              <section
                className="selected-papers-modal"
                role="dialog"
                aria-modal="true"
                aria-label="Selected papers workspace"
                onClick={(event) => event.stopPropagation()}
              >
                <header className="selected-papers-modal-header">
                  <h2>Selected Papers Workspace</h2>
                  <button className="secondary" type="button" onClick={closeSelectedPapersModal}>
                    Close
                  </button>
                </header>

                <div className="selected-papers-modal-body">
                  <aside className="selected-papers-list">
                    {selectedPapers.map((paper) => {
                      const paperKey = paperStableId(paper);
                      const isActive = activeSelectedPaperId === paperKey;

                      return (
                        <button
                          key={paperKey}
                          className={isActive ? 'paper-list-item active' : 'paper-list-item'}
                          type="button"
                          onClick={() => setActiveSelectedPaperId(paperKey)}
                        >
                          <strong>{paper.title}</strong>
                          <span>{paper.year ? `${paper.year} • ` : ''}{paper.venue || paper.source}</span>
                        </button>
                      );
                    })}
                  </aside>

                  <section className="selected-paper-detail">
                    {activeSelectedPaper ? (
                      <>
                        <div className="paper-headline">
                          <a href={activeSelectedPaper.url || '#'} target="_blank" rel="noreferrer">
                            {activeSelectedPaper.title}
                          </a>
                          <span className="priority medium">{activeSelectedPaper.relevanceScore || 0}</span>
                        </div>
                        <p className="paper-meta">
                          {(activeSelectedPaper.authors || []).join(', ') || 'Unknown authors'}
                          {activeSelectedPaper.year ? ` • ${activeSelectedPaper.year}` : ''}
                          {activeSelectedPaper.venue ? ` • ${activeSelectedPaper.venue}` : ''}
                        </p>
                        <p>{activeSelectedPaper.summary || activeSelectedPaper.abstract || 'No summary available.'}</p>
                        <small>{activeSelectedPaper.whyRelevant || 'Potentially relevant to your topic.'}</small>
                        {literature.queriesEnhanced ? (
                          <div className="paper-tags">
                            {(activeSelectedPaper.queryHits || []).slice(0, 4).map((query) => (
                              <span key={`${paperStableId(activeSelectedPaper)}-${query}`}>{queryTagLabel(query, literature.topic)}</span>
                            ))}
                          </div>
                        ) : null}
                        <div className="deck-actions">
                          <button
                            className="secondary"
                            type="button"
                            onClick={() => window.open(activeSelectedPaper.url || '#', '_blank', 'noopener,noreferrer')}
                          >
                            Open Source
                          </button>
                        </div>

                        <div className="evidence-form-section">
                          <h3 className="evidence-form-title">
                            <BookMarked size={15} aria-hidden="true" />
                            Record Evidence
                          </h3>
                          <div className="evidence-form">
                            <label className="evidence-label">
                              Type
                              <select
                                value={evidenceDraft.type}
                                onChange={(e) => setEvidenceDraft((d) => ({ ...d, type: e.target.value }))}
                              >
                                {['quote', 'figure', 'table', 'result', 'claim', 'limitation', 'future_work'].map((t) => (
                                  <option key={t} value={t}>{t.replace('_', ' ')}</option>
                                ))}
                              </select>
                            </label>
                            <label className="evidence-label">
                              Evidence
                              <textarea
                                className="evidence-textarea"
                                value={evidenceDraft.text}
                                onChange={(e) => setEvidenceDraft((d) => ({ ...d, text: e.target.value }))}
                                placeholder="Quote, finding, figure description, or note from this paper…"
                                rows={3}
                              />
                            </label>
                            <label className="evidence-label">
                              Supports (comma-separated topics)
                              <input
                                value={evidenceDraft.supports}
                                onChange={(e) => setEvidenceDraft((d) => ({ ...d, supports: e.target.value }))}
                                placeholder="e.g. emotion recognition, EEG classification"
                              />
                            </label>
                            <label className="evidence-label">
                              Citation key
                              <input
                                value={evidenceDraft.key}
                                onChange={(e) => setEvidenceDraft((d) => ({ ...d, key: e.target.value }))}
                                placeholder={`e.g. ${((activeSelectedPaper.authors?.[0] || '').split(' ').pop() || 'author').toLowerCase()}${activeSelectedPaper.year || ''}`}
                              />
                            </label>
                            <button
                              className="primary"
                              type="button"
                              disabled={!evidenceDraft.text.trim()}
                              onClick={addToBank}
                            >
                              <BookMarked size={15} aria-hidden="true" />
                              Add to Citation Bank
                            </button>
                          </div>
                        </div>
                      </>
                    ) : (
                      <EmptyState text="Select a paper to inspect details." compact />
                    )}
                  </section>
                </div>
              </section>
            </div>
          ) : null}

        </section>
      </section>
    </main>
  );
}

class ApiError extends Error {
  constructor(data, status) {
    super(formatApiError(data, status));
    this.name = 'ApiError';
    this.step = data?.step || '';
    this.code = data?.code || '';
    this.retryable = Boolean(data?.retryable);
  }
}

function formatApiError(data, status) {
  const headline = data?.error || `Request failed (HTTP ${status}).`;
  const detail = data?.detail && data.detail !== data.error ? ` Details: ${data.detail}` : '';
  const hint = data?.retryable ? ' You can try this step again.' : '';
  return `${headline}${detail}${hint}`;
}

async function postJson(url, body, signal) {
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new ApiError({ error: 'Could not reach the server. Is the API running (npm run dev)?', code: 'server_unreachable', retryable: true }, 0);
  }

  let data;
  try {
    data = await response.json();
  } catch {
    data = { error: `The server returned an unreadable response (HTTP ${response.status}).` };
  }

  if (!response.ok) {
    throw new ApiError(data, response.status);
  }

  return data;
}

async function exportPdfUrl(proposalLatex, title) {
  const response = await fetch('/api/export/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      proposalLatex
    })
  });

  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.detail || data.error || 'PDF export failed.');
  }

  const blob = await response.blob();
  return URL.createObjectURL(blob);
}

function renderArtifact(activeTab, result, pdfUrl) {
  if (!result) {
    return <EmptyState text="Proposal artifacts appear after Generate Proposal." />;
  }

  if (activeTab === 'pdf') {
    return pdfUrl ? (
      <iframe className="pdf-preview" src={pdfUrl} title="Compiled proposal PDF" />
    ) : (
      <EmptyState text="PDF preview is rendering." />
    );
  }

  if (activeTab === 'matrix') {
    return (
      <div className="matrix-wrap">
        <table>
          <thead>
            <tr>
              <th>Requirement</th>
              <th>Status</th>
              <th>Evidence</th>
              <th>Fix</th>
            </tr>
          </thead>
          <tbody>
            {(result.complianceMatrix || []).map((row, index) => (
              <tr key={`${row.requirement}-${index}`}>
                <td>{row.requirement}</td>
                <td>
                  <span className={/^covered$/i.test(row.status) ? 'badge covered' : 'badge needs-work'}>{row.status}</span>
                </td>
                <td>{row.evidence}</td>
                <td>{row.fix}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (activeTab === 'evaluation') {
    return (
      <div className="markdown-output">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{result.evaluationReport || ''}</ReactMarkdown>
      </div>
    );
  }

  return <pre className="proposal-output">{result.proposalLatex}</pre>;
}

function PanelHeader({ title, meta }) {
  return (
    <div className="panel-header">
      <h2>{title}</h2>
      <span>{meta}</span>
    </div>
  );
}

function EmptyState({ text, compact = false }) {
  return (
    <div className={compact ? 'empty-state compact' : 'empty-state'}>
      <FileText size={compact ? 24 : 32} aria-hidden="true" />
      <p>{text}</p>
    </div>
  );
}

function stageStatus(index, fieldSuggestions, decisions, project, result) {
  if (index === 0 && fieldSuggestions.length) return 'status-complete';
  if (index === 1 && decisions.length) return 'status-complete';
  if (index === 2 && PROJECT_FIELDS.some(([field]) => project[field])) return 'status-complete';
  if (index >= 3 && result) return 'status-complete';
  return 'status-waiting';
}

function stageLabel(index, fieldSuggestions, decisions, project, result) {
  if (index === 0 && fieldSuggestions.length) return 'Shown';
  if (index === 1 && decisions.length) return 'Shown';
  if (index === 2 && PROJECT_FIELDS.some(([field]) => project[field])) return 'Shown';
  if (index >= 3 && result) return 'Shown';
  return 'Ready';
}

function countCovered(rows = []) {
  return rows.filter((row) => /^covered$/i.test(row.status)).length;
}

function labelForField(field) {
  const found = PROJECT_FIELDS.find(([key]) => key === field);
  return found?.[1] || 'Field';
}

function logEntry(stage, message) {
  return {
    id: `${stage}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    stage,
    message
  };
}

function readError(error) {
  return error instanceof Error ? error.message : String(error);
}

function compactResult(result) {
  if (!result) return null;

  return {
    proposalLatex: result.proposalLatex,
    complianceMatrix: result.complianceMatrix,
    evaluationReport: result.evaluationReport,
    questions: result.questions
  };
}

function formatSavedAt(value) {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return 'recently';
  }

  return date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit'
  });
}

function queryTagLabel(query, topic) {
  const t = (topic || '').trim();
  const q = (query || '').trim();
  if (!t) return q;
  if (q.toLowerCase() === t.toLowerCase()) return 'direct';
  if (q.toLowerCase().startsWith(t.toLowerCase() + ' ')) return q.slice(t.length + 1);
  return q;
}

function paperStableId(paper) {
  if (paper?.paperId) return `pid:${paper.paperId}`;
  if (paper?.doi) return `doi:${paper.doi}`;
  return `title:${String(paper?.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
}

function curatedPaper(paper) {
  return {
    paperId: String(paper.paperId || ''),
    doi: String(paper.doi || ''),
    title: String(paper.title || ''),
    authors: (Array.isArray(paper.authors) ? paper.authors : []).slice(0, 6),
    year: paper.year || '',
    venue: String(paper.venue || ''),
    url: String(paper.url || ''),
    abstract: String(paper.abstract || '').slice(0, 500),
    summary: String(paper.summary || ''),
    whyRelevant: String(paper.whyRelevant || '')
  };
}

function mergeTextField(existing, incoming) {
  const a = String(existing || '').trim();
  const b = String(incoming || '').trim();
  if (!a) return b;
  if (!b) return a;
  if (a.toLowerCase().includes(b.toLowerCase().slice(0, 80))) return a;
  return `${a}\n${b}`;
}

function mergeArrayField(existing, incoming) {
  const existingArr = Array.isArray(existing) ? existing : [];
  const incomingArr = Array.isArray(incoming) ? incoming : [];
  const normalized = new Set(existingArr.map((item) => String(item).trim().toLowerCase()).filter(Boolean));
  const additions = incomingArr.filter((item) => item && !normalized.has(String(item).trim().toLowerCase()));
  return [...existingArr, ...additions];
}

function mergeProjectStates(current, incoming) {
  if (!incoming) return current;
  const textFields = ['problem', 'method', 'timeline', 'evaluation', 'resources', 'references'];
  const next = { ...current };
  if (!next.title && incoming.title) next.title = String(incoming.title || '').trim();
  if (!next.topic && incoming.topic) next.topic = String(incoming.topic || '').trim();
  textFields.forEach((field) => {
    const val = String(incoming[field] || '').trim();
    if (val) next[field] = mergeTextField(current[field], val);
  });
  return next;
}

function suggestionIsAccepted(projectFieldValue, suggestionValue) {
  const field = String(projectFieldValue || '').toLowerCase();
  const val = String(suggestionValue || '').toLowerCase().slice(0, 100).trim();
  return val.length > 10 && field.includes(val);
}

function findRelevantEvidence(claim, citationBank) {
  const stopwords = new Set(['about', 'which', 'their', 'there', 'these', 'those', 'where', 'while', 'other', 'between', 'through', 'during', 'before', 'after', 'could', 'would', 'should', 'might', 'have', 'this', 'that', 'with', 'from', 'they', 'been', 'were', 'will', 'more', 'than', 'into', 'also', 'several', 'particularly', 'concerning', 'existing', 'research', 'study', 'studies', 'paper', 'work']);
  const claimWords = claim.toLowerCase().split(/\W+/).filter((w) => w.length > 4 && !stopwords.has(w));
  if (!claimWords.length) return [];
  return citationBank
    .map((entry) => {
      const haystack = [...(entry.supports || []), entry.evidenceText || '', entry.title || ''].join(' ').toLowerCase();
      const score = claimWords.filter((w) => haystack.includes(w)).length;
      return { entry, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(({ entry }) => entry);
}

// Locate a claim string inside LaTeX source. Returns { start, end, method } or null.
// Tries three strategies: exact substring → whitespace-normalised regex → key-word window.
// The key-word window handles cases where the LLM stripped LaTeX commands (\textbf{}, etc.)
// or slightly paraphrased the claim text.
function findClaimRange(claim, latex) {
  // 1. Exact substring
  const exactIdx = latex.indexOf(claim);
  if (exactIdx !== -1) return { start: exactIdx, end: exactIdx + claim.length, method: 'exact' };

  // 2. Whitespace / newline-normalised regex
  const wsEsc = claim.trim()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
  const wsMatch = new RegExp(wsEsc).exec(latex);
  if (wsMatch) return { start: wsMatch.index, end: wsMatch.index + wsMatch[0].length, method: 'whitespace' };

  // 3. Key-word window: find 3+ distinctive words from the claim in sequence
  const trivial = /^(their|there|these|those|about|which|where|when|would|could|should|might|being|having|doing|after|before|while|since|other|within|between|through|against|during|every|under|above|below|around|another|because|however|although|without|whether|therefore|performance|proposed|present|approach|method|system|model|based|using|results|paper|work|study|shows|shown)$/;
  const words = (claim.toLowerCase().match(/\b[a-zA-Z]{5,}\b/g) || []).filter(w => !trivial.test(w));
  for (let n = Math.min(words.length, 5); n >= 3; n--) {
    const pat = words.slice(0, n)
      .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[\\s\\S]{1,80}');
    const km = new RegExp(pat, 'i').exec(latex);
    if (km) return { start: km.index, end: km.index + km[0].length, method: 'fuzzy' };
  }

  return null;
}

// Expand a matched range outward to the nearest sentence boundaries.
// Returns the full sentence substring from latex (exact, ready for indexOf).
function expandToSentence(latex, start, end) {
  let sentStart = 0;
  for (let i = start - 1; i >= Math.max(0, start - 600); i--) {
    if (i === 0) { sentStart = 0; break; }
    if ((latex[i] === '.' || latex[i] === '!' || latex[i] === '?') && /[ \t\n]/.test(latex[i + 1] || ' ')) {
      sentStart = i + 1;
      while (sentStart < start && /[ \t\n]/.test(latex[sentStart])) sentStart++;
      break;
    }
    if (latex[i] === '\n' && i > 0 && latex[i - 1] === '\n') { sentStart = i + 1; break; }
  }

  let sentEnd = end;
  for (let i = end; i < Math.min(latex.length, end + 600); i++) {
    if ((latex[i] === '.' || latex[i] === '!' || latex[i] === '?') && /[ \t\n]/.test(latex[i + 1] || ' ')) {
      sentEnd = i + 1;
      break;
    }
    if (latex[i] === '\n' && i + 1 < latex.length && latex[i + 1] === '\n') { sentEnd = i; break; }
  }

  return latex.slice(sentStart, sentEnd);
}

function isAbortError(error) {
  return error?.name === 'AbortError' || error?.message === 'The user aborted a request.';
}

function computeChangedFields(before, after) {
  const fields = ['title', 'topic', 'problem', 'method', 'timeline', 'evaluation', 'resources', 'references'];
  return fields.filter((field) => {
    const a = String(before[field] || '').trim();
    const b = String(after[field] || '').trim();
    return b && b !== a;
  });
}

export default App;
