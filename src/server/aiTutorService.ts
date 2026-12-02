import { GoogleGenAI, FinishReason, type GenerateContentResponse } from '@google/genai';
import type { Course, PDFDocument, TutorMessage } from '../types/index.ts';
import {
  isGeminiModelOnCooldown,
  isGeminiQuotaError,
  markGeminiModelCooldown,
} from './videoRecommendationService.ts';

export type TutorIntent =
  | 'greeting_casual'
  | 'follow_up_history_recall'
  | 'follow_up_simpler'
  | 'follow_up_more_detail'
  | 'summary'
  | 'simple_factual'
  | 'beginner_explanation'
  | 'technical_comparison'
  | 'code_generation'
  | 'educational_step_by_step'
  | 'detailed_structured'
  | 'general_assistant';

export type ExplanationMode = 'simple' | 'detailed' | 'practical';

export type TutorErrorCode =
  | 'MISSING_API_KEY'
  | 'INVALID_API_KEY'
  | 'QUOTA_EXCEEDED'
  | 'MODEL_UNAVAILABLE'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'EMPTY_RESPONSE'
  | 'CONTENT_BLOCKED'
  | 'ABORTED';

export class TutorServiceError extends Error {
  public readonly code: TutorErrorCode;
  public readonly statusCode: number;
  public readonly retryable: boolean;

  constructor(
    code: TutorErrorCode,
    message: string,
    statusCode: number,
    retryable = false
  ) {
    super(message);
    this.name = 'TutorServiceError';
    this.code = code;
    this.statusCode = statusCode;
    this.retryable = retryable;
  }
}

export interface TutorCourseContext {
  courseId: string;
  courseTitle: string;
  courseCategory?: string;
  chapterTitle?: string;
  chapterDescription?: string;
  learningObjectives?: string[];
  chapterNotes?: string;
  studyMaterialSummary?: string;
}

export interface TutorReplyInput {
  question: string;
  explanationMode?: ExplanationMode;
  codeContext?: string;
  historyMessages?: TutorMessage[];
  courseContext?: TutorCourseContext | null;
  regenerate?: boolean;
  modePreference?: 'general' | 'course';
  signal?: AbortSignal;
}

export interface TutorReplyResult {
  response: string;
  intent: TutorIntent;
  explanationMode: ExplanationMode;
  usedCourseContext: boolean;
  provider: 'gemini';
  model: string;
}

export interface GeminiHealthStatus {
  configured: boolean;
  connected: boolean;
  model: string;
  code?: TutorErrorCode;
  message: string;
  checkedAt: string;
}

export const DEFAULT_TUTOR_MODEL = 'gemini-3.5-flash-lite';
export const TUTOR_FALLBACK_MODEL = 'gemini-3.1-flash-lite';
export const TUTOR_MODEL_CANDIDATES = [DEFAULT_TUTOR_MODEL, TUTOR_FALLBACK_MODEL] as const;
const TUTOR_REQUEST_TIMEOUT_MS = 45000;
const MAX_HISTORY_TURNS = 24;

// ---------------------------------------------------------------------------
// 1. Strict Backend Gemini Key & Client Initialization
// ---------------------------------------------------------------------------

const PLACEHOLDER_KEY_PATTERNS = [
  'MY_GEMINI_API_KEY',
  'your_gemini_api_key_here',
  'your_gemini_api_key',
  'YOUR_API_KEY',
  'REPLACE_ME',
];

export function getConfiguredGeminiKey(envSource: NodeJS.ProcessEnv = process.env): string {
  const raw = (envSource.GEMINI_API_KEY || '').trim();
  if (!raw || raw.length < 10) return '';
  if (
    PLACEHOLDER_KEY_PATTERNS.some(
      (p) => raw.toLowerCase() === p.toLowerCase() || raw.toLowerCase().includes('your_gemini_api_key')
    )
  ) {
    return '';
  }
  return raw;
}

