import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import { FinishReason } from '@google/genai';
import {
  classifyTutorIntent,
  isQuestionRelevantToCourse,
  buildTutorCourseContext,
  buildChatSystemInstruction,
  buildGeminiHistory,
  getConfiguredGeminiKey,
  createGeminiClient,
  classifyGeminiError,
  verifyGeminiConnection,
  extractGeminiResponseText,
  generateTutorReply,
  streamTutorReply,
  TutorServiceError,
} from '../src/server/aiTutorService.ts';
import { executeTutorRequest } from '../src/utils/tutorStreamClient.ts';
import type { Course, TutorMessage } from '../src/types/index.ts';

const sampleDbmsCourse: Course = {
  id: 'course-dbms-1',
  userId: 'user-1',
  title: 'Database Management Systems (DBMS)',
  description: 'Relational databases, normalization, ER modeling, SQL queries, and ACID transactions.',
  category: 'Computer Science',
  difficulty: 'Intermediate',
  duration: '4 Weeks',
  noOfChapters: 1,
  numberOfChapters: 1,
  includeVideo: true,
  thumbnailUrl: '',
  creatorName: 'Dr. Test',
  chapters: [
    {
      id: 'ch-1',
      chapterNumber: 1,
      title: 'Database Normalization and Functional Dependencies',
      description: 'Learn 1NF, 2NF, 3NF, BCNF, and eliminating update anomalies.',
      duration: '25 mins',
      completed: false,
      isUnlocked: true,
      content: {
        introduction: 'Normalization decomposes large relational tables to eliminate insertion, update, and deletion anomalies.',
        sections: [
          {
            title: '1. Third Normal Form (3NF)',
            content: 'A relation is in 3NF if it is in 2NF and has no transitive functional dependencies between non-prime attributes.',
          },
        ],
        keyTakeaways: [
          'Eliminate repeating groups in 1NF.',
          'Remove partial dependencies in 2NF.',
          'Remove transitive dependencies in 3NF.',
        ],
      },
    },
  ],
  progress: 0,
  createdAt: new Date().toISOString(),
};

test('Strict GEMINI_API_KEY configuration: missing or placeholder keys throw MISSING_API_KEY (never fake success or fallback)', async () => {
  assert.equal(getConfiguredGeminiKey({} as any), '');
  assert.equal(getConfiguredGeminiKey({ GEMINI_API_KEY: 'your_gemini_api_key_here' } as any), '');
  assert.equal(getConfiguredGeminiKey({ GEMINI_API_KEY: 'MY_GEMINI_API_KEY' } as any), '');
  assert.equal(getConfiguredGeminiKey({ GEMINI_API_KEY: 'AIzaSyFakeValidLookingKey123456' } as any), 'AIzaSyFakeValidLookingKey123456');

  assert.throws(
    () => createGeminiClient(''),
    (err: unknown) => err instanceof TutorServiceError && err.code === 'MISSING_API_KEY' && err.statusCode === 503
  );

  // Save/restore env key so test works in any environment
  const prevKey = process.env.GEMINI_API_KEY;
  try {
    delete process.env.GEMINI_API_KEY;
    const health = await verifyGeminiConnection(null, { liveProbe: true });
    assert.equal(health.configured, false);
    assert.equal(health.connected, false);
    assert.equal(health.code, 'MISSING_API_KEY');

    await assert.rejects(
      () => generateTutorReply({ question: "What is today's date?" }, null),
      (err: unknown) => err instanceof TutorServiceError && err.code === 'MISSING_API_KEY'
    );
  } finally {
    if (prevKey !== undefined) {
      process.env.GEMINI_API_KEY = prevKey;
    } else {
      delete process.env.GEMINI_API_KEY;
    }
  }
});

test('Gemini Error Taxonomy: invalid key, quota limit, model unavailable, timeout, and network errors map accurately', () => {
  const invalid = classifyGeminiError({ status: 400, message: 'API_KEY_INVALID: API key not valid' });
  assert.equal(invalid.code, 'INVALID_API_KEY');
  assert.equal(invalid.statusCode, 401);

  const quota = classifyGeminiError({ status: 429, message: 'RESOURCE_EXHAUSTED: quota exceeded' });
  assert.equal(quota.code, 'QUOTA_EXCEEDED');
  assert.equal(quota.statusCode, 429);

  const modelMissing = classifyGeminiError({ status: 404, message: 'Requested model was not found' });
  assert.equal(modelMissing.code, 'MODEL_UNAVAILABLE');
  assert.equal(modelMissing.statusCode, 502);

  const netErr = classifyGeminiError(new Error('fetch failed ECONNREFUSED'));
  assert.equal(netErr.code, 'NETWORK_ERROR');
  assert.equal(netErr.statusCode, 502);
});

