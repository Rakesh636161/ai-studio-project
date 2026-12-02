export interface TutorResponsePayload {
  answer: string;
  intent?: string;
  explanationMode?: 'simple' | 'detailed' | 'practical';
  usedCourseContext?: boolean;
  provider?: string;
  model?: string;
  conversationId?: string;
}

export interface StreamTutorRequestOptions {
  streamUrl: string;
  fallbackUrl: string;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  onMeta?: (meta: { conversationId?: string; intent?: string; explanationMode?: string; usedCourseContext?: boolean; model?: string }) => void;
  onDelta?: (accumulatedText: string, deltaText: string) => void;
  fetchImpl?: typeof fetch;
}

function extractAnswerField(data: any): string {
  if (!data || typeof data !== 'object') return '';
  const candidate = data.answer ?? data.response ?? data.reply ?? '';
  return typeof candidate === 'string' ? candidate : '';
}

async function readJsonPayload(
  res: Response
): Promise<{ ok: boolean; status: number; contentType: string; data: any; rawText: string }> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const rawText = await res.text().catch(() => '');
  let data: any = null;
  if (rawText.trim()) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
  }
  return { ok: res.ok, status: res.status, contentType, data, rawText };
}

async function requestJsonFallback(
  fallbackUrl: string,
  body: Record<string, unknown>,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch
): Promise<TutorResponsePayload> {
  const res = await fetchFn(fallbackUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    signal,
    body: JSON.stringify(body),
  });

  const parsed = await readJsonPayload(res);
  if (parsed.data && typeof parsed.data === 'object') {
    if (!parsed.ok || parsed.data.success === false || parsed.data.error) {
      throw new Error(
        parsed.data.error ||
          `Gemini AI request failed (${parsed.status}). Check your backend GEMINI_API_KEY configuration and retry.`
      );
    }
    const answer = extractAnswerField(parsed.data).trim();
    if (!answer) {
      throw new Error('Gemini API returned an empty response. Please retry.');
    }
    return {
      answer,
      intent: parsed.data.intent,
      explanationMode: parsed.data.explanationMode,
      usedCourseContext: parsed.data.usedCourseContext,
      provider: parsed.data.provider,
      model: parsed.data.model,
      conversationId: parsed.data.conversationId,
    };
  }

  if (parsed.contentType.includes('text/html') || parsed.rawText.trim().startsWith('<')) {
    throw new Error(
      `API endpoint returned HTML (${parsed.status}) instead of JSON. Ensure the backend Express server is handling /api/tutor routes.`
    );
  }

  throw new Error(
    `Gemini AI request failed (${parsed.status}). Unexpected response from backend.`
  );
}

/**
 * Protocol-resilient client for AlphaWave AI Tutor:
 * 1. Sends POST to the SSE endpoint and handles `text/event-stream` (supporting both LF and CRLF boundaries).
 * 2. If the server or proxy returns HTTP 200 with `application/json`, parses `{ success, answer, response, reply }` cleanly instead of failing.
 * 3. If the stream endpoint returns non-JSON non-SSE HTTP 200 (e.g. proxy buffering/HTML) or yields no SSE events, automatically falls back once to the JSON endpoint.
 */
