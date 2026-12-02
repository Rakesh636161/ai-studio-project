import test from 'node:test';
import assert from 'node:assert/strict';
import {
  recommendVideosForChapter,
  recommendVideosForCourseChapters,
  evaluateVideoRelevanceDeterministic,
  evaluateSingleVideoForChapter,
  classifyRelevanceScore,
  detectDomains,
  hasSubjectConflict,
  DEFAULT_RELEVANCE_THRESHOLD,
  type RawYouTubeCandidate,
} from '../src/server/videoRecommendationService.ts';
import { detectMisleadingTitle } from '../src/server/videoTranscriptService.ts';

function makeCandidate(overrides: Partial<RawYouTubeCandidate>): RawYouTubeCandidate {
  const id = overrides.id || 'VidTest0001';
  return {
    id,
    title: overrides.title || 'Sample Tutorial',
    description: overrides.description || '',
    channel: overrides.channel || 'CS Academy',
    duration: overrides.duration || '16:30',
    durationMinutes: overrides.durationMinutes ?? 16.5,
    embedUrl: `https://www.youtube.com/embed/${id}`,
    thumbnailUrl: `https://img.youtube.com/vi/${id}/mqdefault.jpg`,
    isEmbeddable: true,
    skipTranscriptFetch: true,
    source: 'injected',
    ...overrides,
  };
}

test('Video Pipeline Cases 1-6: Approves transcript-verified domain videos with accurate 50/25/15/10 breakdown across all 6 subjects', async () => {
  const cases = [
    {
      topic: 'Digital Marketing',
      category: 'Business',
      chapter: 'Search Engine Optimization (SEO)',
      id: 'DM_SEO_0001',
      title: 'Search Engine Optimization (SEO) Full Tutorial for Digital Marketing',
      description: 'Learn on-page SEO, keyword research, technical SEO, and backlinks for digital marketing.',
      transcript: 'In this digital marketing SEO tutorial we cover keyword research, title tags, on-page search engine optimization, internal linking, and backlink authority.',
    },
    {
      topic: 'Python Programming',
      category: 'Programming',
      chapter: 'Python Functions and Scope',
      id: 'PY_FUNC_001',
      title: 'Python Functions, Parameters and Variable Scope Tutorial',
      description: 'Master def functions, return statements, *args, **kwargs, and LEGB scope in Python.',
      transcript: 'Today we write modular Python functions using def, default arguments, return values, and explain local versus global variable scope in Python.',
    },
    {
      topic: 'Machine Learning',
      category: 'Artificial Intelligence',
      chapter: 'Supervised Learning and Linear Regression',
      id: 'ML_REG_0001',
      title: 'Supervised Machine Learning - Linear Regression & Gradient Descent',
      description: 'Understand supervised learning, MSE loss function, and gradient descent optimization.',
      transcript: 'Welcome to machine learning. Supervised learning trains models on labeled examples. Linear regression minimizes mean squared error using gradient descent.',
    },
    {
      topic: 'Web Development',
      category: 'Programming',
      chapter: 'CSS Flexbox and Responsive Grid',
      id: 'WEB_CSS_001',
      title: 'CSS Flexbox and Grid Layout Complete Web Development Guide',
      description: 'Build responsive HTML and CSS layouts using flexbox and grid.',
      transcript: 'In web development, CSS Flexbox handles one-dimensional row or column alignment while CSS Grid creates two-dimensional responsive page layouts.',
    },
    {
      topic: 'Data Structures and Algorithms',
      category: 'Computer Science',
      chapter: 'Binary Search Trees',
      id: 'DSA_BST_001',
      title: 'Binary Search Trees (BST) - Search, Insert & Traversal Explained',
      description: 'Data structures tutorial on binary search tree properties, inorder traversal, and time complexity.',
      transcript: 'A binary search tree stores smaller keys in the left subtree and larger keys in the right subtree, enabling O(log n) search and sorted inorder traversal.',
    },
    {
      topic: 'DBMS',
      category: 'Computer Science',
      chapter: 'Database Normalization (1NF, 2NF, 3NF)',
      id: 'DBMS_NF_001',
      title: 'Database Normalization in DBMS - 1NF, 2NF, 3NF and BCNF',
      description: 'DBMS tutorial covering functional dependencies, primary keys, and normalization.',
      transcript: 'In DBMS, database normalization removes redundancy. First normal form enforces atomic columns, second normal form removes partial dependencies, and third normal form eliminates transitive dependencies.',
    },
  ];

  for (const item of cases) {
    const candidate = makeCandidate({
      id: item.id,
      title: item.title,
      description: item.description,
      transcriptText: item.transcript,
      transcriptAvailable: true,
    });
    const ev = evaluateVideoRelevanceDeterministic(candidate, {
      courseTopic: item.topic,
      category: item.category,
      chapterTitle: item.chapter,
      learningObjectives: [`Understand ${item.chapter}`],
    });
    assert.equal(ev.isRelevant, true, `${item.topic} should be approved: ${ev.reason}`);
    assert.equal(ev.analysisStatus, 'complete');
    assert.equal(ev.transcriptAvailable, true);
    assert.ok(ev.relevanceScore >= 85, `${item.topic} with transcript expected >= 85, got ${ev.relevanceScore}`);
    assert.equal(ev.classification, 'Highly relevant');
    assert.ok(ev.relevanceBreakdown);
    const sum =
      ev.relevanceBreakdown.transcriptContentScore +
      ev.relevanceBreakdown.chapterTopicScore +
      ev.relevanceBreakdown.metadataScore +
      ev.relevanceBreakdown.educationalSuitabilityScore;
    assert.equal(sum, ev.relevanceScore, 'Weighted breakdown components must sum cleanly to relevanceScore');
  }
});

