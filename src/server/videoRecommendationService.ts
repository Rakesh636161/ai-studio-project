import https from 'node:https';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  CourseChapter,
  EducationalVideo,
  VideoAnalysisStatus,
  VideoRelevanceBreakdown,
  VideoRelevanceClassification,
  VideoRelevanceEvaluation,
} from '../types/index.ts';
import {
  buildTranscriptSummary,
  chunkTranscript,
  clearVideoTranscriptCache,
  detectMisleadingTitle,
  extractConceptsFromTranscript,
  fetchPermittedYouTubeVideoInfo,
  getYouTubeCategoryName,
  parseTimestampsFromDescription,
  type EnrichedVideoInfo,
} from './videoTranscriptService.ts';

export const NO_RELEVANT_VIDEOS_MESSAGE =
  'No relevant educational videos found for this chapter. Please try again later.';

export const DEFAULT_RELEVANCE_THRESHOLD = (() => {
  const parsed = Number(process.env.VIDEO_RELEVANCE_THRESHOLD);
  if (Number.isFinite(parsed) && parsed >= 50 && parsed <= 100) {
    return Math.round(parsed);
  }
  return 70; // 70-84: Relevant, 85-100: Highly relevant, 50-69: Needs review, <50: Reject
})();

export function classifyRelevanceScore(score: number): VideoRelevanceClassification {
  if (score >= 85) return 'Highly relevant';
  if (score >= 70) return 'Relevant';
  if (score >= 50) return 'Needs review';
  return 'Reject';
}

export interface RawYouTubeCandidate {
  id: string;
  title: string;
  description: string;
  channel: string;
  duration: string;
  durationMinutes: number;
  embedUrl: string;
  thumbnailUrl: string;
  isEmbeddable: boolean;
  tags?: string[];
  categoryId?: string;
  categoryName?: string;
  defaultAudioLanguage?: string;
  transcriptText?: string;
  transcriptAvailable?: boolean;
  timestamps?: Array<{ time: string; label: string }>;
  skipTranscriptFetch?: boolean;
  source: 'youtube_api' | 'youtube_search' | 'injected';
}

export interface ChapterVideoContext {
  courseTopic: string;
  category: string;
  chapterTitle: string;
  chapterDescription?: string;
  chapterMaterial?: string;
  subtopics?: string[];
  importantConcepts?: string[];
  learningObjectives?: string[];
  difficulty?: string;
  language?: string;
  suggestedSearchQuery?: string;
  targetMinutes?: number;
  limit?: number;
  threshold?: number;
  rejectedVideoIds?: string[];
}

export interface ChapterVideoRecommendationResult {
  courseTopic: string;
  category: string;
  chapterTitle: string;
  searchQueries: string[];
  primaryVideo: EducationalVideo | null;
  alternativeVideos: EducationalVideo[];
  approvedVideos: EducationalVideo[];
  rejectedVideos: Array<{
    id: string;
    title: string;
    channel: string;
    relevanceScore: number;
    classification?: VideoRelevanceClassification;
    reason: string;
  }>;
  rejectedVideoIds: string[];
  status: 'found' | 'no_relevant_videos' | 'api_error' | 'disabled';
  message: string;
  threshold: number;
  error?: string;
}

export class YouTubeSearchError extends Error {
  statusCode?: number;
  isRetryable: boolean;

  constructor(message: string, statusCode?: number, isRetryable = false) {
    super(message);
    this.name = 'YouTubeSearchError';
    this.statusCode = statusCode;
    this.isRetryable = isRetryable;
  }
}

export interface VideoServiceDependencies {
  ai?: GoogleGenAI | null;
  youtubeApiKey?: string;
  searchOverride?: (query: string) => Promise<RawYouTubeCandidate[]>;
  videoInfoOverride?: (candidate: RawYouTubeCandidate) => Promise<EnrichedVideoInfo>;
  verifyEmbeddable?: boolean;
  skipTranscriptFetch?: boolean;
  threshold?: number;
}

const chapterRecommendationCache = new Map<
  string,
  { expiresAt: number; result: ChapterVideoRecommendationResult }
>();
const CACHE_TTL_MS = 15 * 60 * 1000;

export function clearVideoRecommendationCache(): void {
  chapterRecommendationCache.clear();
  clearVideoTranscriptCache();
}

// ---------------------------------------------------------------------------
// Generic & Domain Taxonomies (for strict conflict detection & scoring)
// ---------------------------------------------------------------------------

const GENERIC_WORDS = new Set([
  'introduction', 'intro', 'basics', 'basic', 'fundamentals', 'fundamental',
  'overview', 'concepts', 'concept', 'chapter', 'lecture', 'lesson', 'module',
  'unit', 'day', 'part', 'course', 'tutorial', 'guide', 'explained', 'for',
  'beginners', 'beginner', 'intermediate', 'advanced', 'advance', 'and', 'the',
  'with', 'using', 'from', 'into', 'core', 'getting', 'started', 'complete',
  'full', 'mastery', 'masterclass', 'learn', 'learning', 'practical', 'real',
  'world', 'applied', 'project', 'capstone', 'case', 'study', 'foundation',
  'foundations', 'essential', 'essentials', 'modern', 'hands', 'on', 'step',
  'by', 'how', 'to', 'what', 'is', 'are', 'in', 'of', 'at',
]);

type DomainId =
  | 'digital_marketing'
  | 'python'
  | 'machine_learning'
  | 'web_development'
  | 'dsa'
  | 'c_programming'
  | 'cpp'
  | 'java'
  | 'sql_dbms'
  | 'computer_networks'
  | 'operating_systems'
  | 'fitness_health';

interface DomainDefinition {
  id: DomainId;
  label: string;
  patterns: RegExp[];
  compatibleWith?: DomainId[];
}

const DOMAIN_DEFINITIONS: DomainDefinition[] = [
  {
    id: 'digital_marketing',
    label: 'Digital Marketing',
    patterns: [
      /\bdigital marketing\b/i, /\bsearch engine optimization\b/i, /\bseo\b/i,
      /\bsem\b/i, /\bppc\b/i, /\bpay per click\b/i, /\bgoogle ads\b/i,
      /\bfacebook ads\b/i, /\bmeta ads\b/i, /\bsocial media marketing\b/i,
      /\bemail marketing\b/i, /\bcontent marketing\b/i, /\baffiliate marketing\b/i,
      /\bmarketing analytics\b/i, /\bgoogle analytics\b/i, /\bconversion rate\b/i,
      /\bcopywriting\b/i, /\bkeyword research\b/i, /\bbacklink/i, /\badvertising\b/i,
    ],
  },
  {
    id: 'python',
    label: 'Python Programming',
    patterns: [
      /\bpython\b/i, /\bdjango\b/i, /\bflask\b/i, /\bfastapi\b/i,
      /\bpandas\b/i, /\bnumpy\b/i, /\bpep ?8\b/i, /\bf-string/i, /\blist comprehension/i,
    ],
    compatibleWith: ['machine_learning', 'dsa', 'web_development'],
  },
  {
    id: 'machine_learning',
    label: 'Machine Learning',
    patterns: [
      /\bmachine learning\b/i, /\bdeep learning\b/i, /\bneural network/i,
      /\bsupervised learning\b/i, /\bunsupervised learning\b/i, /\breinforcement learning\b/i,
      /\bgradient descent\b/i, /\bbackpropagation\b/i, /\bscikit-learn\b/i,
      /\btensorflow\b/i, /\bpytorch\b/i, /\blinear regression\b/i,
      /\blogistic regression\b/i, /\brandom forest\b/i, /\bk-means\b/i, /\bclustering\b/i,
    ],
    compatibleWith: ['python'],
  },
  {
    id: 'web_development',
    label: 'Web Development',
    patterns: [
      /\bweb development\b/i, /\bfrontend\b/i, /\bfront-end\b/i, /\bbackend\b/i,
      /\bfull[- ]?stack\b/i, /\bhtml5?\b/i, /\bcss3?\b/i, /\bflexbox\b/i,
      /\bcss grid\b/i, /\bjavascript\b/i, /\btypescript\b/i, /\breact(?:\.js|js)?\b/i,
      /\bnext\.?js\b/i, /\bnode\.?js\b/i, /\bexpress\.?js\b/i, /\btailwind\b/i,
      /\bdom manipulation\b/i, /\brest api\b/i,
    ],
    compatibleWith: ['python'],
  },
  {
    id: 'dsa',
    label: 'Data Structures and Algorithms',
    patterns: [
      /\bdata structures?\b/i, /\bdsa\b/i, /\balgorithms?\b/i, /\blinked list/i,
      /\bbinary tree/i, /\bbinary search\b/i, /\bmerge sort\b/i, /\bquick sort\b/i,
      /\bsorting algorithm/i, /\bsearching algorithm/i, /\bhash table/i, /\bhash map/i,
      /\bgraph traversal\b/i, /\bdynamic programming\b/i, /\bbig[- ]o\b/i,
      /\bleetcode\b/i, /\bstack and queue/i,
    ],
    compatibleWith: ['python', 'cpp', 'java', 'c_programming'],
  },
  {
    id: 'c_programming',
    label: 'C Programming',
    patterns: [
      /\bc programming\b/i, /\bc language\b/i, /\bansi c\b/i, /\bprintf\b/i,
      /\bscanf\b/i, /\bpointer arithmetic\b/i, /\bmalloc\b/i, /\bstdio\.h\b/i, /\bin c\b/i,
    ],
    compatibleWith: ['dsa'],
  },
  {
    id: 'cpp',
    label: 'C++ Programming',
    patterns: [/\bc\+\+\b/i, /\bcpp\b/i, /\bstd::/i, /\bstandard template library\b/i],
    compatibleWith: ['dsa'],
  },
  {
    id: 'java',
    label: 'Java Programming',
    patterns: [
      /\bjava\b(?!script)/i, /\bjvm\b/i, /\bjdk\b/i,
      /\bspring boot\b/i, /\bpublic static void main\b/i,
    ],
    compatibleWith: ['dsa'],
  },
  {
    id: 'sql_dbms',
    label: 'SQL & DBMS',
    patterns: [
      /\bsql\b/i, /\bdbms\b/i, /\bdatabase management\b/i, /\brelational database/i,
      /\bnormalization\b/i, /\bbcnf\b/i, /\b1nf\b|\b2nf\b|\b3nf\b/i,
      /\ber diagram/i, /\bprimary key\b/i, /\bforeign key\b/i,
      /\bfunctional dependenc/i, /\bacid propert/i, /\bpostgresql\b|\bmysql\b|\bsqlite\b/i,
    ],
  },
  {
    id: 'computer_networks',
    label: 'Computer Networks',
    patterns: [
      /\bcomputer network/i, /\bosi model\b/i, /\btcp\/ip\b/i, /\bsubnet/i,
      /\bipv4\b|\bipv6\b/i, /\brouting protocol/i, /\bpacket switching\b/i, /\bccna\b/i,
    ],
  },
  {
    id: 'operating_systems',
    label: 'Operating Systems',
    patterns: [
      /\boperating system/i, /\bcpu scheduling\b/i, /\bdeadlock/i,
      /\bbanker'?s algorithm\b/i, /\bvirtual memory\b/i, /\bpaging\b/i, /\bsemaphore\b/i,
    ],
  },
  {
    id: 'fitness_health',
    label: 'Fitness & Health',
    patterns: [
      /\bhypertrophy\b/i, /\bexercise physiology\b/i, /\bbiomechanics\b/i,
      /\bworkout\b/i, /\bstrength training\b/i, /\bmacronutrient/i,
    ],
  },
];