export async function executeTutorRequest(
  opts: StreamTutorRequestOptions
): Promise<TutorResponsePayload> {
  const fetchFn = opts.fetchImpl || fetch;
  const reqHeaders = {
    'Content-Type': 'application/json',
    ...(opts.headers || {}),
  };

  const res = await fetchFn(opts.streamUrl, {
    method: 'POST',
    headers: reqHeaders,
    signal: opts.signal,
    body: JSON.stringify(opts.body),
  });

  const contentType = (res.headers.get('content-type') || '').toLowerCase();

  // Case A: Non-OK HTTP status -> inspect JSON or error text cleanly
  if (!res.ok) {
    const parsed = await readJsonPayload(res);
    if (parsed.data?.error) {
      throw new Error(parsed.data.error);
    }
    throw new Error(
      `Gemini AI request failed (${res.status}). Check your backend GEMINI_API_KEY configuration and retry.`
    );
  }

  // Case B: HTTP 200 JSON (proxy converted SSE or JSON-only route) -> accept valid answer directly
  if (contentType.includes('application/json')) {
    const parsed = await readJsonPayload(res);
    if (parsed.data && typeof parsed.data === 'object') {
      if (parsed.data.success === false || parsed.data.error) {
        throw new Error(parsed.data.error || 'Gemini AI request failed. Check your backend configuration.');
      }
      const answer = extractAnswerField(parsed.data).trim();
      if (answer) {
        return {
          answer,
          intent: parsed.data.intent,
          explanationMode: parsed.data.explanationMode,
          usedCourseContext: parsed.data.usedCourseContext,
          provider: parsed.data.provider,
          model: parsed.data.model,
          conversationId: parsed.data.conversationId,
        };
      }
    }
    return requestJsonFallback(opts.fallbackUrl, opts.body, opts.headers || {}, opts.signal, fetchFn);
  }

  // Case C: Unexpected non-SSE HTTP 200 (e.g., proxy stripped headers or served buffered content/HTML) -> fall back to JSON endpoint
  if (!contentType.includes('text/event-stream') || !res.body) {
    return requestJsonFallback(opts.fallbackUrl, opts.body, opts.headers || {}, opts.signal, fetchFn);
  }

  // Case D: Standard SSE stream
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  let latestAccumulated = '';
  let streamDonePayload: any = null;

  const processEventBlock = (rawEvent: string) => {
    const dataLine = rawEvent
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .join('');
    if (!dataLine) return;

    let evt: any;
    try {
      evt = JSON.parse(dataLine);
    } catch {
      return;
    }

    if (evt.type === 'meta') {
      opts.onMeta?.(evt);
    } else if (evt.type === 'delta') {
      const deltaText = typeof evt.text === 'string' ? evt.text : '';
      latestAccumulated =
        typeof evt.accumulated === 'string' ? evt.accumulated : latestAccumulated + deltaText;
      opts.onDelta?.(latestAccumulated, deltaText);
    } else if (evt.type === 'error' || evt.success === false) {
      throw new Error(evt.error || 'Gemini streaming interrupted.');
    } else if (evt.type === 'done') {
      streamDonePayload = evt;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    sseBuffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

    let boundary = sseBuffer.indexOf('\n\n');
    while (boundary !== -1) {
      const rawEvent = sseBuffer.slice(0, boundary);
      sseBuffer = sseBuffer.slice(boundary + 2);
      boundary = sseBuffer.indexOf('\n\n');
      processEventBlock(rawEvent);
    }
  }

  const trailing = sseBuffer.trim();
  if (trailing) {
    processEventBlock(trailing);
  }

  if (streamDonePayload) {
    const finalText = (extractAnswerField(streamDonePayload) || latestAccumulated).trim();
    if (!finalText) {
      throw new Error('No response received from Gemini API. Please retry.');
    }
    return {
      answer: finalText,
      intent: streamDonePayload.intent,
      explanationMode: streamDonePayload.explanationMode,
      usedCourseContext: streamDonePayload.usedCourseContext,
      provider: streamDonePayload.provider,
      model: streamDonePayload.model,
      conversationId: streamDonePayload.conversationId,
    };
  }

  if (latestAccumulated.trim()) {
    return { answer: latestAccumulated.trim() };
  }

  // Empty SSE stream without error/abort -> fall back once to standard JSON POST
  if (!opts.signal?.aborted) {
    return requestJsonFallback(opts.fallbackUrl, opts.body, opts.headers || {}, opts.signal, fetchFn);
  }

  throw new Error('No response received from Gemini API. Please retry.');
}
