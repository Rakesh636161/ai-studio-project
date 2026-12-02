import https from 'node:https';
import type { VideoAnalysisStatus } from '../types/index.ts';

export interface YouTubeTimestampEntry {
  time: string;
  label: string;
}

export interface VideoTranscriptChunk {
  index: number;
  text: string;
  wordCount: number;
}

export interface EnrichedVideoInfo {
  videoId: string;
  title?: string;
  description?: string;
  channel?: string;
  duration?: string;
  durationMinutes?: number;
  tags: string[];
  categoryId?: string;
  categoryName?: string;
  thumbnailUrl: string;
  timestamps: YouTubeTimestampEntry[];
  transcriptAvailable: boolean;
  transcriptText: string;
  transcriptLanguage?: string;
  transcriptChunks: VideoTranscriptChunk[];
  analysisStatus: VideoAnalysisStatus;
  extractedConcepts: string[];
  transcriptSummary?: string;
  misleadingTitleDetected: boolean;
  misleadingReason?: string;
}

// Standard YouTube Video Category mapping
const YOUTUBE_CATEGORY_MAP: Record<string, string> = {
  '1': 'Film & Animation',
  '2': 'Autos & Vehicles',
  '10': 'Music',
  '15': 'Pets & Animals',
  '17': 'Sports',
  '19': 'Travel & Events',
  '20': 'Gaming',
  '22': 'People & Blogs',
  '23': 'Comedy',
  '24': 'Entertainment',
  '25': 'News & Politics',
  '26': 'Howto & Style',
  '27': 'Education',
  '28': 'Science & Technology',
  '29': 'Nonprofits & Activism',
};

const enrichedVideoCache = new Map<
  string,
  { expiresAt: number; data: EnrichedVideoInfo }
>();
const VIDEO_INFO_CACHE_TTL_MS = 20 * 60 * 1000;

export function clearVideoTranscriptCache(): void {
  enrichedVideoCache.clear();
}

export function getYouTubeCategoryName(categoryId?: string): string | undefined {
  if (!categoryId) return undefined;
  return YOUTUBE_CATEGORY_MAP[String(categoryId)] || undefined;
}

export function parseTimestampsFromDescription(
  description: string
): YouTubeTimestampEntry[] {
  if (!description) return [];
  const entries: YouTubeTimestampEntry[] = [];
  const lines = description.split(/\r?\n/);
  const tsRegex = /(?:^|\s)(\d{1,2}:\d{2}(?::\d{2})?)\s*[-–—:|]?\s*(.{3,80})$/;

  for (const line of lines) {
    const m = line.trim().match(tsRegex);
    if (m) {
      entries.push({
        time: m[1].trim(),
        label: m[2].trim(),
      });
    }
    if (entries.length >= 20) break;
  }
  return entries;
}

export function chunkTranscript(
  transcriptText: string,
  maxCharsPerChunk = 1800
): VideoTranscriptChunk[] {
  const clean = (transcriptText || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];

  const words = clean.split(' ');
  const chunks: VideoTranscriptChunk[] = [];
  let currentWords: string[] = [];
  let currentLen = 0;

  for (const word of words) {
    if (currentLen + word.length + 1 > maxCharsPerChunk && currentWords.length > 0) {
      const chunkText = currentWords.join(' ');
      chunks.push({
        index: chunks.length,
        text: chunkText,
        wordCount: currentWords.length,
      });
      currentWords = [word];
      currentLen = word.length;
    } else {
      currentWords.push(word);
      currentLen += word.length + 1;
    }
  }

  if (currentWords.length > 0) {
    const chunkText = currentWords.join(' ');
    chunks.push({
      index: chunks.length,
      text: chunkText,
      wordCount: currentWords.length,
    });
  }

  return chunks;
}

// ---------------------------------------------------------------------------
// Concept Extraction & Misleading Title Detection from Transcript
// ---------------------------------------------------------------------------