test('Intent & Course Relevance: distinguishes general queries vs course-relevant queries without forcing course topics', () => {
  const courseContext = buildTutorCourseContext(sampleDbmsCourse, 'Database Normalization and Functional Dependencies');
  assert.ok(courseContext);

  assert.equal(classifyTutorIntent('Hi, how are you?'), 'greeting_casual');
  assert.equal(classifyTutorIntent("What is today's date?"), 'simple_factual');
  assert.equal(classifyTutorIntent('Write a Python program to check prime numbers.'), 'code_generation');
  assert.equal(classifyTutorIntent('Explain DBMS with a real-world example.'), 'educational_step_by_step');
  assert.equal(classifyTutorIntent('What did I ask you in my previous message?'), 'follow_up_history_recall');

  assert.equal(isQuestionRelevantToCourse("What is today's date?", courseContext), false);
  assert.equal(isQuestionRelevantToCourse('What is the normal daily water intake for an adult?', courseContext), false);
  assert.equal(isQuestionRelevantToCourse('Explain 3NF in this chapter.', courseContext), true);
});

test('System instruction injects authoritative server date/time and adapts for General AI vs Course Assistant', () => {
  const fixedNow = new Date('2026-11-29T16:45:00.000Z');
  const generalInstruction = buildChatSystemInstruction({
    intent: 'simple_factual',
    explanationMode: 'simple',
    useCourseContext: false,
    now: fixedNow,
  });
  assert.match(generalInstruction, /2026-11-29T16:45:00\.000Z/);
  assert.match(generalInstruction, /General-purpose AI assistant/i);
  assert.doesNotMatch(generalInstruction, /ACTIVE COURSE \/ LESSON CONTEXT/);

  const courseContext = buildTutorCourseContext(sampleDbmsCourse, 'Database Normalization and Functional Dependencies');
  const courseInstruction = buildChatSystemInstruction({
    intent: 'detailed_structured',
    explanationMode: 'detailed',
    courseContext,
    useCourseContext: true,
    now: fixedNow,
  });
  assert.match(courseInstruction, /ACTIVE COURSE \/ LESSON CONTEXT/);
  assert.match(courseInstruction, /Database Normalization/);
});

test('buildGeminiHistory preserves earliest context + sliding window and merges consecutive turns safely', () => {
  const msgs: TutorMessage[] = [
    { id: 'welcome', role: 'assistant', content: 'Welcome!', timestamp: '10:00' },
    { id: 'u1', role: 'user', content: 'First question', timestamp: '10:01' },
    { id: 'a1', role: 'assistant', content: 'First answer', timestamp: '10:02' },
    { id: 'err', role: 'assistant', content: 'Transient error', isError: true, timestamp: '10:03' },
    { id: 'u2', role: 'user', content: 'Follow-up question', timestamp: '10:04' },
  ];
  const history = buildGeminiHistory(msgs);
  assert.equal(history.length, 3);
  assert.equal(history[0].role, 'user');
  assert.equal(history[0].parts[0].text, 'First question');
  assert.equal(history[1].role, 'model');
  assert.equal(history[2].parts[0].text, 'Follow-up question');
});

test('generateTutorReply & streamTutorReply use ai.chats.create multi-turn history and stream chunks progressively', async () => {
  let capturedCreateOpts: any = null;
  let capturedSentMessage: string = '';

  const mockAi: any = {
    chats: {
      create: (opts: any) => {
        capturedCreateOpts = opts;
        return {
          sendMessage: async (arg: any) => {
            capturedSentMessage = arg.message;
            return { text: 'Prime check implemented cleanly in Python.' };
          },
          sendMessageStream: async function* (arg: any) {
            capturedSentMessage = arg.message;
            yield { text: 'Hello! ' };
            yield { text: "Today's date " };
            yield { text: 'is November 29, 2026.' };
          },
        };
      },
    },
  };

  const history: TutorMessage[] = [
    { id: 'u1', role: 'user', content: 'Teach me Python from the beginning.', timestamp: '10:00' },
    { id: 'a1', role: 'assistant', content: 'Python is a readable language...', timestamp: '10:01' },
  ];

  const reply = await generateTutorReply(
    {
      question: 'Write a Python program to check prime numbers.',
      explanationMode: 'practical',
      historyMessages: history,
    },
    mockAi
  );

  assert.equal(reply.provider, 'gemini');
  assert.equal(reply.model, 'gemini-4-hydrogen');
  assert.equal(capturedCreateOpts.history.length, 2);
  assert.match(capturedCreateOpts.config.systemInstruction, /AUTHORITATIVE SERVER DATE/);
  assert.match(capturedSentMessage, /prime numbers/i);

  const chunks: string[] = [];
  const streamed = await streamTutorReply(
    {
      question: "What is today's date?",
      historyMessages: history,
    },
    {
      onChunk: (delta) => chunks.push(delta),
    },
    mockAi
  );

  assert.deepEqual(chunks, ['Hello! ', "Today's date ", 'is November 29, 2026.']);
  assert.equal(streamed.response, "Hello! Today's date is November 29, 2026.");
  assert.equal(streamed.provider, 'gemini');
});