export function detectDomains(text: string): DomainId[] {
  const normalized = (text || '').toLowerCase();
  const matched: DomainId[] = [];
  for (const def of DOMAIN_DEFINITIONS) {
    if (def.patterns.some((re) => re.test(normalized))) {
      matched.push(def.id);
    }
  }
  return matched;
}

export function getDomainLabel(domainId?: DomainId): string {
  if (!domainId) return 'General Education';
  return DOMAIN_DEFINITIONS.find((d) => d.id === domainId)?.label || domainId;
}

export function hasSubjectConflict(
  courseText: string,
  videoText: string
): { hasConflict: boolean; reason?: string } {
  const courseDomains = detectDomains(courseText);
  const videoDomains = detectDomains(videoText);

  if (courseDomains.length === 0 || videoDomains.length === 0) {
    const cLower = courseText.toLowerCase();
    const vLower = videoText.toLowerCase();
    const courseIsJs = /\bjavascript\b|\bjs\b/.test(cLower) && !/\bjava\b(?!script)/.test(cLower);
    const videoIsJavaOnly = /\bjava\b(?!script)/.test(vLower) && !/\bjavascript\b/.test(vLower);
    if (courseIsJs && videoIsJavaOnly) {
      return {
        hasConflict: true,
        reason: 'Video teaches Java programming instead of JavaScript.',
      };
    }
    const courseIsJavaOnly = /\bjava\b(?!script)/.test(cLower) && !/\bjavascript\b/.test(cLower);
    const videoIsJsOnly = /\bjavascript\b/.test(vLower) && !/\bjava\b(?!script)/.test(vLower);
    if (courseIsJavaOnly && videoIsJsOnly) {
      return {
        hasConflict: true,
        reason: 'Video teaches JavaScript instead of Java.',
      };
    }
    return { hasConflict: false };
  }

  const directOverlap = videoDomains.some((vd) => courseDomains.includes(vd));
  if (directOverlap) {
    return { hasConflict: false };
  }

  const isCompatible = videoDomains.some((vd) =>
    courseDomains.some((cd) => {
      const cDef = DOMAIN_DEFINITIONS.find((d) => d.id === cd);
      const vDef = DOMAIN_DEFINITIONS.find((d) => d.id === vd);
      return (
        cDef?.compatibleWith?.includes(vd) || vDef?.compatibleWith?.includes(cd)
      );
    })
  );

  if (isCompatible) {
    return { hasConflict: false };
  }

  const courseLabel = getDomainLabel(courseDomains[0]);
  const videoLabel = getDomainLabel(videoDomains[0]);

  return {
    hasConflict: true,
    reason: `Subject mismatch: video content belongs to "${videoLabel}" rather than "${courseLabel}".`,
  };
}

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------

export function tokenizeMeaningful(text: string): string[] {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9+#.\s-]/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^[.-]+|[.-]+$/g, ''))
    .filter((w) => w.length >= 2 && !GENERIC_WORDS.has(w));
}

function cleanChapterHeading(title: string): string {
  return (title || '')
    .replace(/^(?:day|chapter|lecture|module|lesson|unit)\s*\d+\s*[:\-–.]?\s*/i, '')
    .trim();
}

export function parseDurationToMinutes(durationStr: string): {
  formatted: string;
  minutes: number;
} {
  if (!durationStr) return { formatted: '0:00', minutes: 0 };

  if (durationStr.startsWith('PT')) {
    const match = durationStr.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    if (!match) return { formatted: '0:00', minutes: 0 };
    const hours = parseInt(match[1] || '0', 10);
    const mins = parseInt(match[2] || '0', 10);
    const secs = parseInt(match[3] || '0', 10);
    const totalMins = hours * 60 + mins + secs / 60;
    const formatted =
      hours > 0
        ? `${hours}:${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`
        : `${mins}:${secs < 10 ? '0' : ''}${secs}`;
    return { formatted, minutes: totalMins };
  }

  if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(durationStr.trim())) {
    const parts = durationStr.trim().split(':').map((n) => parseInt(n, 10));
    if (parts.length === 3) {
      return {
        formatted: durationStr.trim(),
        minutes: parts[0] * 60 + parts[1] + parts[2] / 60,
      };
    }
    return {
      formatted: durationStr.trim(),
      minutes: parts[0] + parts[1] / 60,
    };
  }

  return { formatted: durationStr, minutes: 0 };
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SimpleHttpResponse {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
  json: () => Promise<any>;
}

function httpsGetFreshSocket(
  urlStr: string,
  headers: Record<string, string>,
  timeoutMs: number,
  redirectsLeft = 3
): Promise<SimpleHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      urlStr,
      {
        agent: false,
        timeout: timeoutMs,
        headers: {
          ...headers,
          Connection: 'close',
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;
        if (
          status >= 300 &&
          status < 400 &&
          location &&
          redirectsLeft > 0
        ) {
          res.resume();
          const nextUrl = new URL(location, urlStr).toString();
          httpsGetFreshSocket(nextUrl, headers, timeoutMs, redirectsLeft - 1)
            .then(resolve)
            .catch(reject);
          return;
        }

        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text: async () => body,
            json: async () => JSON.parse(body),
          });
        });
      }
    );

    req.on('timeout', () => {
      const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`);
      timeoutErr.name = 'AbortError';
      req.destroy(timeoutErr);
    });

    req.on('error', (err) => {
      reject(err);
    });
  });
}

async function fetchWithTimeoutAndRetry(
  url: string,
  options: RequestInit = {},
  timeoutMs = 12000,
  maxRetries = 2
): Promise<SimpleHttpResponse> {
  let lastError: unknown = null;
  const headerObj: Record<string, string> = {};
  if (options.headers && typeof options.headers === 'object' && !Array.isArray(options.headers)) {
    for (const [k, v] of Object.entries(options.headers as Record<string, string>)) {
      if (typeof v === 'string') headerObj[k] = v;
    }
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = url.startsWith('https://')
        ? await httpsGetFreshSocket(url, headerObj, timeoutMs)
        : await fetch(url, options);

      if (response.ok) {
        return response;
      }

      if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
        await sleep(700 * Math.pow(2, attempt));
        continue;
      }

      return response;
    } catch (err: any) {
      lastError = err;
      const isAbort = err?.name === 'AbortError';
      if (attempt < maxRetries) {
        await sleep(700 * Math.pow(2, attempt));
        continue;
      }
      throw new YouTubeSearchError(
        isAbort
          ? `Request timed out after ${timeoutMs}ms`
          : err?.message || 'Network request failed',
        undefined,
        false
      );
    }
  }

  throw new YouTubeSearchError(
    (lastError as Error)?.message || 'Request failed after retries',
    undefined,
    false
  );
}

// ---------------------------------------------------------------------------
// Stage 1: Intelligent Chapter-Specific Search Query Generation
// ---------------------------------------------------------------------------

export function generateChapterSearchQueries(context: ChapterVideoContext): string[] {
  const cleanTopic = (context.courseTopic || '')
    .replace(/^(?:introduction to|learn|basics of|fundamentals of|complete course on|course on)\s+/i, '')
    .trim();

  const cleanChapter = cleanChapterHeading(context.chapterTitle || '');
  const chapterTokens = tokenizeMeaningful(cleanChapter);
  const topicTokens = tokenizeMeaningful(cleanTopic);

  const queries: string[] = [];

  if (context.suggestedSearchQuery && context.suggestedSearchQuery.trim().length > 6) {
    const sq = context.suggestedSearchQuery.trim();
    const sqLower = sq.toLowerCase();
    const hasChapterSpecificity =
      chapterTokens.length === 0 ||
      chapterTokens.some((t) => sqLower.includes(t));
    if (hasChapterSpecificity) {
      queries.push(sq);
    }
  }

  const chapterLower = cleanChapter.toLowerCase();
  const chapterAlreadyContainsTopic =
    topicTokens.length > 0 &&
    (topicTokens.every((t) => chapterLower.includes(t)) ||
      (topicTokens.length === 2 &&
        topicTokens[1] === 'programming' &&
        chapterTokens.includes(topicTokens[0])));

  const primaryCore = chapterAlreadyContainsTopic
    ? cleanChapter
    : `${cleanTopic} ${cleanChapter}`.trim();

  if (primaryCore) {
    const primaryQuery = `${primaryCore} tutorial`.replace(/\s+/g, ' ').trim();
    if (!queries.some((q) => q.toLowerCase() === primaryQuery.toLowerCase())) {
      queries.push(primaryQuery);
    }
  }

  const topConcepts = (context.importantConcepts || context.subtopics || [])
    .map((c) => cleanChapterHeading(c))
    .filter((c) => c.length > 2)
    .slice(0, 2);

  if (topConcepts.length > 0) {
    const conceptQuery = `${cleanTopic} ${topConcepts[0]} explained`.replace(/\s+/g, ' ').trim();
    if (!queries.some((q) => q.toLowerCase() === conceptQuery.toLowerCase())) {
      queries.push(conceptQuery);
    }
  } else if (cleanChapter) {
    const secondaryQuery = `${cleanChapter} ${cleanTopic} lecture explained`.replace(/\s+/g, ' ').trim();
    if (!queries.some((q) => q.toLowerCase() === secondaryQuery.toLowerCase())) {
      queries.push(secondaryQuery);
    }
  }

  return queries.slice(0, 2);
}

// ---------------------------------------------------------------------------
// Stage 2: YouTube Search Integration & Metadata Validation
// ---------------------------------------------------------------------------

function isValidYouTubeApiKey(key?: string): boolean {
  if (!key || typeof key !== 'string') return false;
  const trimmed = key.trim();
  return (
    trimmed.length > 15 &&
    !trimmed.includes('MY_') &&
    !trimmed.includes('your_') &&
    !trimmed.includes('placeholder')
  );
}

async function verifyYouTubeEmbeddableViaOEmbed(
  videoId: string
): Promise<{ embeddable: boolean; title?: string; author?: string }> {
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(
      `https://www.youtube.com/watch?v=${videoId}`
    )}&format=json`;
    const res = await fetchWithTimeoutAndRetry(oembedUrl, {}, 5000, 1);
    if (!res.ok) {
      return { embeddable: false };
    }
    const data = await res.json();
    return {
      embeddable: true,
      title: data?.title,
      author: data?.author_name,
    };
  } catch {
    return { embeddable: true };
  }
}

async function searchViaYouTubeDataApi(
  query: string,
  apiKey: string
): Promise<RawYouTubeCandidate[]> {
  const searchUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&maxResults=10&type=video&videoEmbeddable=true&relevanceLanguage=en&q=${encodeURIComponent(
    query
  )}&key=${encodeURIComponent(apiKey)}`;

  const searchRes = await fetchWithTimeoutAndRetry(searchUrl, {}, 10000, 2);
  if (!searchRes.ok) {
    let errDetail = `YouTube Data API search failed (${searchRes.status})`;
    try {
      const errJson = await searchRes.json();
      if (errJson?.error?.message) {
        errDetail = errJson.error.message;
      }
    } catch {
      // ignore
    }
    throw new YouTubeSearchError(errDetail, searchRes.status, false);
  }

  const searchData = await searchRes.json();
  const items = Array.isArray(searchData?.items) ? searchData.items : [];
  const videoIds = items
    .map((i: any) => i?.id?.videoId)
    .filter((id: any) => typeof id === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(id));

  if (videoIds.length === 0) {
    return [];
  }

  const detailsUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,status&id=${encodeURIComponent(
    videoIds.join(',')
  )}&key=${encodeURIComponent(apiKey)}`;

  const detailsRes = await fetchWithTimeoutAndRetry(detailsUrl, {}, 10000, 2);
  if (!detailsRes.ok) {
    throw new YouTubeSearchError(
      `YouTube Data API video details failed (${detailsRes.status})`,
      detailsRes.status,
      false
    );
  }

  const detailsData = await detailsRes.json();
  const detailsItems = Array.isArray(detailsData?.items) ? detailsData.items : [];

  return detailsItems.map((v: any): RawYouTubeCandidate => {
    const dur = parseDurationToMinutes(v?.contentDetails?.duration || '');
    const description = String(v?.snippet?.description || '');
    const categoryId = v?.snippet?.categoryId ? String(v.snippet.categoryId) : undefined;
    return {
      id: String(v.id || ''),
      title: String(v?.snippet?.title || ''),
      description,
      channel: String(v?.snippet?.channelTitle || ''),
      duration: dur.formatted,
      durationMinutes: dur.minutes,
      embedUrl: `https://www.youtube.com/embed/${v.id}`,
      thumbnailUrl:
        v?.snippet?.thumbnails?.medium?.url ||
        v?.snippet?.thumbnails?.high?.url ||
        `https://img.youtube.com/vi/${v.id}/mqdefault.jpg`,
      isEmbeddable:
        v?.status?.embeddable !== false &&
        v?.status?.privacyStatus !== 'private',
      tags: Array.isArray(v?.snippet?.tags) ? v.snippet.tags : [],
      categoryId,
      categoryName: getYouTubeCategoryName(categoryId),
      timestamps: parseTimestampsFromDescription(description),
      defaultAudioLanguage: v?.snippet?.defaultAudioLanguage || v?.snippet?.defaultLanguage,
      source: 'youtube_api',
    };
  });
}