const CONCEPT_STOPWORDS = new Set([
  'about', 'above', 'after', 'again', 'against', 'almost', 'alone', 'along', 'already',
  'also', 'although', 'always', 'among', 'another', 'around', 'because', 'before', 'being',
  'below', 'between', 'both', 'called', 'cannot', 'could', 'course', 'different', 'does',
  'doing', 'during', 'either', 'every', 'everyone', 'example', 'first', 'following',
  'found', 'from', 'going', 'gonna', 'great', 'having', 'hello', 'helpful', 'however',
  'important', 'inside', 'instead', 'into', 'just', 'known', 'learn', 'lecture', 'lesson',
  'like', 'little', 'making', 'many', 'maybe', 'means', 'might', 'more', 'most', 'much',
  'need', 'never', 'next', 'nothing', 'other', 'others', 'otherwise', 'part', 'people',
  'please', 'point', 'pretty', 'really', 'right', 'same', 'second', 'section', 'several',
  'should', 'simply', 'since', 'something', 'sometimes', 'start', 'still', 'subscribe',
  'system', 'systems', 'take', 'talk', 'talking', 'thank', 'thanks', 'that', 'their',
  'them', 'then', 'there', 'these', 'they', 'thing', 'things', 'think', 'this', 'those',
  'though', 'three', 'through', 'today', 'together', 'tutorial', 'under', 'understand',
  'using', 'very', 'video', 'want', 'watch', 'watching', 'welcome', 'what', 'when',
  'where', 'which', 'while', 'with', 'within', 'without', 'would', 'write', 'your',
]);

export function extractConceptsFromTranscript(
  transcriptText: string,
  maxConcepts = 10
): string[] {
  const clean = (transcriptText || '').toLowerCase();
  if (!clean) return [];

  const freq = new Map<string, number>();
  const words = clean.replace(/[^a-z0-9+#.\s-]/g, ' ').split(/\s+/);

  for (const raw of words) {
    const w = raw.replace(/^[.-]+|[.-]+$/g, '');
    if (w.length < 3 || CONCEPT_STOPWORDS.has(w) || /^\d+$/.test(w)) continue;
    freq.set(w, (freq.get(w) || 0) + 1);
  }

  return Array.from(freq.entries())
    .filter(([, count]) => count >= 2 || freq.size < 12)
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxConcepts)
    .map(([term]) => term);
}

export function buildTranscriptSummary(
  transcriptText: string,
  maxSentences = 3
): string | undefined {
  const clean = (transcriptText || '').replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;

  const sentences = clean
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 25 && !/subscribe|like and share|bell icon/i.test(s));

  if (sentences.length > 0) {
    return sentences.slice(0, maxSentences).join(' ').slice(0, 420);
  }
  return clean.slice(0, 320);
}

export function detectMisleadingTitle(
  title: string,
  transcriptText: string,
  detectDomainsFn: (text: string) => string[],
  hasConflictFn: (a: string, b: string) => { hasConflict: boolean; reason?: string }
): { misleading: boolean; reason?: string } {
  const cleanTranscript = (transcriptText || '').trim();
  if (cleanTranscript.length < 60) {
    return { misleading: false };
  }

  const titleDomains = detectDomainsFn(title);
  const transcriptDomains = detectDomainsFn(cleanTranscript);

  if (titleDomains.length > 0 && transcriptDomains.length > 0) {
    const conflict = hasConflictFn(title, cleanTranscript);
    if (conflict.hasConflict) {
      return {
        misleading: true,
        reason: `Misleading title detected: title suggests "${titleDomains.join(', ')}" while actual transcript discusses "${transcriptDomains.join(', ')}".`,
      };
    }
  }

  // Also check if meaningful title terms never appear anywhere in a substantial transcript
  const titleTerms = (title || '')
    .toLowerCase()
    .replace(/[^a-z0-9+#\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !CONCEPT_STOPWORDS.has(w));

  if (titleTerms.length >= 2 && cleanTranscript.length >= 180) {
    const transcriptLower = cleanTranscript.toLowerCase();
    const hits = titleTerms.filter((t) => transcriptLower.includes(t));
    if (hits.length === 0) {
      return {
        misleading: true,
        reason: `Misleading title detected: none of the core title topics (${titleTerms.slice(0, 4).join(', ')}) appear in the spoken transcript.`,
      };
    }
  }

  return { misleading: false };
}

// ---------------------------------------------------------------------------
// Permitted YouTube Caption / Metadata Retrieval (No unauthorized scraping/media download)
// ---------------------------------------------------------------------------

function httpsGetText(url: string, timeoutMs = 6000): Promise<{ ok: boolean; status: number; body: string }> {
  return new Promise((resolve) => {
    const req = https.get(
      url,
      {
        agent: false,
        timeout: timeoutMs,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
          Connection: 'close',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const status = res.statusCode || 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, status: 408, body: '' });
    });
    req.on('error', () => {
      resolve({ ok: false, status: 500, body: '' });
    });
  });
}