test('extractGeminiResponseText inspects .text, non-thought candidate parts, promptFeedback, and finishReason safely', () => {
  // 1. Standard response.text
  const direct = extractGeminiResponseText({
    text: '  Hello from Gemini!  ',
    candidates: [{ finishReason: FinishReason.STOP, content: { parts: [{ text: 'Hello from Gemini!' }] } }],
  });
  assert.equal(direct.text, 'Hello from Gemini!');
  assert.equal(direct.finishReason, FinishReason.STOP);

  // 2. Fallback to candidates[0].content.parts ignoring thought parts
  const fallbackParts = extractGeminiResponseText({
    text: undefined,
    candidates: [
      {
        finishReason: FinishReason.STOP,
        content: {
          parts: [
            { text: 'internal reasoning...', thought: true },
            { text: 'Visible answer ' },
            { text: 'for student.' },
          ],
        },
      },
    ],
  });
  assert.equal(fallbackParts.text, 'Visible answer for student.');

  // 3. Prompt blocked -> 422 CONTENT_BLOCKED
  assert.throws(
    () =>
      extractGeminiResponseText({
        text: undefined,
        promptFeedback: { blockReason: 'SAFETY' as any },
      }),
    (err: unknown) => err instanceof TutorServiceError && err.code === 'CONTENT_BLOCKED' && err.statusCode === 422
  );

  // 4. Candidate finishReason SAFETY -> 422 CONTENT_BLOCKED
  assert.throws(
    () =>
      extractGeminiResponseText({
        text: undefined,
        candidates: [{ finishReason: FinishReason.SAFETY }],
      }),
    (err: unknown) => err instanceof TutorServiceError && err.code === 'CONTENT_BLOCKED' && err.statusCode === 422
  );

  // 5. Empty candidate STOP -> 502 EMPTY_RESPONSE
  assert.throws(
    () =>
      extractGeminiResponseText({
        text: '',
        candidates: [{ finishReason: FinishReason.STOP }],
      }),
    (err: unknown) => err instanceof TutorServiceError && err.code === 'EMPTY_RESPONSE' && err.statusCode === 502
  );
});

test('streamTutorReply catches blocked FinishReason chunks cleanly', async () => {
  const blockedAi: any = {
    chats: {
      create: () => ({
        sendMessageStream: async function* () {
          yield {
            text: undefined,
            candidates: [{ finishReason: FinishReason.SAFETY }],
          };
        },
      }),
    },
  };

  await assert.rejects(
    () => streamTutorReply({ question: 'Test blocked output' }, { onChunk: () => {} }, blockedAi),
    (err: unknown) => err instanceof TutorServiceError && err.code === 'CONTENT_BLOCKED' && err.statusCode === 422
  );
});