async function searchViaYouTubePublicSearch(
  query: string
): Promise<RawYouTubeCandidate[]> {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(
    query
  )}&hl=en&gl=US`;

  const res = await fetchWithTimeoutAndRetry(
    url,
    {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    },
    12000,
    2
  );

  if (!res.ok) {
    throw new YouTubeSearchError(
      `YouTube search returned HTTP ${res.status}`,
      res.status,
      false
    );
  }

  const html = await res.text();
  const match = html.match(/var ytInitialData = (\{.*?\});<\/script>/);
  if (!match || !match[1]) {
    throw new YouTubeSearchError(
      'Unable to extract structured YouTube video metadata from search response.',
      502,
      false
    );
  }

  let data: any;
  try {
    data = JSON.parse(match[1]);
  } catch {
    throw new YouTubeSearchError(
      'Invalid JSON in YouTube search response.',
      502,
      false
    );
  }

  const contents =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
      ?.sectionListRenderer?.contents || [];

  const extracted: RawYouTubeCandidate[] = [];
  const seen = new Set<string>();

  for (const sec of contents) {
    const secItems = sec?.itemSectionRenderer?.contents || [];
    for (const item of secItems) {
      const vr = item?.videoRenderer;
      const vid = vr?.videoId;
      if (!vid || typeof vid !== 'string' || !/^[a-zA-Z0-9_-]{11}$/.test(vid) || seen.has(vid)) {
        continue;
      }
      seen.add(vid);

      const title = Array.isArray(vr?.title?.runs)
        ? vr.title.runs.map((r: any) => r.text || '').join('').trim()
        : '';
      const channel =
        vr?.ownerText?.runs?.[0]?.text ||
        vr?.longBylineText?.runs?.[0]?.text ||
        '';
      const durationText = vr?.lengthText?.simpleText || '';
      const dur = parseDurationToMinutes(durationText);
      const descRuns =
        vr?.detailedMetadataSnippets?.[0]?.snippetText?.runs ||
        vr?.descriptionSnippet?.runs ||
        [];
      const description = Array.isArray(descRuns)
        ? descRuns.map((r: any) => r.text || '').join('').trim()
        : '';

      extracted.push({
        id: vid,
        title,
        description,
        channel: String(channel).trim(),
        duration: dur.formatted || durationText,
        durationMinutes: dur.minutes,
        embedUrl: `https://www.youtube.com/embed/${vid}`,
        thumbnailUrl: `https://img.youtube.com/vi/${vid}/mqdefault.jpg`,
        isEmbeddable: true,
        source: 'youtube_search',
      });

      if (extracted.length >= 10) break;
    }
    if (extracted.length >= 10) break;
  }

  return extracted;
}

export async function searchYouTubeCandidates(
  query: string,
  deps: VideoServiceDependencies = {}
): Promise<RawYouTubeCandidate[]> {
  if (deps.searchOverride) {
    return deps.searchOverride(query);
  }

  const key = deps.youtubeApiKey ?? process.env.YOUTUBE_API_KEY;
  if (isValidYouTubeApiKey(key)) {
    return searchViaYouTubeDataApi(query, key!.trim());
  }

  return searchViaYouTubePublicSearch(query);
}

// ---------------------------------------------------------------------------
// Metadata Sufficiency & Hygiene Gate
// ---------------------------------------------------------------------------

const NOISE_PATTERNS = [
  /\bofficial music video\b/i,
  /\bofficial audio\b/i,
  /\blyric video\b/i,
  /\b#shorts\b/i,
  /\byoutube shorts\b/i,
  /\btiktok\b/i,
  /\bprank\b/i,
  /\bgameplay\b/i,
  /\blet'?s play\b/i,
  /\basmr\b/i,
  /\bmovie trailer\b/i,
  /\bmeme compilation\b/i,
];

const NON_ENGLISH_PATTERNS = [
  /\bin hindi\b/i,
  /\bhindi tutorial\b/i,
  /\bin urdu\b/i,
  /\bin tamil\b/i,
  /\bin telugu\b/i,
  /\bin kannada\b/i,
  /\bin malayalam\b/i,
  /\bin bengali\b/i,
  /\bin marathi\b/i,
  /[\u0900-\u097F\u0C00-\u0C7F\u0B80-\u0BFF\u0C80-\u0CFF\u0600-\u06FF]/,
];

export function validateVideoMetadata(
  candidate: RawYouTubeCandidate,
  targetLanguage = 'English'
): { valid: boolean; reason?: string } {
  if (!candidate || typeof candidate !== 'object') {
    return { valid: false, reason: 'Missing video metadata object.' };
  }

  if (!candidate.id || !/^[a-zA-Z0-9_-]{11}$/.test(candidate.id.trim())) {
    return { valid: false, reason: 'Invalid or missing YouTube video ID.' };
  }

  const title = (candidate.title || '').trim();
  const channel = (candidate.channel || '').trim();
  const desc = (candidate.description || '').trim();

  if (title.length < 6) {
    return { valid: false, reason: 'Insufficient video title metadata for verification.' };
  }

  if (channel.length < 2) {
    return { valid: false, reason: 'Insufficient channel metadata for verification.' };
  }

  if (title.split(/\s+/).length < 2 && desc.length < 15) {
    return { valid: false, reason: 'Insufficient video title/description metadata for reliable verification.' };
  }

  if (candidate.isEmbeddable === false) {
    return { valid: false, reason: 'Video is not embeddable or is restricted.' };
  }

  if (candidate.durationMinutes > 0 && candidate.durationMinutes < 1.5) {
    return { valid: false, reason: 'Video is too short (< 90s) for a structured educational lesson.' };
  }

  const combined = `${title} ${desc}`;
  if (NOISE_PATTERNS.some((re) => re.test(combined))) {
    return { valid: false, reason: 'Video appears to be non-educational entertainment/shorts content.' };
  }

  if (targetLanguage.toLowerCase() === 'english') {
    if (NON_ENGLISH_PATTERNS.some((re) => re.test(combined))) {
      return { valid: false, reason: 'Video does not match the requested English course language.' };
    }
    if (
      candidate.defaultAudioLanguage &&
      !candidate.defaultAudioLanguage.toLowerCase().startsWith('en')
    ) {
      return {
        valid: false,
        reason: `Audio language (${candidate.defaultAudioLanguage}) is not English.`,
      };
    }
  }

  return { valid: true };
}

// ---------------------------------------------------------------------------
// Stage 3: Multi-Stage Weighted Content & Relevance Evaluation
// ---------------------------------------------------------------------------
// Weighted Score Breakdown (0 - 100):
//   - Transcript / Content Relevance: 50% (0 - 50)
//   - Chapter-Topic Relevance:       25% (0 - 25)
//   - Metadata Relevance:            15% (0 - 15)
//   - Educational Suitability:       10% (0 - 10)
// ---------------------------------------------------------------------------

const SEMANTIC_EQUIVALENTS: Record<string, string[]> = {
  '1nf': ['first normal form', 'atomic columns', 'repeating groups'],
  '2nf': ['second normal form', 'partial dependenc'],
  '3nf': ['third normal form', 'transitive dependenc'],
  'bcnf': ['boyce-codd', 'boyce codd'],
  'seo': ['search engine optimization', 'on-page', 'backlink'],
  'dbms': ['database management', 'relational database'],
  'bst': ['binary search tree', 'inorder traversal'],
  'ml': ['machine learning'],
  'oop': ['object-oriented', 'object oriented'],
  'dsa': ['data structure', 'algorithm'],
};