function decodeHtmlEntities(str: string): string {
  return (str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseTimedTextPayload(rawBody: string): string {
  const trimmed = (rawBody || '').trim();
  if (!trimmed) return '';

  // JSON3 format
  if (trimmed.startsWith('{')) {
    try {
      const json = JSON.parse(trimmed);
      const events = Array.isArray(json?.events) ? json.events : [];
      const parts: string[] = [];
      for (const ev of events) {
        if (Array.isArray(ev?.segs)) {
          const line = ev.segs.map((s: any) => s?.utf8 || '').join('');
          if (line.trim()) parts.push(line.trim());
        }
      }
      return decodeHtmlEntities(parts.join(' '));
    } catch {
      return '';
    }
  }

  // XML timedtext format (<text start="..." dur="...">...</text>)
  const textMatches = Array.from(trimmed.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g));
  if (textMatches.length > 0) {
    return decodeHtmlEntities(textMatches.map((m) => m[1] || '').join(' '));
  }

  return '';
}

export async function fetchPermittedYouTubeVideoInfo(
  videoId: string,
  options: {
    youtubeApiKey?: string;
    existingTitle?: string;
    existingDescription?: string;
    existingChannel?: string;
    existingTags?: string[];
    existingCategoryId?: string;
    existingTranscript?: string;
  } = {}
): Promise<EnrichedVideoInfo> {
  // If caller injected a transcript directly (e.g. unit tests or pre-fetched track), use it cleanly
  if (typeof options.existingTranscript === 'string') {
    const cleanTranscript = options.existingTranscript.trim();
    const available = cleanTranscript.length >= 25;
    const chunks = available ? chunkTranscript(cleanTranscript) : [];
    const concepts = available ? extractConceptsFromTranscript(cleanTranscript) : [];
    const timestamps = parseTimestampsFromDescription(options.existingDescription || '');

    return {
      videoId,
      title: options.existingTitle,
      description: options.existingDescription,
      channel: options.existingChannel,
      tags: options.existingTags || [],
      categoryId: options.existingCategoryId,
      categoryName: getYouTubeCategoryName(options.existingCategoryId),
      thumbnailUrl: `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`,
      timestamps,
      transcriptAvailable: available,
      transcriptText: cleanTranscript,
      transcriptLanguage: available ? 'en' : undefined,
      transcriptChunks: chunks,
      analysisStatus: available ? 'complete' : 'incomplete_no_transcript',
      extractedConcepts: concepts,
      transcriptSummary: available ? buildTranscriptSummary(cleanTranscript) : undefined,
      misleadingTitleDetected: false,
    };
  }

  const cached = enrichedVideoCache.get(videoId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  let title = options.existingTitle || '';
  let description = options.existingDescription || '';
  let channel = options.existingChannel || '';
  let tags: string[] = Array.isArray(options.existingTags) ? [...options.existingTags] : [];
  let categoryId = options.existingCategoryId;
  let duration: string | undefined;
  let transcriptText = '';
  let transcriptLanguage: string | undefined;

  // 1. Optional YouTube Data API v3 enrichment if valid key is available
  const apiKey = (options.youtubeApiKey || process.env.YOUTUBE_API_KEY || '').trim();
  if (apiKey.length > 15 && !apiKey.includes('MY_') && !apiKey.includes('placeholder')) {
    const detailsUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,status&id=${encodeURIComponent(
      videoId
    )}&key=${encodeURIComponent(apiKey)}`;
    const res = await httpsGetText(detailsUrl, 6000);
    if (res.ok) {
      try {
        const parsed = JSON.parse(res.body);
        const item = parsed?.items?.[0];
        if (item) {
          title = title || item?.snippet?.title || '';
          description = item?.snippet?.description || description;
          channel = channel || item?.snippet?.channelTitle || '';
          if (Array.isArray(item?.snippet?.tags)) {
            tags = item.snippet.tags;
          }
          categoryId = item?.snippet?.categoryId || categoryId;
          duration = item?.contentDetails?.duration;
        }
      } catch {
        // Ignore parse error
      }
    }
  }

  // 2. Check public watch metadata & permitted timedtext captions (if publicly exposed by player)
  if (!description || tags.length === 0 || !transcriptText) {
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`;
    const watchRes = await httpsGetText(watchUrl, 7000);
    if (watchRes.ok && watchRes.body) {
      const playerMatch = watchRes.body.match(/ytInitialPlayerResponse\s*=\s*(\{.*?\});<\/script>/s)
        || watchRes.body.match(/var\s+ytInitialPlayerResponse\s*=\s*(\{.*?\});/s);
      if (playerMatch && playerMatch[1]) {
        try {
          const playerData = JSON.parse(playerMatch[1]);
          const vd = playerData?.videoDetails;
          if (vd) {
            title = title || vd.title || '';
            channel = channel || vd.author || '';
            if (vd.shortDescription && vd.shortDescription.length > description.length) {
              description = vd.shortDescription;
            }
            if (Array.isArray(vd.keywords) && tags.length === 0) {
              tags = vd.keywords;
            }
          }
          const micro = playerData?.microformat?.playerMicroformatRenderer;
          if (micro?.category && !categoryId) {
            categoryId = micro.category;
          }

          // Permitted public caption track URL (only if publicly exposed without auth bypass)
          const tracks: any[] =
            playerData?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
          if (tracks.length > 0) {
            const englishTrack =
              tracks.find((t) => String(t?.languageCode || '').toLowerCase().startsWith('en') && t?.kind !== 'asr') ||
              tracks.find((t) => String(t?.languageCode || '').toLowerCase().startsWith('en')) ||
              tracks[0];
            if (englishTrack?.baseUrl && typeof englishTrack.baseUrl === 'string') {
              const captionUrl = englishTrack.baseUrl.includes('fmt=')
                ? englishTrack.baseUrl
                : `${englishTrack.baseUrl}&fmt=json3`;
              const capRes = await httpsGetText(captionUrl, 6000);
              if (capRes.ok && capRes.body) {
                const parsedCap = parseTimedTextPayload(capRes.body);
                if (parsedCap.length >= 25) {
                  transcriptText = parsedCap.slice(0, 12000);
                  transcriptLanguage = englishTrack.languageCode || 'en';
                }
              }
            }
          }
        } catch {
          // Gracefully degrade to incomplete transcript status
        }
      }
    }
  }

  // 3. Secondary permitted timedtext query fallback if watch page player didn't yield tracks
  if (!transcriptText) {
    const timedTextUrl = `https://www.youtube.com/api/timedtext?v=${encodeURIComponent(videoId)}&lang=en&fmt=json3`;
    const ttRes = await httpsGetText(timedTextUrl, 4500);
    if (ttRes.ok && ttRes.body) {
      const parsedCap = parseTimedTextPayload(ttRes.body);
      if (parsedCap.length >= 25) {
        transcriptText = parsedCap.slice(0, 12000);
        transcriptLanguage = 'en';
      }
    }
  }

  const transcriptAvailable = transcriptText.trim().length >= 25;
  const transcriptChunks = transcriptAvailable ? chunkTranscript(transcriptText) : [];
  const extractedConcepts = transcriptAvailable
    ? extractConceptsFromTranscript(transcriptText)
    : [];
  const timestamps = parseTimestampsFromDescription(description);
  const categoryName =
    getYouTubeCategoryName(categoryId) ||
    (categoryId && !/^\d+$/.test(categoryId) ? categoryId : undefined);

  const info: EnrichedVideoInfo = {
    videoId,
    title: title || options.existingTitle,
    description: description || options.existingDescription,
    channel: channel || options.existingChannel,
    duration,
    tags,
    categoryId,
    categoryName,
    thumbnailUrl: `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`,
    timestamps,
    transcriptAvailable,
    transcriptText,
    transcriptLanguage,
    transcriptChunks,
    analysisStatus: transcriptAvailable ? 'complete' : 'incomplete_no_transcript',
    extractedConcepts,
    transcriptSummary: transcriptAvailable
      ? buildTranscriptSummary(transcriptText)
      : undefined,
    misleadingTitleDetected: false,
  };

  enrichedVideoCache.set(videoId, {
    expiresAt: Date.now() + VIDEO_INFO_CACHE_TTL_MS,
    data: info,
  });

  return info;
}