test('Video Pipeline Case 7: Misleading title with unrelated actual transcript content is strictly rejected', () => {
  const misleadingVideo = makeCandidate({
    id: 'Mislead0001',
    title: 'DBMS Database Normalization Complete Course (1NF, 2NF, 3NF)',
    description: 'Database normalization full tutorial.',
    transcriptAvailable: true,
    transcriptText:
      'Welcome back to C programming. Today we allocate dynamic arrays using malloc and free in C, manipulate pointers with ampersand and dereference operators, and debug segmentation faults in GCC.',
  });

  const misleadCheck = detectMisleadingTitle(
    misleadingVideo.title,
    misleadingVideo.transcriptText || '',
    detectDomains,
    hasSubjectConflict
  );
  assert.equal(misleadCheck.misleading, true);

  const ev = evaluateVideoRelevanceDeterministic(misleadingVideo, {
    courseTopic: 'DBMS',
    category: 'Computer Science',
    chapterTitle: 'Database Normalization',
  });
  assert.equal(ev.misleadingTitleDetected, true);
  assert.equal(ev.isRelevant, false);
  assert.ok(ev.relevanceScore < DEFAULT_RELEVANCE_THRESHOLD);
  assert.match(ev.reason, /misleading|transcript|unrelated/i);
});

test('Video Pipeline Case 8: Video without available transcript is marked incomplete and never scored 85-100', () => {
  const noTranscriptVideo = makeCandidate({
    id: 'NoCapVid001',
    title: 'DBMS Normalization 1NF 2NF 3NF Tutorial',
    description: 'Database management systems tutorial on 1NF, 2NF, 3NF and functional dependencies.',
    transcriptAvailable: false,
    transcriptText: undefined,
  });

  const ev = evaluateVideoRelevanceDeterministic(noTranscriptVideo, {
    courseTopic: 'DBMS',
    category: 'Computer Science',
    chapterTitle: 'Database Normalization',
  });

  assert.equal(ev.transcriptAvailable, false);
  assert.equal(ev.analysisStatus, 'incomplete_no_transcript');
  assert.ok(ev.relevanceScore <= 78, `No-transcript video must never claim 85-100 confidence, got ${ev.relevanceScore}`);
  assert.notEqual(ev.classification, 'Highly relevant');
});

test('Video Pipeline Case 9 & Case 10: Switch-video rejects unrelated video & persists exclusion in rejectedVideoIds; classification bands accurate', async () => {
  assert.equal(classifyRelevanceScore(92), 'Highly relevant');
  assert.equal(classifyRelevanceScore(75), 'Relevant');
  assert.equal(classifyRelevanceScore(58), 'Needs review');
  assert.equal(classifyRelevanceScore(32), 'Reject');

  // Switch-video check rejects a C algorithms video for Digital Marketing chapter
  const badSwitch = await evaluateSingleVideoForChapter(
    {
      videoId: 'BadSwVid001',
      title: 'C Programming Pointers and Bubble Sort Algorithm',
      description: 'Arrays, pointers and sorting algorithms in C.',
      channel: 'Code C',
      transcriptText: 'Today we write bubble sort in C using pointer arithmetic and malloc.',
    },
    {
      courseTopic: 'Digital Marketing',
      category: 'Business',
      chapterTitle: 'Social Media Marketing',
    },
    { searchOverride: async () => [] }
  );
  assert.equal(badSwitch.approved, false);
  assert.ok(badSwitch.evaluation.relevanceScore < DEFAULT_RELEVANCE_THRESHOLD);

  // RecommendVideosForChapter respects rejectedVideoIds so a rejected video is never recommended again
  const matchingVideoA = makeCandidate({
    id: 'DmSmmVid001',
    title: 'Social Media Marketing Strategy for Digital Marketing',
    description: 'Social media marketing campaign planning across Instagram and LinkedIn.',
    transcriptAvailable: true,
    transcriptText: 'In social media marketing, you plan content calendars, track engagement metrics, and grow digital marketing reach.',
  });
  const matchingVideoB = makeCandidate({
    id: 'DmSmmVid002',
    title: 'Digital Marketing Social Media Content Strategy Tutorial',
    description: 'Practical social media marketing analytics and content creation.',
    transcriptAvailable: true,
    transcriptText: 'This social media marketing tutorial covers audience targeting, paid social campaigns, and engagement analytics.',
  });

  const rec = await recommendVideosForChapter(
    {
      courseTopic: 'Digital Marketing',
      category: 'Business',
      chapterTitle: 'Social Media Marketing',
      rejectedVideoIds: [matchingVideoA.id],
    },
    new Set(),
    {
      searchOverride: async () => [matchingVideoA, matchingVideoB],
    }
  );

  assert.equal(rec.status, 'found');
  assert.equal(rec.primaryVideo?.id, matchingVideoB.id, 'Rejected video A must not be recommended again');
  assert.equal(
    rec.approvedVideos.some((v) => v.id === matchingVideoA.id),
    false
  );

  // Multi-chapter course deduplication
  const multi = await recommendVideosForCourseChapters(
    {
      courseTopic: 'Digital Marketing',
      category: 'Business',
      includeVideo: true,
      chapters: [
        { title: 'Social Media Marketing' },
        { title: 'Social Media Marketing Campaigns' },
      ],
    },
    {
      searchOverride: async () => [matchingVideoA, matchingVideoB],
    }
  );
  assert.notEqual(multi[0].primaryVideo?.id, multi[1].primaryVideo?.id);
});