function stemToken(t: string): string {
  if (t.length <= 3) return t;
  return t.replace(/(ing|tion|s|es|ed)$/i, '');
}

function tokenMatchesText(token: string, textLower: string): boolean {
  if (!token) return false;
  if (textLower.includes(token)) return true;
  const aliases = SEMANTIC_EQUIVALENTS[token];
  if (aliases && aliases.some((alias) => textLower.includes(alias))) {
    return true;
  }
  const stem = stemToken(token);
  return stem.length >= 3 && textLower.includes(stem);
}

export function evaluateVideoRelevanceDeterministic(
  candidate: RawYouTubeCandidate,
  context: ChapterVideoContext,
  threshold = DEFAULT_RELEVANCE_THRESHOLD
): VideoRelevanceEvaluation & { hasConflict: boolean; ceilingScore: number } {
  const titleLower = (candidate.title || '').toLowerCase();
  const descLower = (candidate.description || '').toLowerCase();
  const channelLower = (candidate.channel || '').toLowerCase();
  const tagsLower = (candidate.tags || []).join(' ').toLowerCase();
  const timestampsText = (candidate.timestamps || []).map((t) => t.label).join(' ').toLowerCase();
  const transcriptText = (candidate.transcriptText || '').trim();
  const transcriptLower = transcriptText.toLowerCase();

  // Explicitly know whether transcript was genuinely analyzed or unavailable
  const transcriptAvailable =
    candidate.transcriptAvailable === true || transcriptText.length >= 25;
  const analysisStatus: VideoAnalysisStatus = transcriptAvailable
    ? 'complete'
    : 'incomplete_no_transcript';

  const metadataCorpus = `${titleLower} ${descLower} ${channelLower} ${tagsLower} ${timestampsText}`;
  const fullContentCorpus = transcriptAvailable
    ? `${transcriptLower} ${metadataCorpus}`
    : metadataCorpus;

  const cleanChapter = cleanChapterHeading(context.chapterTitle);
  const courseContextText = [
    context.courseTopic,
    context.category,
    cleanChapter,
    context.chapterDescription || '',
    ...(context.learningObjectives || []),
    ...(context.importantConcepts || []),
    context.chapterMaterial || '',
  ]
    .filter(Boolean)
    .join(' ');

  // Determine detected subject domain accurately:
  // Prioritize transcript > video title > course-aligned metadata (avoids channel promo links in description footers overriding the real subject)
  const courseDomains = detectDomains(courseContextText);
  const detectedTranscriptDomains = transcriptAvailable ? detectDomains(transcriptText) : [];
  const detectedTitleDomains = detectDomains(candidate.title || '');
  const detectedMetaDomains = detectDomains(`${candidate.title} ${candidate.description} ${tagsLower}`);

  const pickBestDomain = (domains: DomainId[]): DomainId | undefined => {
    if (domains.length === 0) return undefined;
    const courseAligned = domains.find((d) => courseDomains.includes(d));
    return courseAligned || domains[0];
  };

  const primaryDetectedDomain =
    pickBestDomain(detectedTranscriptDomains) ||
    pickBestDomain(detectedTitleDomains) ||
    pickBestDomain(detectedMetaDomains);
  const detectedSubject = primaryDetectedDomain
    ? getDomainLabel(primaryDetectedDomain)
    : context.courseTopic;

  // Stage A/B Check 1: Misleading Title Detection (matching title, unrelated transcript)
  if (transcriptAvailable) {
    const misleadingCheck = detectMisleadingTitle(
      candidate.title,
      transcriptText,
      detectDomains,
      hasSubjectConflict
    );
    if (misleadingCheck.misleading) {
      return {
        isRelevant: false,
        courseTopic: context.courseTopic,
        chapter: context.chapterTitle,
        videoTitle: candidate.title,
        relevanceScore: 18,
        classification: 'Reject',
        reason: misleadingCheck.reason || 'Video title does not match actual spoken transcript content.',
        detectedSubject,
        mainTopics: extractConceptsFromTranscript(transcriptText, 5),
        conceptsExplained: extractConceptsFromTranscript(transcriptText, 6),
        shortSummary: buildTranscriptSummary(transcriptText),
        transcriptAvailable: true,
        analysisStatus: 'complete',
        misleadingTitleDetected: true,
        relevanceBreakdown: {
          transcriptContentScore: 0,
          chapterTopicScore: 6,
          metadataScore: 8,
          educationalSuitabilityScore: 4,
        },
        hasConflict: true,
        ceilingScore: 25,
      };
    }

    // Also guard against course context vs actual transcript conflict
    const transcriptConflict = hasSubjectConflict(courseContextText, transcriptText);
    if (transcriptConflict.hasConflict) {
      return {
        isRelevant: false,
        courseTopic: context.courseTopic,
        chapter: context.chapterTitle,
        videoTitle: candidate.title,
        relevanceScore: 16,
        classification: 'Reject',
        reason: transcriptConflict.reason || 'Actual spoken transcript covers an unrelated subject.',
        detectedSubject,
        mainTopics: extractConceptsFromTranscript(transcriptText, 5),
        conceptsExplained: extractConceptsFromTranscript(transcriptText, 6),
        shortSummary: buildTranscriptSummary(transcriptText),
        transcriptAvailable: true,
        analysisStatus: 'complete',
        misleadingTitleDetected: detectedMetaDomains.some((d) => detectDomains(courseContextText).includes(d)),
        relevanceBreakdown: {
          transcriptContentScore: 0,
          chapterTopicScore: 5,
          metadataScore: 7,
          educationalSuitabilityScore: 4,
        },
        hasConflict: true,
        ceilingScore: 22,
      };
    }
  }

  // Stage A Check 2: Hard Cross-Subject Conflict Guard on Metadata
  const metaConflict = hasSubjectConflict(
    courseContextText,
    `${candidate.title} ${candidate.description} ${tagsLower}`
  );
  if (metaConflict.hasConflict) {
    return {
      isRelevant: false,
      courseTopic: context.courseTopic,
      chapter: context.chapterTitle,
      videoTitle: candidate.title,
      relevanceScore: 15,
      classification: 'Reject',
      reason: metaConflict.reason || 'Video discusses an unrelated subject.',
      detectedSubject,
      mainTopics: candidate.tags?.slice(0, 5) || [],
      transcriptAvailable,
      analysisStatus,
      misleadingTitleDetected: false,
      relevanceBreakdown: {
        transcriptContentScore: 0,
        chapterTopicScore: 4,
        metadataScore: 6,
        educationalSuitabilityScore: 5,
      },
      hasConflict: true,
      ceilingScore: 20,
    };
  }

  // Stage D: Semantic Matching Tokens across Course, Chapter, Objectives & Chapter Material
  const topicTokens = Array.from(new Set(tokenizeMeaningful(context.courseTopic)));
  const chapterTokens = Array.from(
    new Set(
      tokenizeMeaningful(
        `${cleanChapter} ${(context.importantConcepts || []).join(' ')} ${(context.learningObjectives || []).join(' ')}`
      )
    )
  );
  const materialTokens = Array.from(
    new Set(tokenizeMeaningful(context.chapterMaterial || context.chapterDescription || ''))
  ).slice(0, 14);

  const allSemanticTokens = Array.from(new Set([...chapterTokens, ...materialTokens]));
  const topicHits = topicTokens.filter((t) => tokenMatchesText(t, fullContentCorpus));
  const chapterTitleHits = chapterTokens.filter((t) => tokenMatchesText(t, titleLower));
  const chapterAnyHits = chapterTokens.filter((t) => tokenMatchesText(t, fullContentCorpus));

  if (topicHits.length === 0 && chapterAnyHits.length === 0) {
    return {
      isRelevant: false,
      courseTopic: context.courseTopic,
      chapter: context.chapterTitle,
      videoTitle: candidate.title,
      relevanceScore: 22,
      classification: 'Reject',
      reason: `Video content does not cover "${context.courseTopic}" or "${cleanChapter}".`,
      detectedSubject,
      transcriptAvailable,
      analysisStatus,
      misleadingTitleDetected: false,
      relevanceBreakdown: {
        transcriptContentScore: 0,
        chapterTopicScore: 6,
        metadataScore: 8,
        educationalSuitabilityScore: 8,
      },
      hasConflict: false,
      ceilingScore: 35,
    };
  }

  // Enforce chapter-specific coverage (not just broad course intro)
  const specificChapterTokens = tokenizeMeaningful(cleanChapter).filter(
    (t) => !topicTokens.includes(t)
  );
  let specificTitleMatchesCount = 0;
  if (specificChapterTokens.length > 0) {
    const specificMatches = specificChapterTokens.filter((t) =>
      tokenMatchesText(t, fullContentCorpus)
    );
    specificTitleMatchesCount = specificChapterTokens.filter((t) =>
      tokenMatchesText(t, titleLower)
    ).length;
    if (specificMatches.length === 0) {
      return {
        isRelevant: false,
        courseTopic: context.courseTopic,
        chapter: context.chapterTitle,
        videoTitle: candidate.title,
        relevanceScore: 48,
        classification: 'Reject',
        reason: `Video discusses "${context.courseTopic}" generally but does not cover the specific chapter "${cleanChapter}".`,
        detectedSubject,
        transcriptAvailable,
        analysisStatus,
        misleadingTitleDetected: false,
        relevanceBreakdown: {
          transcriptContentScore: transcriptAvailable ? 14 : 8,
          chapterTopicScore: 14,
          metadataScore: 12,
          educationalSuitabilityScore: 10,
        },
        hasConflict: false,
        ceilingScore: 58,
      };
    }
  } else {
    specificTitleMatchesCount = chapterTitleHits.length;
  }

  // -------------------------------------------------------------------------
  // Exact Weighted Score Calculation (50% Transcript/Content + 25% Chapter + 15% Meta + 10% Edu)
  // -------------------------------------------------------------------------
  const videoDomains = detectDomains(fullContentCorpus);
  const domainMatches =
    courseDomains.length > 0 && videoDomains.some((d) => courseDomains.includes(d));

  const topicRatio = topicTokens.length > 0 ? topicHits.length / topicTokens.length : 1;
  const effectiveTopicRatio = domainMatches
    ? Math.max(topicRatio, chapterTitleHits.length >= 1 ? 0.92 : 0.8)
    : topicRatio;

  // 1. Transcript / Actual Content Score (0 - 50)
  let transcriptContentScore = 0;
  let transcriptConcepts: string[] = [];
  if (transcriptAvailable) {
    transcriptConcepts = extractConceptsFromTranscript(transcriptText, 8);
    const semanticTarget = allSemanticTokens.length > 0 ? allSemanticTokens : topicTokens;
    const transcriptSemanticHits = semanticTarget.filter((t) =>
      tokenMatchesText(t, transcriptLower)
    );
    const transcriptChapterHits = specificChapterTokens.filter((t) =>
      tokenMatchesText(t, transcriptLower)
    );
    const semanticRatio =
      semanticTarget.length > 0
        ? transcriptSemanticHits.length / Math.min(semanticTarget.length, 6)
        : 0.7;
    const chapterBonusRatio =
      specificChapterTokens.length > 0
        ? transcriptChapterHits.length / specificChapterTokens.length
        : effectiveTopicRatio;

    // Require genuine transcript overlap; if transcript barely mentions the chapter despite long text, score stays low
    const blendedTranscriptRatio = Math.min(
      1,
      semanticRatio * 0.55 + chapterBonusRatio * 0.45 + (domainMatches ? 0.1 : 0)
    );
    transcriptContentScore = Math.round(blendedTranscriptRatio * 50);

    if (transcriptSemanticHits.length === 0 && transcriptText.length >= 100) {
      transcriptContentScore = Math.min(transcriptContentScore, 12);
    }
  } else {
    // NO TRANSCRIPT AVAILABLE: Incomplete analysis!
    // Never award full 50/50 transcript points without reading a transcript.
    // Assign conservative metadata-inferred content proxy (max 32/50) while hard-capping total score <= 78 (never 85+ Highly Relevant!).
    const descSemanticHits = allSemanticTokens.filter((t) => tokenMatchesText(t, descLower));
    const descCoverage =
      allSemanticTokens.length > 0
        ? Math.min(1, descSemanticHits.length / Math.min(allSemanticTokens.length, 4))
        : 0.6;
    const richMetaFactor =
      (candidate.description.length >= 30 ? 0.5 : 0.25) +
      (timestampsText.length > 0 ? 0.2 : 0) +
      descCoverage * 0.3;
    transcriptContentScore = Math.round(Math.min(32, 16 + richMetaFactor * 16));
  }

  // 2. Chapter-Topic Relevance (0 - 25)
  let chapterTopicScore = 0;
  if (chapterTokens.length > 0) {
    const rawTitleWeight = chapterTitleHits.length / chapterTokens.length;
    const rawCombinedWeight = chapterAnyHits.length / chapterTokens.length;
    const canNormalizeCompound =
      chapterTokens.length >= 3 &&
      chapterTitleHits.length >= 2 &&
      specificTitleMatchesCount >= 1;

    const titleWeight = canNormalizeCompound
      ? Math.max(rawTitleWeight, Math.min(0.95, chapterTitleHits.length / 2.2))
      : rawTitleWeight;
    const combinedWeight = canNormalizeCompound
      ? Math.max(rawCombinedWeight, Math.min(0.95, chapterAnyHits.length / 2.3))
      : rawCombinedWeight;

    const chapterRatio = Math.min(1, titleWeight * 0.55 + combinedWeight * 0.45);
    chapterTopicScore = Math.round(
      (chapterRatio * 0.7 + effectiveTopicRatio * 0.3) * 25
    );
  } else {
    chapterTopicScore = Math.round(effectiveTopicRatio * 23);
  }

  // 3. Metadata Relevance (0 - 15): title (topic OR specific chapter), description, tags, category, timestamps
  const topicTitleCov =
    topicTokens.length > 0
      ? Math.min(1, topicTokens.filter((t) => tokenMatchesText(t, titleLower)).length / topicTokens.length)
      : 0.7;
  const chapterTitleCov =
    specificChapterTokens.length > 0
      ? Math.min(1, specificChapterTokens.filter((t) => tokenMatchesText(t, titleLower)).length / Math.min(specificChapterTokens.length, 3))
      : topicTitleCov;
  const titleCoverage = domainMatches ? Math.max(topicTitleCov, chapterTitleCov * 0.9) : topicTitleCov;

  const hasDesc = (candidate.description || '').trim().length >= 25;
  const hasEduCategory =
    candidate.categoryId === '27' ||
    candidate.categoryId === '28' ||
    /education|science|technology/i.test(candidate.categoryName || '');
  const hasTagsOverlap = (candidate.tags || []).some((tag) =>
    allSemanticTokens.some((tok) => tag.toLowerCase().includes(tok))
  );

  let metadataScore = Math.round(titleCoverage * 6 + (domainMatches ? 4 : 1));
  if (hasDesc) metadataScore += 2;
  if (hasEduCategory || (candidate.timestamps && candidate.timestamps.length > 0)) metadataScore += 2;
  if (hasTagsOverlap) metadataScore += 1;
  metadataScore = Math.max(0, Math.min(15, metadataScore));

  // 4. Educational Suitability (0 - 10): edu signals + lecture duration
  const eduSignals = [
    'tutorial', 'course', 'explained', 'lecture', 'guide', 'learn',
    'masterclass', 'crash course', 'for beginners', 'how to', 'walkthrough',
    'lesson', 'fundamentals', 'programming', 'step by step', 'training',
  ];
  const eduMatches = eduSignals.filter((s) => metadataCorpus.includes(s)).length;
  let educationalSuitabilityScore = eduMatches >= 2 ? 5 : eduMatches === 1 ? 4 : 2;
  if (candidate.durationMinutes >= 5 && candidate.durationMinutes <= 90) {
    educationalSuitabilityScore += 5;
  } else if (candidate.durationMinutes > 90 && candidate.durationMinutes <= 180) {
    educationalSuitabilityScore += 4;
  } else if (candidate.durationMinutes >= 2) {
    educationalSuitabilityScore += 3;
  } else {
    educationalSuitabilityScore += candidate.description.length >= 20 ? 3 : 2;
  }
  educationalSuitabilityScore = Math.min(10, educationalSuitabilityScore);

  let totalScore =
    transcriptContentScore +
    chapterTopicScore +
    metadataScore +
    educationalSuitabilityScore;

  // Enforce strict cap when transcript is NOT available:
  // Never pretend high confidence (>= 85) without transcript content verification!
  const ceilingScore = transcriptAvailable ? 100 : 78;
  if (!transcriptAvailable) {
    totalScore = Math.min(totalScore, ceilingScore);
  }

  const clampedScore = Math.max(0, Math.min(100, Math.round(totalScore)));
  const classification = classifyRelevanceScore(clampedScore);
  const isRelevant = clampedScore >= threshold;

  const matchedTopics = (transcriptConcepts.length > 0
    ? transcriptConcepts
    : chapterAnyHits.length > 0
    ? chapterAnyHits
    : topicHits
  ).slice(0, 5);

  const shortSummary = transcriptAvailable
    ? buildTranscriptSummary(transcriptText)
    : undefined;

  const baseReason = isRelevant
    ? `Covers "${cleanChapter}" in ${context.courseTopic} (${matchedTopics.slice(0, 3).join(', ') || context.courseTopic}) with ${classification.toLowerCase()} alignment.`
    : `Insufficient alignment with chapter "${cleanChapter}" in ${context.courseTopic} (score ${clampedScore}/${threshold} required).`;

  const reason = transcriptAvailable
    ? `${baseReason} Verified via transcript and metadata analysis.`
    : `${baseReason} Note: Transcript unavailable — incomplete analysis based on metadata only.`;

  return {
    isRelevant,
    courseTopic: context.courseTopic,
    chapter: context.chapterTitle,
    videoTitle: candidate.title,
    relevanceScore: clampedScore,
    classification,
    reason,
    detectedSubject,
    mainTopics: matchedTopics,
    conceptsExplained: matchedTopics,
    educationalLevel: context.difficulty || 'Intermediate',
    learningObjectivesCovered: (context.learningObjectives || []).filter((obj) =>
      tokenizeMeaningful(obj).some((tok) => tokenMatchesText(tok, fullContentCorpus))
    ),
    shortSummary,
    transcriptAvailable,
    analysisStatus,
    misleadingTitleDetected: false,
    relevanceBreakdown: {
      transcriptContentScore,
      chapterTopicScore,
      metadataScore,
      educationalSuitabilityScore,
    },
    hasConflict: false,
    ceilingScore,
  };
}