export function createGeminiClient(apiKeyOverride?: string): GoogleGenAI {
  const key = (apiKeyOverride ?? getConfiguredGeminiKey()).trim();
  if (!key) {
    throw new TutorServiceError(
      'MISSING_API_KEY',
      'GEMINI_API_KEY is not configured on the backend. Add your Gemini API key as the GEMINI_API_KEY secret in Settings > Secrets, then retry.',
      503,
      false
    );
  }

  return new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export function classifyGeminiError(err: unknown): TutorServiceError {
  if (err instanceof TutorServiceError) {
    return err;
  }

  const anyErr = err as any;
  const rawMsg = String(anyErr?.message || anyErr || '').trim();
  const lower = rawMsg.toLowerCase();
  const status = Number(anyErr?.status || anyErr?.statusCode || anyErr?.code || 0);

  if (anyErr?.name === 'AbortError' || lower.includes('aborted')) {
    return new TutorServiceError('ABORTED', 'Generation stopped by user.', 499, false);
  }

  if (
    lower.includes('api key not valid') ||
    lower.includes('api_key_invalid') ||
    lower.includes('invalid api key') ||
    lower.includes('permission_denied') ||
    status === 401 ||
    status === 403 ||
    (status === 400 && lower.includes('api key'))
  ) {
    return new TutorServiceError(
      'INVALID_API_KEY',
      'The configured GEMINI_API_KEY was rejected by Google Gemini. Verify that your GEMINI_API_KEY secret in Settings > Secrets is valid and active.',
      401,
      false
    );
  }

  if (isGeminiQuotaError(err) || status === 429 || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return new TutorServiceError(
      'QUOTA_EXCEEDED',
      'Gemini API rate limit or quota was exceeded for this key. Wait a moment or check your Gemini API quota/billing, then retry.',
      429,
      true
    );
  }

  if (
    status === 404 ||
    (lower.includes('model') && (lower.includes('not found') || lower.includes('not supported') || lower.includes('unavailable')))
  ) {
    return new TutorServiceError(
      'MODEL_UNAVAILABLE',
      `The Gemini model "${DEFAULT_TUTOR_MODEL}" is currently unavailable for this API key or region.`,
      502,
      true
    );
  }

  if (lower.includes('timeout') || lower.includes('timed out') || status === 504) {
    return new TutorServiceError(
      'TIMEOUT',
      'Google Gemini took too long to respond. Please retry your request.',
      504,
      true
    );
  }

  if (
    lower.includes('fetch failed') ||
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('network')
  ) {
    return new TutorServiceError(
      'NETWORK_ERROR',
      'Network error communicating with Google Gemini API. Check internet access and try again.',
      502,
      true
    );
  }

  return new TutorServiceError(
    'NETWORK_ERROR',
    rawMsg ? `Gemini API error: ${rawMsg.slice(0, 220)}` : 'Unexpected error communicating with Google Gemini API.',
    502,
    true
  );
}

export async function verifyGeminiConnection(
  aiClient?: GoogleGenAI | null,
  options: { liveProbe?: boolean } = {}
): Promise<GeminiHealthStatus> {
  const checkedAt = new Date().toISOString();
  const key = getConfiguredGeminiKey();

  if (!key && !aiClient) {
    return {
      configured: false,
      connected: false,
      model: DEFAULT_TUTOR_MODEL,
      code: 'MISSING_API_KEY',
      message: 'GEMINI_API_KEY is missing. Add GEMINI_API_KEY in Settings > Secrets to enable AI Tutor.',
      checkedAt,
    };
  }

  if (!options.liveProbe) {
    return {
      configured: true,
      connected: true,
      model: DEFAULT_TUTOR_MODEL,
      message: 'GEMINI_API_KEY is configured on the backend.',
      checkedAt,
    };
  }

  const client = aiClient || createGeminiClient(key);
  let lastClassified: TutorServiceError | null = null;
  let sawEmptyResponse = false;

  for (const candidateModel of TUTOR_MODEL_CANDIDATES) {
    if (isGeminiModelOnCooldown(candidateModel)) {
      continue;
    }
    try {
      const res = await callWithTimeout(
        client.models.generateContent({
          model: candidateModel,
          contents: 'Reply with OK.',
        }),
        15000
      );
      const text = (res?.text || '').trim();
      if (!text) {
        sawEmptyResponse = true;
        continue;
      }
      return {
        configured: true,
        connected: true,
        model: candidateModel,
        message: `Connected cleanly to ${candidateModel}.`,
        checkedAt,
      };
    } catch (err) {
      console.warn(
        `[verifyGeminiConnection] Live probe failed on ${candidateModel}:`,
        (err as any)?.status || '',
        (err as any)?.message || err
      );
      const classified = classifyGeminiError(err);
      lastClassified = classified;
      if (classified.code === 'QUOTA_EXCEEDED' || classified.code === 'MODEL_UNAVAILABLE') {
        markGeminiModelCooldown(candidateModel, err);
        continue;
      }
      break;
    }
  }

  if (lastClassified) {
    return {
      configured: true,
      connected: false,
      model: DEFAULT_TUTOR_MODEL,
      code: lastClassified.code,
      message: lastClassified.message,
      checkedAt,
    };
  }

  if (sawEmptyResponse) {
    return {
      configured: true,
      connected: false,
      model: DEFAULT_TUTOR_MODEL,
      code: 'EMPTY_RESPONSE',
      message: 'Gemini responded with empty text during connection verification.',
      checkedAt,
    };
  }

  return {
    configured: true,
    connected: false,
    model: DEFAULT_TUTOR_MODEL,
    code: 'QUOTA_EXCEEDED',
    message: 'Gemini API rate limit or quota was exceeded for available models. Wait briefly and retry.',
    checkedAt,
  };
}

// ---------------------------------------------------------------------------
// 2. Question Intent & Course Context Relevance Classification
// ---------------------------------------------------------------------------

export function classifyTutorIntent(
  question: string,
  explanationMode: ExplanationMode = 'simple',
  historyMessages: TutorMessage[] = []
): TutorIntent {
  const q = (question || '').trim();
  const qLower = q.toLowerCase().replace(/[?.,!~]+$/g, '').trim();
  const collapsed = qLower
    .replace(/(.)\1{2,}/g, '$1$1')
    .replace(/^(h+)i+$/i, 'hi')
    .replace(/^(h+)e+y+$/i, 'hey');

  if (
    /^(h+i+|h+e+y+|h+e+l+l*o+|h+o+l+a+|howdy|greetings|sup|yo|what'?s\s*up|hiya|namaste|vanakkam)\b/i.test(qLower) ||
    /^(good\s+(morning|afternoon|evening|day|night))\b/i.test(qLower) ||
    /^(hi|hello|hey|greetings|hola)$/i.test(collapsed) ||
    /^(how are you|how are you doing|how's it going|how are things|how do you do|how r u)\b/i.test(qLower) ||
    /^(thank you|thanks|thx|thank you so much|many thanks|appreciate it|thank u|ty)\b/i.test(qLower) ||
    /^(bye|goodbye|see you|cya|take care|have a good day|good night|bye bye|byebye)\b/i.test(qLower)
  ) {
    return 'greeting_casual';
  }

  if (
    /\bwhat\s+did\s+i\s+(just\s+)?ask(\s+you)?\b/i.test(qLower) ||
    /\bwhat\s+was\s+my\s+(last|previous)\s+(question|message|query)\b/i.test(qLower) ||
    /\brepeat\s+my\s+(last|previous)\s+(question|message)\b/i.test(qLower) ||
    /\bwhat\s+were\s+we\s+talking\s+about\b/i.test(qLower)
  ) {
    return 'follow_up_history_recall';
  }

  if (
    /\b(make|explain|say|put)\s+(your\s+)?(previous|last|that|this)?\s*(answer|explanation|response|it)?\s*(much\s+)?(simpler|easier|shorter|brief|concise)\b/i.test(qLower) ||
    /^(simpler|simplify(\s+that|\s+this|\s+it)?|eli5|too\s+(complex|long|hard|technical)|explain\s+again\s+simply)$/i.test(qLower) ||
    /\bexplain\s+(the\s+)?previous\s+answer\s+in\s+(simpler|simple|easy)\b/i.test(qLower)
  ) {
    return 'follow_up_simpler';
  }

  const hasHistory = historyMessages.some((m) => m.role === 'user' || (m.role === 'assistant' && !m.id.startsWith('welcome')));
  if (
    hasHistory &&
    (
      /\bexplain\s+(this|that|it)\s+in\s+(more\s+)?detail\b/i.test(qLower) ||
      /\b(go|dive)\s+deeper\b/i.test(qLower) ||
      /\btell\s+me\s+more(\s+about\s+(this|that|it))?\b/i.test(qLower) ||
      /\bmore\s+detail(s)?(\s+please)?\b/i.test(qLower) ||
      /\belaborate(\s+on\s+(this|that|it))?\b/i.test(qLower) ||
      /\bexpand\s+on\s+(this|that|it)\b/i.test(qLower)
    )
  ) {
    return 'follow_up_more_detail';
  }

  if (
    /^(summarize|summarise|summary|tldr|tl;dr|key\s+points|main\s+points|bullet\s+points|brief\s+summary)\b/i.test(qLower) ||
    /\bgive\s+(me\s+)?(only\s+)?(the\s+)?(important|key|main)\s+points\b/i.test(qLower)
  ) {
    return 'summary';
  }

  if (
    explanationMode === 'practical' ||
    /\b(write\s+(?:a|an|me)?\s*(?:[a-z0-9+#.-]+\s+)?(program|code|function|script|query|sql|class|website|app|html|react)|code\s+example|debug|fix\s+(this|my)\s+code|implement\b|interview\s+questions?|help\s+me\s+(create|build)\s+a?\s*(website|app|project))\b/i.test(qLower)
  ) {
    return 'code_generation';
  }

  if (
    /\b(in\s+simple\s+terms?|simple\s+words|easy\s+english|for\s+beginners?|like\s+i'?m\s+5|eli5|layman|simply\s+explain|from\s+the\s+beginning)\b/i.test(qLower)
  ) {
    return 'beginner_explanation';
  }

  if (
    explanationMode === 'detailed' ||
    /\b(in\s+detail|detailed\s+explanation|comprehensive|deep\s+dive|thoroughly|complete\s+guide|architecture\s+of|everything\s+about)\b/i.test(qLower)
  ) {
    return 'detailed_structured';
  }

  if (
    /\b(difference\s+between|compare|comparison|versus|\bvs\.?\b|distinguish\s+between)\b/i.test(qLower)
  ) {
    return 'technical_comparison';
  }

  if (
    /\b(with\s+(?:an?\s+)?(?:[a-z0-9-]+\s+)?examples?|step\s+by\s+step|how\s+does\s+.*\s+work|how\s+to\s+learn|teach\s+me|explain\s+how)\b/i.test(qLower)
  ) {
    return 'educational_step_by_step';
  }

  const wordCount = qLower.split(/\s+/).filter(Boolean).length;
  if (
    wordCount <= 16 &&
    (
      /^(what\s+is|who\s+is|where\s+is|when\s+was|how\s+much|how\s+many|define|meaning\s+of)\b/i.test(qLower) ||
      /\b(today'?s\s+date|current\s+date|current\s+time|normal\s+daily|water\s+intake|capital\s+of|boiling\s+point|population\s+of|speed\s+of\s+light)\b/i.test(qLower)
    )
  ) {
    return 'simple_factual';
  }

  return 'general_assistant';
}

const STOP_WORDS = new Set([
  'the', 'is', 'a', 'an', 'of', 'in', 'on', 'for', 'to', 'and', 'or', 'what', 'how', 'why',
  'when', 'where', 'which', 'who', 'can', 'you', 'me', 'my', 'your', 'with', 'between',
  'explain', 'define', 'tell', 'about', 'give', 'this', 'that', 'it', 'simple', 'detail',
  'terms', 'previous', 'message', 'answer', 'more', 'example', 'examples', 'difference',
  'normal', 'daily', 'person', 'people', 'human', 'much', 'many', 'need', 'needs', 'good',
  'best', 'basic', 'basics', 'help', 'please', 'know', 'want', 'make', 'made', 'today', 'date',
]);

function extractKeywords(text: string): string[] {
  return Array.from(
    new Set(
      (text || '')
        .toLowerCase()
        .replace(/[^a-z0-9+#.\s-]/g, ' ')
        .split(/\s+/)
        .map((w) => w.trim())
        .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
    )
  );
}

export function isQuestionRelevantToCourse(
  question: string,
  courseContext?: TutorCourseContext | null,
  historyMessages: TutorMessage[] = []
): boolean {
  if (!courseContext || !courseContext.courseId || courseContext.courseId === 'general') {
    return false;
  }

  const qLower = question.toLowerCase();
  if (/\b(this\s+course|this\s+chapter|this\s+lesson|this\s+lecture|syllabus|notes|uploaded\s+pdf|material)\b/i.test(qLower)) {
    return true;
  }

  const courseCorpus = [
    courseContext.courseTitle,
    courseContext.courseCategory,
    courseContext.chapterTitle,
    courseContext.chapterDescription,
    ...(courseContext.learningObjectives || []),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  const courseKeywords = extractKeywords(courseCorpus);
  const questionKeywords = extractKeywords(question);

  const tokensMatch = (a: string, b: string) =>
    a === b ||
    `${a}s` === b ||
    `${b}s` === a ||
    `${a}es` === b ||
    `${b}es` === a;

  const overlap = questionKeywords.some((qk) =>
    courseKeywords.some((ck) => tokensMatch(qk, ck))
  );
  if (overlap) return true;

  const intent = classifyTutorIntent(question, 'simple', historyMessages);
  if (intent === 'follow_up_more_detail' || intent === 'follow_up_simpler') {
    const lastUserTurn = [...historyMessages].reverse().find((m) => m.role === 'user');
    if (lastUserTurn) {
      const prevKeywords = extractKeywords(lastUserTurn.content);
      return prevKeywords.some((pk) =>
        courseKeywords.some((ck) => tokensMatch(pk, ck))
      );
    }
  }

  return false;
}

export function buildTutorCourseContext(
  course: Course | null | undefined,
  chapterTitle = '',
  userPDFs: PDFDocument[] = []
): TutorCourseContext | null {
  if (!course) return null;

  const normalizedTarget = (chapterTitle || '').toLowerCase();
  const currentChapter =
    course.chapters?.find(
      (ch) =>
        normalizedTarget &&
        (ch.title.toLowerCase().includes(normalizedTarget) ||
          normalizedTarget.includes(ch.title.toLowerCase()) ||
          `day ${ch.chapterNumber}: ${ch.title}`.toLowerCase() === normalizedTarget)
    ) || course.chapters?.[0];

  const sectionNotes =
    currentChapter?.content?.sections
      ?.map((s) => `[${s.title}]: ${s.content}`)
      .join('\n') || '';

  const coursePdfSummaries =
    course.pdfSources?.map((p) => `${p.fileName}: ${p.summary}`) || [];
  const matchingUploadedPdfs = userPDFs
    .filter((doc) => {
      const courseSourceMatch = course.pdfSources?.some((s) => s.fileName === doc.fileName);
      if (courseSourceMatch) return true;
      const docText = `${doc.fileName} ${doc.summary}`.toLowerCase();
      return extractKeywords(course.title).some((kw) => docText.includes(kw));
    })
    .map((doc) => `${doc.fileName}: ${doc.summary || doc.extractedText.slice(0, 400)}`);
  const pdfSummary = Array.from(new Set([...coursePdfSummaries, ...matchingUploadedPdfs])).join('\n');

  return {
    courseId: course.id,
    courseTitle: course.title,
    courseCategory: course.category,
    chapterTitle: currentChapter?.title || chapterTitle || '',
    chapterDescription: currentChapter?.description || '',
    learningObjectives: currentChapter?.learningObjectives || [],
    chapterNotes: [currentChapter?.content?.introduction, sectionNotes]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 2600),
    studyMaterialSummary: pdfSummary.slice(0, 1500),
  };
}

// ---------------------------------------------------------------------------
// 3. System Instruction & Multi-Turn History Preparation
// ---------------------------------------------------------------------------

function buildIntentStyleDirective(intent: TutorIntent, explanationMode: ExplanationMode): string {
  switch (intent) {
    case 'greeting_casual':
      return 'Respond warmly, naturally, and concisely in 1-2 sentences like ChatGPT. Never dump headings or unsolicited lessons.';
    case 'simple_factual':
      return 'Answer clearly and directly in 2-5 concise sentences. State the exact answer first without padding or unrelated trivia.';
    case 'beginner_explanation':
      return 'Teach from first principles using easy everyday English, a relatable real-world analogy, and clear short paragraphs.';
    case 'educational_step_by_step':
      return 'Explain step by step in logical order with a concrete, intuitive real-world example.';
    case 'technical_comparison':
      return 'Provide a crisp, technically accurate comparison covering key differences, strengths, and practical usage.';
    case 'detailed_structured':
      return 'Give a comprehensive, well-structured explanation using clear markdown headings, core mechanisms, and concrete examples.';
    case 'summary':
      return 'Provide ONLY the essential key points in clean bullet form.';
    case 'code_generation':
      return 'Provide clean, complete, runnable code in fenced markdown blocks (```language), explain how it works concisely, and include complexity/edge cases when helpful.';
    case 'follow_up_simpler':
      return 'Rewrite and explain the exact topic from the prior assistant turn in much simpler, plain everyday English.';
    case 'follow_up_more_detail':
      return 'Expand deeply on the exact topic discussed in the immediately preceding turns with architecture, edge cases, and examples.';
    case 'follow_up_history_recall':
      return 'Check the provided conversation history accurately and quote or state what the user asked previously.';
    case 'general_assistant':
    default:
      return explanationMode === 'detailed'
        ? 'Provide a thorough, well-organized explanation with clear headings.'
        : explanationMode === 'practical'
        ? 'Prioritize actionable steps, real examples, or runnable code.'
        : 'Respond naturally like an intelligent general-purpose AI assistant—concise for quick questions, rich and structured for complex topics.';
  }
}

export function buildChatSystemInstruction(params: {
  intent: TutorIntent;
  explanationMode: ExplanationMode;
  courseContext?: TutorCourseContext | null;
  useCourseContext: boolean;
  now?: Date;
}): string {
  const now = params.now || new Date();
  const isoTimestamp = now.toISOString();
  const formattedLocalDate = now.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  const formattedUtcTime = now.toUTCString();

  const modeDirective =
    params.explanationMode === 'simple'
      ? 'Style preference: approachable, natural, plain English.'
      : params.explanationMode === 'detailed'
      ? 'Style preference: deep, comprehensive, academically rigorous with clear headings.'
      : 'Style preference: hands-on, code-first, practical implementation.';

  const intentDirective = buildIntentStyleDirective(params.intent, params.explanationMode);

  const courseSection =
    params.useCourseContext && params.courseContext
      ? `\nACTIVE COURSE / LESSON CONTEXT (use because the user's question relates to this course or uploaded material):
- Course: "${params.courseContext.courseTitle}" (${params.courseContext.courseCategory || 'General'})
- Chapter: "${params.courseContext.chapterTitle || 'General'}"
${params.courseContext.chapterDescription ? `- Chapter Overview: ${params.courseContext.chapterDescription}` : ''}
${params.courseContext.learningObjectives?.length ? `- Learning Objectives: ${params.courseContext.learningObjectives.slice(0, 5).join('; ')}` : ''}
${params.courseContext.chapterNotes ? `- Lesson Notes Excerpt:\n${params.courseContext.chapterNotes.slice(0, 2200)}` : ''}
${params.courseContext.studyMaterialSummary ? `- Uploaded Study Materials Summary:\n${params.courseContext.studyMaterialSummary.slice(0, 1200)}` : ''}
GROUNDING RULE: Use these course materials when relevant, and never invent or claim facts as coming from the PDF/notes if not shown above.`
      : `\nASSISTANT CONTEXT MODE: General-purpose AI assistant. Answer the user's exact question directly on its own subject without forcing course subjects into unrelated queries.`;

  return `You are AlphaWave AI Tutor — a capable, ChatGPT-grade general-purpose AI assistant and personal mentor built into AlphaWave AI.

AUTHORITATIVE SERVER DATE & TIME:
- Current Date: ${formattedLocalDate}
- UTC Timestamp: ${formattedUtcTime} (ISO: ${isoTimestamp})
(Use this exact date/time if the user asks for today's date, current day/year, or time calculations.)

CAPABILITIES & BEHAVIOR:
1. Handle ANY subject naturally: general knowledge, education, programming & debugging, mathematics, science & technology, logical reasoning, writing & communication, career guidance, creative brainstorming, and everyday questions.
2. Adaptive Depth:
   - Short greetings or simple factual questions -> direct, natural, concise (typically 1-5 sentences).
   - Explanations, coding, projects, or deep technical questions -> give complete, thorough answers with markdown formatting, clean headings, bullet lists, and fenced code blocks (\`\`\`python, \`\`\`tsx, etc.).
   - Follow-ups -> rely closely on the conversation history turns.
3. Honesty About Live Web Data:
   - You do NOT have live web browsing/search unless explicitly provided in the prompt. If asked for breaking news, live sports scores, real-time stock prices, or current local weather, be honest that you don't have live internet feed access rather than guessing or inventing figures.
4. Accuracy: Never fabricate facts or invent quotes from uploaded study materials.

TURN GUIDANCE:
- ${intentDirective}
- ${modeDirective}${courseSection}`;
}

export interface GeminiHistoryEntry {
  role: 'user' | 'model';
  parts: Array<{ text: string }>;
}

export function buildGeminiHistory(historyMessages: TutorMessage[] = []): GeminiHistoryEntry[] {
  const clean = historyMessages.filter(
    (m) => m && !m.isError && !String(m.id || '').startsWith('welcome') && String(m.content || '').trim().length > 0
  );

  // Preserve earliest 2 context turns + most recent sliding window if conversation gets very long
  const selected =
    clean.length <= MAX_HISTORY_TURNS
      ? clean
      : [...clean.slice(0, 2), ...clean.slice(-(MAX_HISTORY_TURNS - 2))];

  const rawEntries: GeminiHistoryEntry[] = selected.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [
      {
        text:
          m.content.trim() +
          (m.codeSnippet ? `\n\n\`\`\`\n${m.codeSnippet}\n\`\`\`` : ''),
      },
    ],
  }));

  // Ensure strictly alternating / valid starting role for Gemini chat history (starts with user if non-empty)
  const normalized: GeminiHistoryEntry[] = [];
  for (const entry of rawEntries) {
    if (normalized.length === 0 && entry.role !== 'user') {
      continue;
    }
    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === entry.role) {
      prev.parts[0].text += `\n\n${entry.parts[0].text}`;
    } else {
      normalized.push(entry);
    }
  }
  return normalized;
}

function buildUserPromptMessage(input: TutorReplyInput): string {
  const base = input.question.trim();
  const codeBlock = input.codeContext?.trim()
    ? `\n\nAttached Code Context:\n\`\`\`\n${input.codeContext.trim()}\n\`\`\``
    : '';
  const regenNote = input.regenerate
    ? '\n\n(Note: Please provide a fresh, high-clarity response to the user prompt.)'
    : '';
  return `${base}${codeBlock}${regenNote}`;
}

// ---------------------------------------------------------------------------
// 4. Primary Strict Gemini Orchestrator (Non-Streaming + True SSE Streaming)
// ---------------------------------------------------------------------------

const BLOCKED_FINISH_REASONS = new Set<string>([
  FinishReason.SAFETY,
  FinishReason.RECITATION,
  FinishReason.BLOCKLIST,
  FinishReason.PROHIBITED_CONTENT,
  FinishReason.SPII,
  FinishReason.IMAGE_SAFETY,
]);

export function extractGeminiResponseText(
  response: Pick<GenerateContentResponse, 'text' | 'candidates' | 'promptFeedback'> | null | undefined
): { text: string; finishReason?: string } {
  if (!response) {
    throw new TutorServiceError(
      'EMPTY_RESPONSE',
      'Gemini returned no response payload. Please retry.',
      502,
      true
    );
  }

  const promptBlockReason = response.promptFeedback?.blockReason;
  if (promptBlockReason) {
    throw new TutorServiceError(
      'CONTENT_BLOCKED',
      `Your prompt could not be answered due to Gemini safety policy (${promptBlockReason}). Please rephrase your question.`,
      422,
      false
    );
  }

  const firstCandidate = response.candidates?.[0];
  const finishReason = firstCandidate?.finishReason;

  // 1. Primary official @google/genai getter
  let extracted = typeof response.text === 'string' ? response.text : '';

  // 2. Fallback inspect candidate content.parts (ignoring thought parts)
  if (!extracted && Array.isArray(firstCandidate?.content?.parts)) {
    extracted = firstCandidate.content.parts
      .filter((p: any) => typeof p?.text === 'string' && !p?.thought)
      .map((p: any) => p.text)
      .join('');
  }

  const trimmed = extracted.trim();
  if (!trimmed) {
    if (finishReason && BLOCKED_FINISH_REASONS.has(finishReason)) {
      throw new TutorServiceError(
        'CONTENT_BLOCKED',
        `Gemini blocked generating a reply (${finishReason}). Try rephrasing your question.`,
        422,
        false
      );
    }
    throw new TutorServiceError(
      'EMPTY_RESPONSE',
      finishReason
        ? `Gemini returned an empty response (finish reason: ${finishReason}). Please retry.`
        : 'Gemini returned an empty response. Please retry your question.',
      502,
      true
    );
  }

  return { text: trimmed, finishReason };
}

async function callWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(
        () =>
          reject(
            new TutorServiceError(
              'TIMEOUT',
              `AI Tutor timed out after ${Math.round(timeoutMs / 1000)}s.`,
              504,
              true
            )
          ),
        timeoutMs
      )
    ),
  ]);
}

function prepareGeminiContext(input: TutorReplyInput, aiClient?: GoogleGenAI | null) {
  const client = aiClient || createGeminiClient();
  const explanationMode: ExplanationMode = input.explanationMode || 'simple';
  const history = (input.historyMessages || []).filter((m) => !m.isError);
  const intent = classifyTutorIntent(input.question, explanationMode, history);

  const usedCourseContext =
    input.modePreference === 'general'
      ? false
      : input.modePreference === 'course' && Boolean(input.courseContext?.courseId && input.courseContext.courseId !== 'general')
      ? true
      : isQuestionRelevantToCourse(input.question, input.courseContext, history);

  const systemInstruction = buildChatSystemInstruction({
    intent,
    explanationMode,
    courseContext: input.courseContext,
    useCourseContext: usedCourseContext,
  });

  const geminiHistory = buildGeminiHistory(history);
  const userPrompt = buildUserPromptMessage(input);

  return {
    client,
    explanationMode,
    intent,
    usedCourseContext,
    systemInstruction,
    geminiHistory,
    userPrompt,
    model: DEFAULT_TUTOR_MODEL,
  };
}

export async function generateTutorReply(
  input: TutorReplyInput,
  aiClient?: GoogleGenAI | null
): Promise<TutorReplyResult> {
  const ctx = prepareGeminiContext(input, aiClient);
  const candidateModels = TUTOR_MODEL_CANDIDATES.filter((m) => !isGeminiModelOnCooldown(m));

  if (candidateModels.length === 0) {
    throw new TutorServiceError(
      'QUOTA_EXCEEDED',
      'Gemini API is temporarily rate-limited across available models. Wait briefly and retry.',
      429,
      true
    );
  }

  let lastErr: TutorServiceError | null = null;

  for (const modelName of candidateModels) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const chat = ctx.client.chats.create({
          model: modelName,
          history: ctx.geminiHistory,
          config: {
            systemInstruction: ctx.systemInstruction,
          },
        });

        const response = await callWithTimeout(
          chat.sendMessage({
            message: ctx.userPrompt,
            config: input.signal ? { abortSignal: input.signal } : undefined,
          }),
          TUTOR_REQUEST_TIMEOUT_MS
        );

        const { text } = extractGeminiResponseText(response);

        return {
          response: text,
          intent: ctx.intent,
          explanationMode: ctx.explanationMode,
          usedCourseContext: ctx.usedCourseContext,
          provider: 'gemini',
          model: modelName,
        };
      } catch (err) {
        const classified = classifyGeminiError(err);
        lastErr = classified;
        if (classified.code === 'QUOTA_EXCEEDED' || classified.code === 'MODEL_UNAVAILABLE') {
          markGeminiModelCooldown(modelName, err);
          break; // try next fallback model immediately
        }
        if (
          attempt === 0 &&
          classified.retryable &&
          classified.code !== 'TIMEOUT' &&
          !input.signal?.aborted
        ) {
          continue;
        }
        throw classified;
      }
    }
  }

  throw lastErr || new TutorServiceError('NETWORK_ERROR', 'Unable to reach Gemini API.', 502, true);
}