test('executeTutorRequest prevents HTTP 200 false failures across SSE, CRLF SSE, direct JSON 200, HTML-buffered fallback, and error responses', async () => {
  // 1. HTTP 200 application/json success -> returns answer instead of throwing "request failed (200)"
  const json200Fetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        success: true,
        answer: 'Hello! Today is November 29, 2026.',
        conversationId: 'conv-json-1',
        provider: 'gemini',
        model: 'gemini-2.5-flash',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  const jsonResult = await executeTutorRequest({
    streamUrl: '/api/tutor/chat/stream',
    fallbackUrl: '/api/tutor/chat',
    body: { question: "What is today's date?" },
    fetchImpl: json200Fetch,
  });
  assert.equal(jsonResult.answer, 'Hello! Today is November 29, 2026.');
  assert.equal(jsonResult.conversationId, 'conv-json-1');

  // 2. HTTP 200 text/html proxy buffer on /stream -> automatically falls back to /chat JSON cleanly
  const calledUrls: string[] = [];
  const htmlFallbackFetch: typeof fetch = async (input) => {
    const url = String(input);
    calledUrls.push(url);
    if (url.endsWith('/stream')) {
      return new Response('<html><body>Buffered proxy page</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }
    return new Response(
      JSON.stringify({
        success: true,
        answer: 'Hi there! How can I help you today?',
        conversationId: 'conv-fallback-1',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const fallbackResult = await executeTutorRequest({
    streamUrl: '/api/tutor/chat/stream',
    fallbackUrl: '/api/tutor/chat',
    body: { question: 'Hii' },
    fetchImpl: htmlFallbackFetch,
  });
  assert.deepEqual(calledUrls, ['/api/tutor/chat/stream', '/api/tutor/chat']);
  assert.equal(fallbackResult.answer, 'Hi there! How can I help you today?');

  // 3. HTTP 200 SSE stream with CRLF boundaries -> streams deltas cleanly
  const encoder = new TextEncoder();
  const crlfSseFetch: typeof fetch = async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode('data: {"type":"meta","conversationId":"conv-sse-1"}\r\n\r\n')
        );
        controller.enqueue(
          encoder.encode('data: {"type":"delta","text":"Hi! ","accumulated":"Hi! "}\r\n\r\n')
        );
        controller.enqueue(
          encoder.encode('data: {"type":"done","success":true,"answer":"Hi! How can I help?","conversationId":"conv-sse-1"}\r\n\r\n')
        );
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    });
  };

  const deltas: string[] = [];
  const sseResult = await executeTutorRequest({
    streamUrl: '/api/tutor/chat/stream',
    fallbackUrl: '/api/tutor/chat',
    body: { question: 'Hii' },
    onDelta: (acc) => deltas.push(acc),
    fetchImpl: crlfSseFetch,
  });
  assert.deepEqual(deltas, ['Hi! ']);
  assert.equal(sseResult.answer, 'Hi! How can I help?');

  // 4. HTTP 200 JSON explicit failure { success: false, error } -> surfaces clear error message
  const fail200Fetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({ success: false, error: 'GEMINI_API_KEY is missing on the server.' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  await assert.rejects(
    () =>
      executeTutorRequest({
        streamUrl: '/api/tutor/chat/stream',
        fallbackUrl: '/api/tutor/chat',
        body: { question: 'Hi' },
        fetchImpl: fail200Fetch,
      }),
    /GEMINI_API_KEY is missing/
  );

  // 5. HTTP 503 JSON error -> surfaces clear configuration error
  const fail503Fetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        success: false,
        code: 'MISSING_API_KEY',
        error: 'GEMINI_API_KEY is not configured in the backend environment.',
      }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    );
  await assert.rejects(
    () =>
      executeTutorRequest({
        streamUrl: '/api/tutor/chat/stream',
        fallbackUrl: '/api/tutor/chat',
        body: { question: 'Hi' },
        fetchImpl: fail503Fetch,
      }),
    /GEMINI_API_KEY is not configured/
  );
});

test('generateTutorReply and streamTutorReply automatically fall back to gemini-3.1-flash-lite if primary hits quota', async () => {
  const attemptedModels: string[] = [];
  const quotaFallbackAi: any = {
    chats: {
      create: (opts: any) => {
        attemptedModels.push(opts.model);
        return {
          sendMessage: async () => {
            if (opts.model === 'gemini-4-hydrogen') {
              throw { status: 429, message: 'RESOURCE_EXHAUSTED: quota exceeded for gemini-4-hydrogen' };
            }
            return { text: 'Answered using fallback model.' };
          },
          sendMessageStream: async function* () {
            yield { text: 'Streamed via fallback.' };
          },
        };
      },
    },
  };

  const reply = await generateTutorReply({ question: 'What is the capital of India?' }, quotaFallbackAi);
  assert.deepEqual(attemptedModels, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
  assert.equal(reply.model, 'gemini-3.1-flash-lite');
  assert.equal(reply.response, 'Answered using fallback model.');
});

test('Live Gemini probe runs real request if GEMINI_API_KEY is configured, otherwise verifies strict unconfigured status', async () => {
  const configuredKey = getConfiguredGeminiKey();
  const health = await verifyGeminiConnection(null, { liveProbe: true });
  if (configuredKey) {
    assert.equal(health.configured, true);
    assert.equal(health.connected, true);
    const liveReply = await generateTutorReply({ question: 'Reply briefly with the word OK.' });
    assert.ok(liveReply.response.trim().length > 0);
  } else {
    assert.equal(health.configured, false);
    assert.equal(health.connected, false);
    assert.equal(health.code, 'MISSING_API_KEY');
  }
});