// ---------------------------------------------------------------------------
// AI-Powered Structured Verification using Google Gemini (@google/genai)
// ---------------------------------------------------------------------------

const geminiModelCooldownUntil = new Map<string, number>();
const geminiCooldownLogged = new Set<string>();

export function clearGeminiQuotaCooldown(): void {
  geminiModelCooldownUntil.clear();
  geminiCooldownLogged.clear();
}

export function isGeminiQuotaError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || '').toLowerCase();
  const status = (err as any)?.status || (err as any)?.code;
  return (
    status === 429 ||
    msg.includes('resource_exhausted') ||
    msg.includes('exceeded your current quota') ||
    msg.includes('generaterequestsperday') ||
    msg.includes('"code":429')
  );
}

export function isGeminiModelOnCooldown(model = 'gemini-4-hydrogen'): boolean {
  const until = geminiModelCooldownUntil.get(model) || 0;
  if (until > Date.now()) {
    return true;
  }
  if (until > 0) {
    geminiModelCooldownUntil.delete(model);
    geminiCooldownLogged.delete(model);
  }
  return false;
}

export function markGeminiModelCooldown(model: string, err?: unknown): void {
  let cooldownMs = 30 * 60 * 1000;
  const msg = String((err as any)?.message || '');
  const retryMatch = msg.match(/"retryDelay"\s*:\s*"(\d+)s"/);
  if (retryMatch) {
    const parsedSec = parseInt(retryMatch[1], 10);
    if (Number.isFinite(parsedSec) && parsedSec > 0) {
      cooldownMs = Math.min(6 * 60 * 60 * 1000, Math.max(60 * 1000, parsedSec * 1000));
    }
  }
  geminiModelCooldownUntil.set(model, Date.now() + cooldownMs);
  if (!geminiCooldownLogged.has(model)) {
    geminiCooldownLogged.add(model);
    console.info(
      `[Gemini Quota Notice] Model "${model}" quota reached; using local verification engine cleanly.`
    );
  }
}