export interface StreamTutorCallbacks {
  onMeta?: (meta: {
    intent: TutorIntent;
    explanationMode: ExplanationMode;
    usedCourseContext: boolean;
    model: string;
  }) => void;
  onChunk: (chunkText: string, accumulatedText: string) => void;
}

export async function streamTutorReply(
  input: TutorReplyInput,
  callbacks: StreamTutorCallbacks,
  aiClient?: GoogleGenAI | null
): Promise<TutorReplyResult> {
  const ctx = prepareGeminiContext(input, aiClient);
  const candidateModels = TUTOR_MODEL_CANDIDATES.filter((m) => !isGeminiModelOnCooldown(m));

  if (candidateModels.length === 0) {
    throw new TutorServiceError(
      'QUOTA_EXCEEDED',
      'Gemini API is temporarily rate-limited across available models. Wait briefly and retry.',
      429,
      true
    );
  }

  let lastErr: TutorServiceError | null = null;

  for (const modelName of candidateModels) {
    let fullText = '';
    try {
      const chat = ctx.client.chats.create({
        model: modelName,
        history: ctx.geminiHistory,
        config: {
          systemInstruction: ctx.systemInstruction,
        },
      });

      const stream = await callWithTimeout(
        chat.sendMessageStream({
          message: ctx.userPrompt,
          config: input.signal ? { abortSignal: input.signal } : undefined,
        }),
        TUTOR_REQUEST_TIMEOUT_MS
      );

      let metaSent = false;
      const ensureMetaSent = () => {
        if (!metaSent) {
          metaSent = true;
          callbacks.onMeta?.({
            intent: ctx.intent,
            explanationMode: ctx.explanationMode,
            usedCourseContext: ctx.usedCourseContext,
            model: modelName,
          });
        }
      };

      let lastFinishReason: string | undefined;
      let promptBlockReason: string | undefined;

      for await (const chunk of stream) {
        if (input.signal?.aborted) {
          break;
        }
        if (chunk?.promptFeedback?.blockReason) {
          promptBlockReason = chunk.promptFeedback.blockReason;
        }
        const chunkFinish = chunk?.candidates?.[0]?.finishReason;
        if (chunkFinish) {
          lastFinishReason = chunkFinish;
        }
        let delta = typeof chunk?.text === 'string' ? chunk.text : '';
        if (!delta && Array.isArray(chunk?.candidates?.[0]?.content?.parts)) {
          delta = chunk.candidates[0].content.parts
            .filter((p: any) => typeof p?.text === 'string' && !p?.thought)
            .map((p: any) => p.text)
            .join('');
        }
        if (delta) {
          ensureMetaSent();
          fullText += delta;
          callbacks.onChunk(delta, fullText);
        }
      }

      const trimmed = fullText.trim();
      if (!trimmed && !input.signal?.aborted) {
        if (promptBlockReason) {
          throw new TutorServiceError(
            'CONTENT_BLOCKED',
            `Your prompt could not be answered due to Gemini safety policy (${promptBlockReason}). Please rephrase your question.`,
            422,
            false
          );
        }
        if (lastFinishReason && BLOCKED_FINISH_REASONS.has(lastFinishReason)) {
          throw new TutorServiceError(
            'CONTENT_BLOCKED',
            `Gemini blocked generating a reply (${lastFinishReason}). Try rephrasing your question.`,
            422,
            false
          );
        }
        throw new TutorServiceError(
          'EMPTY_RESPONSE',
          lastFinishReason
            ? `Gemini stream finished without text (finish reason: ${lastFinishReason}). Please retry.`
            : 'Gemini stream finished without returning text. Please retry.',
          502,
          true
        );
      }

      ensureMetaSent();
      return {
        response: trimmed,
        intent: ctx.intent,
        explanationMode: ctx.explanationMode,
        usedCourseContext: ctx.usedCourseContext,
        provider: 'gemini',
        model: modelName,
      };
    } catch (err) {
      const classified = classifyGeminiError(err);
      lastErr = classified;
      if (
        !fullText &&
        (classified.code === 'QUOTA_EXCEEDED' || classified.code === 'MODEL_UNAVAILABLE')
      ) {
        markGeminiModelCooldown(modelName, err);
        continue;
      }
      if (classified.code === 'QUOTA_EXCEEDED') {
        markGeminiModelCooldown(modelName, err);
      }
      throw classified;
    }
  }

  throw lastErr || new TutorServiceError('QUOTA_EXCEEDED', 'Unable to complete Gemini stream.', 429, true);
}