export async function evaluateVideosWithGemini(
  ai: GoogleGenAI,
  candidates: RawYouTubeCandidate[],
  context: ChapterVideoContext,
  timeoutMs = 15000
): Promise<Map<string, VideoRelevanceEvaluation>> {
  const results = new Map<string, VideoRelevanceEvaluation>();
  if (candidates.length === 0) return results;

  const model = 'gemini-3.1-flash-lite';
  if (isGeminiModelOnCooldown(model)) {
    return results;
  }

  const candidatePayload = candidates.map((c) => {
    const chunks = c.transcriptText ? chunkTranscript(c.transcriptText, 1200).slice(0, 2) : [];
    return {
      videoId: c.id,
      title: c.title,
      channel: c.channel,
      duration: c.duration || 'Unknown',
      category: c.categoryName || 'Unknown',
      tags: (c.tags || []).slice(0, 8),
      timestamps: (c.timestamps || []).slice(0, 6),
      description: (c.description || '').slice(0, 400),
      transcriptAvailable: Boolean(c.transcriptAvailable || (c.transcriptText && c.transcriptText.length >= 25)),
      transcriptExcerpts: chunks.map((ch) => ch.text),
    };
  });

  const prompt = `You are a strict academic curriculum auditor evaluating YouTube video candidates for a specific course chapter.

Course Topic: "${context.courseTopic}"
Course Category: "${context.category}"
Target Chapter: "${context.chapterTitle}"
${context.chapterDescription ? `Chapter Description: "${context.chapterDescription}"` : ''}
${context.learningObjectives?.length ? `Learning Objectives: ${context.learningObjectives.join('; ')}` : ''}
${context.chapterMaterial ? `Chapter Material Excerpt: "${context.chapterMaterial.slice(0, 600)}"` : ''}
${context.difficulty ? `Target Difficulty: "${context.difficulty}"` : ''}

EVALUATION CRITERIA:
1. Inspect ACTUAL transcript excerpts (when transcriptAvailable is true) FIRST, not just the title! Reject videos whose title looks related but whose transcript covers another subject (misleading title).
2. If transcriptAvailable is false, mark analysis as incomplete in reason and DO NOT assign scores above 78.
3. Weighting: Actual transcript/content relevance (50%), Chapter-topic relevance (25%), Metadata relevance (15%), Educational suitability (10%).
4. Reject keyword traps (e.g., C programming for Digital Marketing, JavaScript for Java, Computer Networks for Neural Networks).
5. Classification: 85-100 Highly relevant | 70-84 Relevant | 50-69 Needs review | <50 Reject.

Evaluate each candidate and return a JSON array:
${JSON.stringify(candidatePayload, null, 2)}`;

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await Promise.race([
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            systemInstruction:
              'You are a strict educational video content auditor. Analyze transcripts and metadata honestly; never give high scores without transcript verification. Output valid JSON matching the schema.',
            responseMimeType: 'application/json',
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  videoId: { type: Type.STRING },
                  isRelevant: { type: Type.BOOLEAN },
                  courseTopic: { type: Type.STRING },
                  chapter: { type: Type.STRING },
                  videoTitle: { type: Type.STRING },
                  relevanceScore: { type: Type.INTEGER },
                  detectedSubject: { type: Type.STRING },
                  mainTopics: { type: Type.ARRAY, items: { type: Type.STRING } },
                  conceptsExplained: { type: Type.ARRAY, items: { type: Type.STRING } },
                  educationalLevel: { type: Type.STRING },
                  learningObjectivesCovered: { type: Type.ARRAY, items: { type: Type.STRING } },
                  shortSummary: { type: Type.STRING },
                  reason: { type: Type.STRING },
                },
                required: [
                  'videoId',
                  'isRelevant',
                  'courseTopic',
                  'chapter',
                  'videoTitle',
                  'relevanceScore',
                  'reason',
                ],
              },
            },
          },
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Gemini relevance verification timeout')), timeoutMs)
        ),
      ]);

      const rawText = (response.text || '[]').trim();
      const parsed = JSON.parse(rawText);
      if (!Array.isArray(parsed)) {
        throw new Error('Gemini returned non-array evaluation payload');
      }

      for (const item of parsed) {
        if (!item || typeof item.videoId !== 'string') continue;
        const candidate = candidates.find((c) => c.id === item.videoId);
        const hasTranscript = Boolean(
          candidate?.transcriptAvailable ||
            (candidate?.transcriptText && candidate.transcriptText.length >= 25)
        );
        let score =
          typeof item.relevanceScore === 'number' && Number.isFinite(item.relevanceScore)
            ? Math.max(0, Math.min(100, Math.round(item.relevanceScore)))
            : 0;
        if (!hasTranscript) {
          score = Math.min(score, 78);
        }

        results.set(item.videoId, {
          isRelevant: Boolean(item.isRelevant) && score >= 70,
          courseTopic: String(item.courseTopic || context.courseTopic),
          chapter: String(item.chapter || context.chapterTitle),
          videoTitle: String(item.videoTitle || candidate?.title || ''),
          relevanceScore: score,
          classification: classifyRelevanceScore(score),
          detectedSubject: item.detectedSubject ? String(item.detectedSubject) : undefined,
          mainTopics: Array.isArray(item.mainTopics) ? item.mainTopics.map(String) : undefined,
          conceptsExplained: Array.isArray(item.conceptsExplained)
            ? item.conceptsExplained.map(String)
            : undefined,
          educationalLevel: item.educationalLevel ? String(item.educationalLevel) : undefined,
          learningObjectivesCovered: Array.isArray(item.learningObjectivesCovered)
            ? item.learningObjectivesCovered.map(String)
            : undefined,
          shortSummary: item.shortSummary ? String(item.shortSummary) : undefined,
          transcriptAvailable: hasTranscript,
          analysisStatus: hasTranscript ? 'complete' : 'incomplete_no_transcript',
          reason: String(item.reason || 'Evaluated by Gemini AI relevance engine.'),
        });
      }

      return results;
    } catch (err: any) {
      lastErr = err;
      if (isGeminiQuotaError(err)) {
        markGeminiModelCooldown(model, err);
        return results;
      }
      const msg = String(err?.message || '').toLowerCase();
      const isRetryable =
        msg.includes('timeout') || msg.includes('503') || msg.includes('500');
      if (attempt === 0 && isRetryable) {
        await sleep(500);
        continue;
      }
      break;
    }
  }

  console.info(
    '[Gemini Video Relevance Notice]:',
    (lastErr as Error)?.message?.slice(0, 180) ||
      'Gemini verification unavailable; using strict deterministic verifier.'
  );
  return results;
}

// ---------------------------------------------------------------------------
// Candidate Enrichment Helper (Stage A/B)
// ---------------------------------------------------------------------------

async function enrichCandidateWithTranscriptAndMeta(
  candidate: RawYouTubeCandidate,
  deps: VideoServiceDependencies
): Promise<RawYouTubeCandidate> {
  if (candidate.skipTranscriptFetch || deps.skipTranscriptFetch) {
    return candidate;
  }

  if (deps.videoInfoOverride) {
    const info = await deps.videoInfoOverride(candidate);
    return {
      ...candidate,
      title: info.title || candidate.title,
      description: info.description || candidate.description,
      channel: info.channel || candidate.channel,
      tags: info.tags?.length ? info.tags : candidate.tags,
      categoryId: info.categoryId || candidate.categoryId,
      categoryName: info.categoryName || candidate.categoryName,
      timestamps: info.timestamps?.length ? info.timestamps : candidate.timestamps,
      transcriptText: info.transcriptText,
      transcriptAvailable: info.transcriptAvailable,
    };
  }

  // If unit tests injected a transcript directly, respect it without live network fetch
  if (typeof candidate.transcriptText === 'string' || typeof candidate.transcriptAvailable === 'boolean') {
    const info = await fetchPermittedYouTubeVideoInfo(candidate.id, {
      existingTitle: candidate.title,
      existingDescription: candidate.description,
      existingChannel: candidate.channel,
      existingTags: candidate.tags,
      existingCategoryId: candidate.categoryId,
      existingTranscript: candidate.transcriptText || '',
    });
    return {
      ...candidate,
      tags: info.tags,
      categoryName: info.categoryName,
      timestamps: info.timestamps,
      transcriptText: info.transcriptText,
      transcriptAvailable: info.transcriptAvailable,
    };
  }

  // Only perform live transcript watch fetch when not using searchOverride unless explicitly enabled
  if (deps.searchOverride) {
    return candidate;
  }

  const info = await fetchPermittedYouTubeVideoInfo(candidate.id, {
    youtubeApiKey: deps.youtubeApiKey,
    existingTitle: candidate.title,
    existingDescription: candidate.description,
    existingChannel: candidate.channel,
    existingTags: candidate.tags,
    existingCategoryId: candidate.categoryId,
  });

  return {
    ...candidate,
    title: info.title || candidate.title,
    description: info.description || candidate.description,
    channel: info.channel || candidate.channel,
    tags: info.tags?.length ? info.tags : candidate.tags,
    categoryId: info.categoryId || candidate.categoryId,
    categoryName: info.categoryName || candidate.categoryName,
    timestamps: info.timestamps?.length ? info.timestamps : candidate.timestamps,
    transcriptText: info.transcriptText,
    transcriptAvailable: info.transcriptAvailable,
  };
}

// ---------------------------------------------------------------------------
// Stage 4: Complete Chapter Recommendation Pipeline
// ---------------------------------------------------------------------------

export async function recommendVideosForChapter(
  context: ChapterVideoContext,
  usedVideoIds: Set<string> = new Set(),
  deps: VideoServiceDependencies = {}
): Promise<ChapterVideoRecommendationResult> {
  const threshold =
    typeof context.threshold === 'number'
      ? context.threshold
      : typeof deps.threshold === 'number'
      ? deps.threshold
      : DEFAULT_RELEVANCE_THRESHOLD;

  const limit = Math.max(1, Math.min(10, context.limit || 4));
  const searchQueries = generateChapterSearchQueries(context);
  const blockedIds = new Set<string>([
    ...Array.from(usedVideoIds),
    ...(context.rejectedVideoIds || []),
  ]);

  const cacheKey = `${context.courseTopic}::${context.category}::${context.chapterTitle}::${threshold}::${searchQueries[0] || ''}`;

  if (!deps.searchOverride && !deps.videoInfoOverride) {
    const cached = chapterRecommendationCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      const filteredApproved = cached.result.approvedVideos.filter(
        (v) => !blockedIds.has(v.id)
      );
      if (filteredApproved.length > 0) {
        const primary = filteredApproved[0];
        usedVideoIds.add(primary.id);
        return {
          ...cached.result,
          primaryVideo: primary,
          alternativeVideos: filteredApproved.slice(1, limit),
          approvedVideos: filteredApproved.slice(0, limit),
        };
      }
      if (cached.result.status !== 'found') {
        return cached.result;
      }
    }
  }

  // Retrieve candidates from YouTube
  const candidateMap = new Map<string, RawYouTubeCandidate>();
  let apiErrorEncountered: string | null = null;

  for (const query of searchQueries) {
    try {
      const rawResults = await searchYouTubeCandidates(query, deps);
      for (const item of rawResults) {
        if (!item?.id || candidateMap.has(item.id) || blockedIds.has(item.id)) {
          continue;
        }
        candidateMap.set(item.id, item);
      }
      if (candidateMap.size >= 8) break;
    } catch (err: any) {
      apiErrorEncountered = err?.message || 'YouTube search error';
      console.warn(`[Video Search Error] Query "${query}":`, apiErrorEncountered);
    }
  }

  if (candidateMap.size === 0 && apiErrorEncountered) {
    return {
      courseTopic: context.courseTopic,
      category: context.category,
      chapterTitle: context.chapterTitle,
      searchQueries,
      primaryVideo: null,
      alternativeVideos: [],
      approvedVideos: [],
      rejectedVideos: [],
      rejectedVideoIds: context.rejectedVideoIds || [],
      status: 'api_error',
      message: NO_RELEVANT_VIDEOS_MESSAGE,
      threshold,
      error: apiErrorEncountered,
    };
  }

  const allCandidates = Array.from(candidateMap.values());
  const validCandidates: RawYouTubeCandidate[] = [];
  const rejectedVideos: ChapterVideoRecommendationResult['rejectedVideos'] = [];
  const newlyRejectedIds = new Set<string>(context.rejectedVideoIds || []);

  for (const candidate of allCandidates) {
    const metaCheck = validateVideoMetadata(candidate, context.language || 'English');
    if (!metaCheck.valid) {
      newlyRejectedIds.add(candidate.id);
      rejectedVideos.push({
        id: candidate.id || 'unknown',
        title: candidate.title || 'Unknown Title',
        channel: candidate.channel || 'Unknown Channel',
        relevanceScore: 0,
        classification: 'Reject',
        reason: metaCheck.reason || 'Invalid or insufficient video metadata.',
      });
      continue;
    }
    validCandidates.push(candidate);
  }

  if (validCandidates.length === 0) {
    return {
      courseTopic: context.courseTopic,
      category: context.category,
      chapterTitle: context.chapterTitle,
      searchQueries,
      primaryVideo: null,
      alternativeVideos: [],
      approvedVideos: [],
      rejectedVideos,
      rejectedVideoIds: Array.from(newlyRejectedIds),
      status: 'no_relevant_videos',
      message: NO_RELEVANT_VIDEOS_MESSAGE,
      threshold,
    };
  }

  // Stage A pre-screen on metadata so obvious conflicts don't trigger caption fetches
  const preFilteredCandidates: RawYouTubeCandidate[] = [];
  for (const c of validCandidates) {
    const preDet = evaluateVideoRelevanceDeterministic(
      { ...c, skipTranscriptFetch: true },
      context,
      threshold
    );
    if (preDet.hasConflict || preDet.ceilingScore < 50) {
      newlyRejectedIds.add(c.id);
      rejectedVideos.push({
        id: c.id,
        title: c.title,
        channel: c.channel,
        relevanceScore: preDet.relevanceScore,
        classification: 'Reject',
        reason: preDet.reason,
      });
    } else {
      preFilteredCandidates.push(c);
    }
  }

  // Stage B: Enrich top shortlisted candidates (up to 6) with permitted transcript/tags/category/timestamps
  const enrichedCandidates: RawYouTubeCandidate[] = [];
  const shortlist = preFilteredCandidates.slice(0, 6);
  for (const candidate of shortlist) {
    const enriched = await enrichCandidateWithTranscriptAndMeta(candidate, deps);
    enrichedCandidates.push(enriched);
  }

  // Stage B/D Deterministic Evaluation with transcript + metadata
  const detEvalById = new Map<
    string,
    ReturnType<typeof evaluateVideoRelevanceDeterministic>
  >();
  for (const candidate of enrichedCandidates) {
    detEvalById.set(
      candidate.id,
      evaluateVideoRelevanceDeterministic(candidate, context, threshold)
    );
  }

  const aiCandidates = enrichedCandidates.filter((c) => {
    const det = detEvalById.get(c.id)!;
    return !det.hasConflict && det.ceilingScore >= threshold;
  });

  // Stage C: Gemini AI Evaluation
  const geminiEvaluations =
    deps.ai && aiCandidates.length > 0
      ? await evaluateVideosWithGemini(deps.ai, aiCandidates, context)
      : new Map<string, VideoRelevanceEvaluation>();

  const approvedVideos: EducationalVideo[] = [];

  for (const candidate of enrichedCandidates) {
    const detEval = detEvalById.get(candidate.id)!;
    const aiEval = geminiEvaluations.get(candidate.id);

    let finalScore: number;
    let finalRelevant: boolean;
    let finalReason: string;
    let detectedSubject = detEval.detectedSubject;
    let mainTopics = detEval.mainTopics || [];
    let conceptsExplained = detEval.conceptsExplained || [];
    let educationalLevel = detEval.educationalLevel;
    let learningObjectivesCovered = detEval.learningObjectivesCovered || [];
    let shortSummary = detEval.shortSummary;

    if (aiEval) {
      finalScore = detEval.hasConflict
        ? Math.min(aiEval.relevanceScore, detEval.ceilingScore)
        : Math.min(aiEval.relevanceScore, detEval.ceilingScore);
      if (!detEval.transcriptAvailable) {
        finalScore = Math.min(finalScore, detEval.ceilingScore);
      }
      finalRelevant =
        aiEval.isRelevant &&
        !detEval.hasConflict &&
        finalScore >= threshold;
      finalReason = detEval.hasConflict ? detEval.reason : aiEval.reason;
      detectedSubject = aiEval.detectedSubject || detectedSubject;
      mainTopics = aiEval.mainTopics?.length ? aiEval.mainTopics : mainTopics;
      conceptsExplained = aiEval.conceptsExplained?.length
        ? aiEval.conceptsExplained
        : conceptsExplained;
      educationalLevel = aiEval.educationalLevel || educationalLevel;
      learningObjectivesCovered = aiEval.learningObjectivesCovered?.length
        ? aiEval.learningObjectivesCovered
        : learningObjectivesCovered;
      shortSummary = aiEval.shortSummary || shortSummary;
    } else {
      finalScore = detEval.relevanceScore;
      finalRelevant =
        detEval.isRelevant && !detEval.hasConflict && finalScore >= threshold;
      finalReason = detEval.reason;
    }

    const classification = classifyRelevanceScore(finalScore);

    if (!finalRelevant || finalScore < threshold) {
      newlyRejectedIds.add(candidate.id);
      rejectedVideos.push({
        id: candidate.id,
        title: candidate.title,
        channel: candidate.channel,
        relevanceScore: finalScore,
        classification,
        reason: finalReason,
      });
      continue;
    }

    const matchCategory: 'excellent' | 'good' | 'fair' =
      finalScore >= 85 ? 'excellent' : finalScore >= 70 ? 'good' : 'fair';

    approvedVideos.push({
      id: candidate.id,
      title: candidate.title,
      channel: candidate.channel,
      duration: candidate.duration || undefined,
      topic: context.chapterTitle,
      relevanceScore: finalScore,
      classification,
      matchReason: finalReason,
      matchCategory,
      detectedSubject,
      mainTopics,
      conceptsExplained,
      educationalLevel,
      learningObjectivesCovered,
      videoSummary: shortSummary,
      analysisStatus: detEval.analysisStatus,
      transcriptAvailable: detEval.transcriptAvailable,
      misleadingTitleDetected: detEval.misleadingTitleDetected,
      relevanceBreakdown: detEval.relevanceBreakdown,
      timestamps: candidate.timestamps,
      tags: candidate.tags,
      categoryName: candidate.categoryName,
      embedUrl: candidate.embedUrl || `https://www.youtube.com/embed/${candidate.id}`,
      thumbnailUrl:
        candidate.thumbnailUrl || `https://img.youtube.com/vi/${candidate.id}/mqdefault.jpg`,
      isEmbeddable: true,
    });
  }

  approvedVideos.sort((a, b) => b.relevanceScore - a.relevanceScore);

  const uniqueApproved: EducationalVideo[] = [];
  const seenApproved = new Set<string>();
  for (const v of approvedVideos) {
    if (!seenApproved.has(v.id) && !blockedIds.has(v.id)) {
      seenApproved.add(v.id);
      uniqueApproved.push(v);
    }
  }

  // Verify embeddability on top approved candidates
  let verifiedApproved = uniqueApproved;
  if (!deps.searchOverride && deps.verifyEmbeddable !== false && uniqueApproved.length > 0) {
    const candidatesToVerify = uniqueApproved.slice(0, limit + 1);
    const kept: EducationalVideo[] = [];
    for (const vid of candidatesToVerify) {
      const check = await verifyYouTubeEmbeddableViaOEmbed(vid.id);
      if (check.embeddable) {
        kept.push(vid);
      } else {
        newlyRejectedIds.add(vid.id);
        rejectedVideos.push({
          id: vid.id,
          title: vid.title,
          channel: vid.channel,
          relevanceScore: vid.relevanceScore,
          classification: 'Reject',
          reason: 'Video is not embeddable or restricted by owner.',
        });
      }
    }
    verifiedApproved = kept;
  }

  if (verifiedApproved.length === 0) {
    const noMatchResult: ChapterVideoRecommendationResult = {
      courseTopic: context.courseTopic,
      category: context.category,
      chapterTitle: context.chapterTitle,
      searchQueries,
      primaryVideo: null,
      alternativeVideos: [],
      approvedVideos: [],
      rejectedVideos,
      rejectedVideoIds: Array.from(newlyRejectedIds),
      status: 'no_relevant_videos',
      message: NO_RELEVANT_VIDEOS_MESSAGE,
      threshold,
    };
    if (!deps.searchOverride && !deps.videoInfoOverride) {
      chapterRecommendationCache.set(cacheKey, {
        expiresAt: Date.now() + 2 * 60 * 1000,
        result: noMatchResult,
      });
    }
    return noMatchResult;
  }

  const primaryVideo = verifiedApproved[0];
  usedVideoIds.add(primaryVideo.id);

  const alternativeVideos = verifiedApproved.slice(1, limit);

  const result: ChapterVideoRecommendationResult = {
    courseTopic: context.courseTopic,
    category: context.category,
    chapterTitle: context.chapterTitle,
    searchQueries,
    primaryVideo,
    alternativeVideos,
    approvedVideos: verifiedApproved.slice(0, limit),
    rejectedVideos,
    rejectedVideoIds: Array.from(newlyRejectedIds),
    status: 'found',
    message: `Found ${verifiedApproved.length} verified relevant educational video(s).`,
    threshold,
  };

  if (!deps.searchOverride && !deps.videoInfoOverride) {
    chapterRecommendationCache.set(cacheKey, {
      expiresAt: Date.now() + CACHE_TTL_MS,
      result,
    });
  }

  return result;
}

// ---------------------------------------------------------------------------
// Switch-Video / Custom Video Evaluation (Enforces full relevance pipeline)
// ---------------------------------------------------------------------------

export async function evaluateSingleVideoForChapter(
  videoInput: {
    videoId: string;
    title?: string;
    description?: string;
    channel?: string;
    duration?: string;
    transcriptText?: string;
  },
  context: ChapterVideoContext,
  deps: VideoServiceDependencies = {}
): Promise<{
  approved: boolean;
  evaluation: VideoRelevanceEvaluation;
  video?: EducationalVideo;
}> {
  const threshold =
    typeof context.threshold === 'number'
      ? context.threshold
      : typeof deps.threshold === 'number'
      ? deps.threshold
      : DEFAULT_RELEVANCE_THRESHOLD;

  const cleanId = String(videoInput.videoId || '').trim();
  const baseCandidate: RawYouTubeCandidate = {
    id: cleanId,
    title: videoInput.title || '',
    description: videoInput.description || '',
    channel: videoInput.channel || '',
    duration: videoInput.duration || '',
    durationMinutes: parseDurationToMinutes(videoInput.duration || '').minutes,
    embedUrl: `https://www.youtube.com/embed/${cleanId}`,
    thumbnailUrl: `https://img.youtube.com/vi/${cleanId}/mqdefault.jpg`,
    isEmbeddable: true,
    transcriptText: videoInput.transcriptText,
    source: 'injected',
  };

  // Fetch genuine metadata + permitted transcript when possible
  const enriched = await enrichCandidateWithTranscriptAndMeta(baseCandidate, deps);

  // If title/channel still empty after watch fetch, try oEmbed fallback
  if ((!enriched.title || !enriched.channel) && !deps.searchOverride) {
    const oembed = await verifyYouTubeEmbeddableViaOEmbed(cleanId);
    if (!oembed.embeddable) {
      return {
        approved: false,
        evaluation: {
          isRelevant: false,
          courseTopic: context.courseTopic,
          chapter: context.chapterTitle,
          videoTitle: enriched.title || cleanId,
          relevanceScore: 0,
          classification: 'Reject',
          reason: 'This YouTube video is unavailable, private, or cannot be embedded.',
          transcriptAvailable: false,
          analysisStatus: 'incomplete_no_transcript',
        },
      };
    }
    enriched.title = enriched.title || oembed.title || '';
    enriched.channel = enriched.channel || oembed.author || '';
  }

  const metaValid = validateVideoMetadata(enriched, context.language || 'English');
  if (!metaValid.valid) {
    return {
      approved: false,
      evaluation: {
        isRelevant: false,
        courseTopic: context.courseTopic,
        chapter: context.chapterTitle,
        videoTitle: enriched.title || cleanId,
        relevanceScore: 0,
        classification: 'Reject',
        reason: metaValid.reason || 'Insufficient or invalid YouTube video metadata.',
        transcriptAvailable: Boolean(enriched.transcriptAvailable),
        analysisStatus: enriched.transcriptAvailable ? 'complete' : 'incomplete_no_transcript',
      },
    };
  }

  const detEval = evaluateVideoRelevanceDeterministic(enriched, context, threshold);

  let aiEval: VideoRelevanceEvaluation | undefined;
  if (deps.ai && !detEval.hasConflict && detEval.ceilingScore >= threshold) {
    const aiMap = await evaluateVideosWithGemini(deps.ai, [enriched], context);
    aiEval = aiMap.get(enriched.id);
  }

  const finalScore = aiEval
    ? Math.min(aiEval.relevanceScore, detEval.ceilingScore)
    : detEval.relevanceScore;
  const approved =
    !detEval.hasConflict &&
    (aiEval ? aiEval.isRelevant : detEval.isRelevant) &&
    finalScore >= threshold;

  const classification = classifyRelevanceScore(finalScore);
  const reason = detEval.hasConflict
    ? detEval.reason
    : aiEval?.reason || detEval.reason;

  const evaluation: VideoRelevanceEvaluation = {
    ...detEval,
    relevanceScore: finalScore,
    classification,
    isRelevant: approved,
    reason,
    detectedSubject: aiEval?.detectedSubject || detEval.detectedSubject,
    mainTopics: aiEval?.mainTopics?.length ? aiEval.mainTopics : detEval.mainTopics,
    conceptsExplained: aiEval?.conceptsExplained?.length
      ? aiEval.conceptsExplained
      : detEval.conceptsExplained,
    educationalLevel: aiEval?.educationalLevel || detEval.educationalLevel,
    learningObjectivesCovered: aiEval?.learningObjectivesCovered?.length
      ? aiEval.learningObjectivesCovered
      : detEval.learningObjectivesCovered,
    shortSummary: aiEval?.shortSummary || detEval.shortSummary,
  };

  if (!approved) {
    return { approved: false, evaluation };
  }

  const video: EducationalVideo = {
    id: enriched.id,
    title: enriched.title,
    channel: enriched.channel,
    duration: enriched.duration || undefined,
    topic: context.chapterTitle,
    relevanceScore: finalScore,
    classification,
    matchReason: reason,
    matchCategory: finalScore >= 85 ? 'excellent' : finalScore >= 70 ? 'good' : 'fair',
    detectedSubject: evaluation.detectedSubject,
    mainTopics: evaluation.mainTopics,
    conceptsExplained: evaluation.conceptsExplained,
    educationalLevel: evaluation.educationalLevel,
    learningObjectivesCovered: evaluation.learningObjectivesCovered,
    videoSummary: evaluation.shortSummary,
    analysisStatus: evaluation.analysisStatus,
    transcriptAvailable: evaluation.transcriptAvailable,
    misleadingTitleDetected: evaluation.misleadingTitleDetected,
    relevanceBreakdown: evaluation.relevanceBreakdown,
    timestamps: enriched.timestamps,
    tags: enriched.tags,
    categoryName: enriched.categoryName,
    embedUrl: enriched.embedUrl,
    thumbnailUrl: enriched.thumbnailUrl,
    isEmbeddable: true,
  };

  return { approved: true, evaluation, video };
}

// ---------------------------------------------------------------------------
// Course-to-Chapter Mapping Pipeline
// ---------------------------------------------------------------------------

export async function recommendVideosForCourseChapters(
  params: {
    courseTopic: string;
    category: string;
    difficulty?: string;
    language?: string;
    includeVideo: boolean;
    targetMinutes?: number;
    chapters: Array<{
      title: string;
      description?: string;
      chapterMaterial?: string;
      subtopics?: string[];
      importantConcepts?: string[];
      learningObjectives?: string[];
      videoSearchQuery?: string;
      rejectedVideoIds?: string[];
    }>;
  },
  deps: VideoServiceDependencies = {}
): Promise<ChapterVideoRecommendationResult[]> {
  if (!params.includeVideo) {
    return params.chapters.map((ch) => ({
      courseTopic: params.courseTopic,
      category: params.category,
      chapterTitle: ch.title,
      searchQueries: [],
      primaryVideo: null,
      alternativeVideos: [],
      approvedVideos: [],
      rejectedVideos: [],
      rejectedVideoIds: ch.rejectedVideoIds || [],
      status: 'disabled',
      message: 'Video recommendations disabled for this course.',
      threshold: deps.threshold ?? DEFAULT_RELEVANCE_THRESHOLD,
    }));
  }

  const usedVideoIds = new Set<string>();
  const results: ChapterVideoRecommendationResult[] = [];

  for (let i = 0; i < params.chapters.length; i++) {
    const ch = params.chapters[i];
    if (i > 0 && !deps.searchOverride) {
      await sleep(150);
    }
    const rec = await recommendVideosForChapter(
      {
        courseTopic: params.courseTopic,
        category: params.category,
        chapterTitle: ch.title,
        chapterDescription: ch.description,
        chapterMaterial: ch.chapterMaterial,
        subtopics: ch.subtopics,
        importantConcepts: ch.importantConcepts,
        learningObjectives: ch.learningObjectives,
        difficulty: params.difficulty,
        language: params.language,
        suggestedSearchQuery: ch.videoSearchQuery,
        targetMinutes: params.targetMinutes,
        rejectedVideoIds: ch.rejectedVideoIds,
        limit: 4,
      },
      usedVideoIds,
      deps
    );
    results.push(rec);
  }

  const allPrimaryIds = new Set(
    results.map((r) => r.primaryVideo?.id).filter(Boolean) as string[]
  );
  for (const res of results) {
    res.alternativeVideos = res.alternativeVideos.filter(
      (alt) => alt.id !== res.primaryVideo?.id && !allPrimaryIds.has(alt.id)
    );
  }

  return results;
}

export function applyVideoRecommendationToChapter(
  chapter: CourseChapter,
  rec: ChapterVideoRecommendationResult,
  includeVideo = true
): CourseChapter {
  const mergedRejectedIds = Array.from(
    new Set([...(chapter.rejectedVideoIds || []), ...(rec.rejectedVideoIds || [])])
  );

  if (!includeVideo) {
    return {
      ...chapter,
      videoId: undefined,
      videoTitle: undefined,
      videoChannel: undefined,
      relevanceScore: undefined,
      videoMatchReason: undefined,
      videoSearchQuery: undefined,
      videoDetectedSubject: undefined,
      videoMainTopics: undefined,
      videoSummary: undefined,
      videoAnalysisStatus: undefined,
      videoTranscriptAvailable: undefined,
      videoClassification: undefined,
      videoRelevanceBreakdown: undefined,
      rejectedVideoIds: mergedRejectedIds,
      videoStatus: 'disabled',
      videoMessage: undefined,
      alternativeVideos: [],
    };
  }

  if (rec.primaryVideo) {
    return {
      ...chapter,
      videoId: rec.primaryVideo.id,
      videoTitle: rec.primaryVideo.title,
      videoChannel: rec.primaryVideo.channel,
      relevanceScore: rec.primaryVideo.relevanceScore,
      videoMatchReason: rec.primaryVideo.matchReason,
      videoSearchQuery: rec.searchQueries[0],
      videoDetectedSubject: rec.primaryVideo.detectedSubject,
      videoMainTopics: rec.primaryVideo.mainTopics,
      videoSummary: rec.primaryVideo.videoSummary,
      videoAnalysisStatus: rec.primaryVideo.analysisStatus,
      videoTranscriptAvailable: rec.primaryVideo.transcriptAvailable,
      videoClassification: rec.primaryVideo.classification,
      videoRelevanceBreakdown: rec.primaryVideo.relevanceBreakdown,
      rejectedVideoIds: mergedRejectedIds,
      videoStatus: 'found',
      videoMessage: undefined,
      alternativeVideos: rec.alternativeVideos,
    };
  }

  return {
    ...chapter,
    videoId: undefined,
    videoTitle: undefined,
    videoChannel: undefined,
    relevanceScore: undefined,
    videoMatchReason: undefined,
    videoSearchQuery: rec.searchQueries[0],
    videoDetectedSubject: undefined,
    videoMainTopics: undefined,
    videoSummary: undefined,
    videoAnalysisStatus: undefined,
    videoTranscriptAvailable: undefined,
    videoClassification: undefined,
    videoRelevanceBreakdown: undefined,
    rejectedVideoIds: mergedRejectedIds,
    videoStatus: rec.status === 'api_error' ? 'api_error' : 'no_relevant_videos',
    videoMessage: rec.message || NO_RELEVANT_VIDEOS_MESSAGE,
    alternativeVideos: [],
  };
}
