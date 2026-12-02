import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Bot,
  Send,
  BookOpen,
  Copy,
  Check,
  User as UserIcon,
  Terminal,
  RotateCcw,
  RefreshCw,
  History,
  Trash2,
  Plus,
  AlertCircle,
  X,
  MessageSquare,
  Square,
  Sparkles,
} from 'lucide-react';
import { Course, User, TutorMessage, TutorConversation } from '../types';
import { Sidebar } from '../components/Sidebar';
import { Navbar } from '../components/Navbar';
import { MarkdownView } from '../components/MarkdownView';
import { executeTutorRequest } from '../utils/tutorStreamClient';

interface AiTutorPageProps {
  user: User;
  courses: Course[];
  onLogout: () => void;
}

const QUICK_STARTER_PROMPTS = [
  "What is today's date?",
  'Write a Python program to check prime numbers.',
  'Explain DBMS with a real-world example.',
  'Teach me artificial intelligence in simple English.',
];

export const AiTutorPage: React.FC<AiTutorPageProps> = ({
  user,
  courses,
  onLogout,
}) => {
  const navigate = useNavigate();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  const [selectedCourseId, setSelectedCourseId] = useState<string>('general');
  const [selectedChapterTitle, setSelectedChapterTitle] = useState<string>('');
  const [explanationMode, setExplanationMode] = useState<'simple' | 'detailed' | 'practical'>('simple');
  const [questionInput, setQuestionInput] = useState('');
  const [codeInput, setCodeInput] = useState('');
  const [showCodeInput, setShowCodeInput] = useState(false);

  const [isStreaming, setIsStreaming] = useState(false);
  const [streamingMsgId, setStreamingMsgId] = useState<string | null>(null);
  const [isRegenerating, setIsRegenerating] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [conversations, setConversations] = useState<TutorConversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [isStartingFreshChat, setIsStartingFreshChat] = useState<boolean>(false);

  const buildWelcomeMessage = (): TutorMessage => ({
    id: 'welcome',
    role: 'assistant',
    content: `Hello ${user.name}! I am your **AlphaWave AI Tutor**, powered by Google Gemini.\n\nAsk me anything across general knowledge, programming, math, writing, or your enrolled courses and PDF study materials.`,
    explanationMode: 'simple',
    timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  });

  const [messages, setMessages] = useState<TutorMessage[]>([buildWelcomeMessage()]);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const selectedCourse = courses.find((c) => c.id === selectedCourseId);
  const modePreference: 'general' | 'course' =
    selectedCourseId === 'general' ? 'general' : 'course';

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isStreaming, isRegenerating]);

  // Abort active stream cleanly on unmount
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const fetchAllConversations = async () => {
    const token = localStorage.getItem('coursestudio_token') || user.id;
    try {
      const res = await fetch('/api/tutor/conversations', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        setConversations(Array.isArray(data.conversations) ? data.conversations : []);
      }
    } catch (err) {
      console.warn('Could not load conversation list:', err);
    }
  };

  // Clear and reload per-user conversations cleanly when logged-in user changes
  useEffect(() => {
    abortControllerRef.current?.abort();
    setActiveConversationId(null);
    setConversations([]);
    setMessages([buildWelcomeMessage()]);
    setErrorBanner(null);
    fetchAllConversations();
  }, [user.id]);

  // Load past conversation when course changes (unless selecting a specific conversation)
  useEffect(() => {
    if (!selectedCourseId) return;
    if (isStartingFreshChat) {
      setIsStartingFreshChat(false);
      return;
    }

    const fetchCourseHistory = async () => {
      const token = localStorage.getItem('coursestudio_token') || user.id;
      try {
        const res = await fetch(`/api/tutor/conversations/${selectedCourseId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const data = await res.json();
          if (data.conversation?.messages && data.conversation.messages.length > 0) {
            setActiveConversationId(data.conversation.id);
            setMessages(data.conversation.messages);
          } else {
            setActiveConversationId(null);
            setMessages([buildWelcomeMessage()]);
          }
        }
      } catch (err) {
        console.warn('Could not load chat history:', err);
      }
    };
    fetchCourseHistory();
  }, [selectedCourseId]);

  const handleSelectConversation = (conv: TutorConversation) => {
    abortControllerRef.current?.abort();
    setIsStartingFreshChat(true);
    setSelectedCourseId(conv.courseId || 'general');
    setSelectedChapterTitle(conv.chapterTitle || '');
    setActiveConversationId(conv.id);
    setMessages(conv.messages && conv.messages.length > 0 ? conv.messages : [buildWelcomeMessage()]);
    setErrorBanner(null);
    setHistoryOpen(false);
  };

  const handleNewChat = () => {
    abortControllerRef.current?.abort();
    setActiveConversationId(null);
    setErrorBanner(null);
    setIsStreaming(false);
    setIsRegenerating(false);
    setStreamingMsgId(null);
    setMessages([
      {
        id: `welcome-${Date.now()}`,
        role: 'assistant',
        content: `Started a fresh conversation (${
          modePreference === 'general' ? 'General AI mode' : `Course mode: ${selectedCourse?.title || 'Selected Course'}`
        }). Ask any question—from everyday queries and programming to deep course concepts.`,
        explanationMode,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      },
    ]);
    setQuestionInput('');
    setCodeInput('');
    setShowCodeInput(false);
    setHistoryOpen(false);
    textareaRef.current?.focus();
  };

  const handleDeleteConversation = async (convId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const token = localStorage.getItem('coursestudio_token') || user.id;
    try {
      const res = await fetch(`/api/tutor/conversations/${convId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        setConversations((prev) => prev.filter((c) => c.id !== convId));
        if (activeConversationId === convId) {
          handleNewChat();
        }
      } else {
        setErrorBanner('Could not delete that chat session. Please try again.');
      }
    } catch {
      setErrorBanner('Network error while deleting chat session.');
    }
  };

  const handleStopGeneration = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setIsStreaming(false);
    setIsRegenerating(false);
    setStreamingMsgId(null);
  };

  const streamTutorRequest = async (params: {
    question: string;
    attachedCode: string;
    regenerate?: boolean;
    appendUserMessage?: boolean;
    replaceErrorMsgId?: string;
  }) => {
    if (isStreaming || isRegenerating) return;

    const cleanQuestion = params.question.trim();
    const cleanCode = params.attachedCode.trim();
    if (!params.regenerate && !cleanQuestion) return;

    setErrorBanner(null);
    if (params.replaceErrorMsgId) {
      setMessages((prev) => prev.filter((m) => m.id !== params.replaceErrorMsgId));
    }

    const nowTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (!params.regenerate && params.appendUserMessage !== false) {
      const userMsg: TutorMessage = {
        id: `u-${Date.now()}`,
        role: 'user',
        content: cleanQuestion,
        codeSnippet: cleanCode || undefined,
        explanationMode,
        timestamp: nowTime,
      };
      setMessages((prev) => [...prev, userMsg]);
    }

    const tempAssistantId = `a-stream-${Date.now()}`;
    if (params.regenerate) {
      setIsRegenerating(true);
      setMessages((prev) => {
        const lastAssistantIdx = [...prev].reverse().findIndex((m) => m.role === 'assistant');
        const base = lastAssistantIdx === -1 ? prev : prev.slice(0, prev.length - 1 - lastAssistantIdx);
        return [
          ...base,
          {
            id: tempAssistantId,
            role: 'assistant',
            content: '',
            explanationMode,
            timestamp: nowTime,
          },
        ];
      });
    } else {
      setMessages((prev) => [
        ...prev,
        {
          id: tempAssistantId,
          role: 'assistant',
          content: '',
          explanationMode,
          timestamp: nowTime,
        },
      ]);
    }

    setIsStreaming(true);
    setStreamingMsgId(tempAssistantId);

    const controller = new AbortController();
    abortControllerRef.current = controller;
    const token = localStorage.getItem('coursestudio_token') || user.id;
    const isFreshSession = !activeConversationId;

    try {
      const requestBody = {
        conversationId: activeConversationId || undefined,
        newChat: !params.regenerate && isFreshSession,
        regenerate: Boolean(params.regenerate),
        courseId: selectedCourseId,
        chapterTitle: selectedChapterTitle || '',
        question: cleanQuestion,
        explanationMode,
        codeContext: cleanCode || undefined,
        modePreference,
      };

      const result = await executeTutorRequest({
        streamUrl: '/api/tutor/chat/stream',
        fallbackUrl: params.regenerate ? '/api/tutor/regenerate' : '/api/tutor/chat',
        body: requestBody,
        headers: {
          Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
        onMeta: (meta) => {
          if (meta.conversationId && !activeConversationId) {
            setActiveConversationId(meta.conversationId);
          }
        },
        onDelta: (accumulatedText) => {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === tempAssistantId ? { ...m, content: accumulatedText } : m
            )
          );
        },
      });

      if (result.conversationId) {
        setActiveConversationId(result.conversationId);
      }
      setMessages((prev) =>
        prev.map((m) =>
          m.id === tempAssistantId
            ? {
                ...m,
                content: result.answer,
                intent: result.intent,
                explanationMode: result.explanationMode || explanationMode,
              }
            : m
        )
      );
      fetchAllConversations();
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        // User clicked Stop — keep whatever text already streamed, or remove empty placeholder
        setMessages((prev) =>
          prev
            .map((m) =>
              m.id === tempAssistantId && !m.content.trim()
                ? null
                : m
            )
            .filter(Boolean) as TutorMessage[]
        );
        fetchAllConversations();
        return;
      }

      const friendlyErr =
        err?.message || 'Unable to reach Gemini AI Tutor. Check your backend GEMINI_API_KEY configuration and retry.';
      setMessages((prev) =>
        prev.map((m) =>
          m.id === tempAssistantId
            ? {
                ...m,
                content: friendlyErr,
                isError: true,
                retryQuestion: cleanQuestion,
                retryCodeContext: cleanCode || undefined,
              }
            : m
        )
      );
    } finally {
      abortControllerRef.current = null;
      setIsStreaming(false);
      setIsRegenerating(false);
      setStreamingMsgId(null);
    }
  };

  const handleSendMessage = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!questionInput.trim() || isStreaming || isRegenerating) return;
    const q = questionInput.trim();
    const c = codeInput.trim();
    setQuestionInput('');
    setCodeInput('');
    setShowCodeInput(false);
    await streamTutorRequest({ question: q, attachedCode: c, appendUserMessage: true });
  };

  const handleQuickPrompt = async (promptText: string) => {
    if (isStreaming || isRegenerating) return;
    setQuestionInput('');
    await streamTutorRequest({ question: promptText, attachedCode: '', appendUserMessage: true });
  };

  const handleRegenerateLast = async () => {
    if (isStreaming || isRegenerating) return;
    const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
    if (!lastUserMsg) return;
    await streamTutorRequest({
      question: lastUserMsg.content,
      attachedCode: lastUserMsg.codeSnippet || '',
      regenerate: true,
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendMessage();
    }
  };

  const copyText = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const lastAssistantId = [...messages]
    .reverse()
    .find((m) => m.role === 'assistant' && !m.id.startsWith('welcome') && !m.isError)?.id;

  const hasUserMessages = messages.some((m) => m.role === 'user');

  return (
    <div className="h-dvh overflow-hidden bg-[#FAFAFC] dark:bg-slate-950 flex flex-col md:flex-row text-slate-800 dark:text-slate-100">
      <Sidebar
        courses={courses}
        user={user}
        onLogout={onLogout}
        isOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
      />

      <div className="flex-1 md:pl-64 flex flex-col min-w-0 min-h-0 h-full overflow-hidden">
        <Navbar
          user={user}
          onOpenSidebar={() => setSidebarOpen(true)}
          onOpenProfileModal={() => navigate('/profile')}
        />

        <div className="flex-1 flex min-h-0 max-w-6xl mx-auto w-full p-3 sm:p-5 gap-4">
          {/* Conversation History Drawer / Desktop Column */}
          {historyOpen && (
            <div
              className="fixed inset-0 z-40 bg-black/40 lg:hidden"
              onClick={() => setHistoryOpen(false)}
            />
          )}
          <aside
            className={`${
              historyOpen
                ? 'fixed inset-y-0 left-0 z-50 w-72 translate-x-0'
                : 'hidden lg:flex lg:w-64 lg:shrink-0'
            } flex-col bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-none lg:rounded-2xl p-3 shadow-xs overflow-hidden`}
          >
            <div className="flex items-center justify-between pb-2.5 mb-2 border-b border-slate-100 dark:border-slate-800">
              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800 dark:text-slate-100">
                <History className="w-4 h-4 text-[#8150E8]" />
                <span>Chat History</span>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={handleNewChat}
                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold bg-purple-50 dark:bg-purple-950/50 text-[#8150E8] hover:bg-purple-100 rounded-lg cursor-pointer"
                  aria-label="Start new chat"
                >
                  <Plus className="w-3 h-3" />
                  <span>New</span>
                </button>
                <button
                  type="button"
                  onClick={() => setHistoryOpen(false)}
                  className="p-1 text-slate-400 hover:text-slate-600 lg:hidden cursor-pointer"
                  aria-label="Close history drawer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto space-y-1.5 pr-1">
              {conversations.length === 0 ? (
                <div className="text-center py-8 px-2 text-xs text-slate-400">
                  <MessageSquare className="w-6 h-6 mx-auto mb-2 text-slate-300" />
                  <p>No saved chats yet. Ask a question to begin.</p>
                </div>
              ) : (
                conversations.map((conv) => {
                  const isActive = conv.id === activeConversationId;
                  const titleText =
                    conv.title || conv.messages?.[0]?.content?.slice(0, 40) || 'Conversation';
                  return (
                    <div
                      key={conv.id}
                      className={`group flex items-start justify-between gap-1.5 p-2 rounded-xl border transition-colors ${
                        isActive
                          ? 'bg-purple-50 dark:bg-purple-950/40 border-purple-200 dark:border-purple-800'
                          : 'bg-slate-50/70 dark:bg-slate-800/50 border-transparent hover:border-slate-200 dark:hover:border-slate-700'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => handleSelectConversation(conv)}
                        className="min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <p className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate">
                          {titleText}
                        </p>
                        <p className="text-[10px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                          {conv.courseTitle || 'General'} · {conv.messages?.length || 0} msgs
                        </p>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => handleDeleteConversation(conv.id, e)}
                        className="p-1 text-slate-400 hover:text-rose-600 opacity-70 group-hover:opacity-100 transition-opacity shrink-0 cursor-pointer"
                        aria-label={`Delete conversation ${titleText}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </aside>

          {/* Main Chat Column */}
          <div className="flex-1 flex flex-col min-w-0 min-h-0">
            {/* Top Control Bar */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3 sm:p-4 shadow-xs mb-3 shrink-0 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <button
                  type="button"
                  onClick={() => setHistoryOpen(true)}
                  className="p-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 lg:hidden cursor-pointer"
                  aria-label="Open chat history"
                >
                  <History className="w-4 h-4" />
                </button>
                <div className="w-8 h-8 rounded-xl bg-purple-50 dark:bg-purple-950/40 text-[#8150E8] flex items-center justify-center shrink-0">
                  <Bot className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h1 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 leading-tight truncate">
                    AlphaWave AI Tutor
                  </h1>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    {modePreference === 'general'
                      ? 'General AI Assistant · Open-ended knowledge, coding & reasoning'
                      : `Course Assistant · ${selectedCourse?.title || 'Course Context'}`}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {/* Assistant Context: General AI vs Course Assistant */}
                <div className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
                  <BookOpen className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <select
                    aria-label="Assistant Context Mode"
                    value={selectedCourseId}
                    onChange={(e) => {
                      setSelectedCourseId(e.target.value);
                      setSelectedChapterTitle('');
                      setActiveConversationId(null);
                    }}
                    className="bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-2.5 py-1.5 text-xs text-slate-700 dark:text-slate-200 focus:outline-none max-w-[180px]"
                  >
                    <option value="general">General AI Assistant</option>
                    {courses.map((c) => (
                      <option key={c.id} value={c.id}>
                        Course: {c.title}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Chapter Context (when course selected) */}
                {selectedCourse && selectedCourse.chapters?.length > 0 && (
                  <select
                    aria-label="Chapter Context"
                    value={selectedChapterTitle}
                    onChange={(e) => setSelectedChapterTitle(e.target.value)}
                    className="bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-2.5 py-1.5 text-xs text-slate-700 dark:text-slate-200 focus:outline-none max-w-[165px]"
                  >
                    <option value="">All Chapters</option>
                    {selectedCourse.chapters.map((ch) => (
                      <option key={ch.id || ch.chapterNumber} value={ch.title}>
                        Ch {ch.chapterNumber}: {ch.title}
                      </option>
                    ))}
                  </select>
                )}

                {/* Explanation Style */}
                <select
                  aria-label="Explanation Style"
                  value={explanationMode}
                  onChange={(e) => setExplanationMode(e.target.value as any)}
                  className="bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-2.5 py-1.5 text-xs text-slate-700 dark:text-slate-200 focus:outline-none"
                >
                  <option value="simple">Simple & Natural</option>
                  <option value="detailed">Detailed Academic</option>
                  <option value="practical">Code & Practical</option>
                </select>

                {/* New Chat Button */}
                <button
                  type="button"
                  onClick={handleNewChat}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-semibold transition-colors cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>New Chat</span>
                </button>
              </div>
            </div>

            {/* Inline Dismissible Error Banner */}
            {errorBanner && (
              <div
                role="alert"
                className="mb-3 p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200 flex items-center justify-between gap-2 shrink-0"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                  <span className="break-words">{errorBanner}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setErrorBanner(null)}
                  className="p-1 text-rose-500 hover:text-rose-700 cursor-pointer shrink-0"
                  aria-label="Dismiss error banner"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Chat Messages Container */}
            <div className="flex-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 sm:p-6 overflow-y-auto space-y-5 shadow-xs min-h-0">
              {messages.map((msg) => {
                const isUser = msg.role === 'user';
                const isActivelyStreaming = msg.id === streamingMsgId && isStreaming;
                const fullCopyText = msg.codeSnippet
                  ? `${msg.content}\n\n\`\`\`\n${msg.codeSnippet}\n\`\`\``
                  : msg.content;
                const isLastAssistant = !isUser && msg.id === lastAssistantId;

                return (
                  <div
                    key={msg.id}
                    className={`flex gap-3 max-w-3xl ${isUser ? 'ml-auto flex-row-reverse' : ''}`}
                  >
                    <div
                      className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 text-white ${
                        isUser
                          ? 'bg-slate-700'
                          : msg.isError
                          ? 'bg-rose-600'
                          : 'bg-[#8150E8]'
                      }`}
                    >
                      {isUser ? <UserIcon className="w-4 h-4" /> : <Bot className="w-4 h-4" />}
                    </div>

                    <div className={`space-y-1.5 min-w-0 max-w-full ${isUser ? 'text-right' : ''}`}>
                      <div
                        className={`inline-block p-3.5 sm:p-4 rounded-2xl text-xs sm:text-sm leading-relaxed text-left max-w-full overflow-x-auto ${
                          isUser
                            ? 'bg-[#8150E8] text-white rounded-tr-none'
                            : msg.isError
                            ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-900 dark:text-rose-100 border border-rose-200 dark:border-rose-800 rounded-tl-none'
                            : 'bg-slate-50 dark:bg-slate-800/80 text-slate-800 dark:text-slate-100 border border-slate-200/80 dark:border-slate-700/80 rounded-tl-none'
                        }`}
                      >
                        {isUser ? (
                          <div className="whitespace-pre-wrap break-words">{msg.content}</div>
                        ) : isActivelyStreaming && !msg.content ? (
                          <div className="flex items-center gap-2 text-xs text-slate-500">
                            <span className="flex items-center gap-1">
                              <span className="w-1.5 h-1.5 rounded-full bg-[#8150E8] animate-bounce [animation-delay:-0.2s]" />
                              <span className="w-1.5 h-1.5 rounded-full bg-[#8150E8] animate-bounce [animation-delay:-0.1s]" />
                              <span className="w-1.5 h-1.5 rounded-full bg-[#8150E8] animate-bounce" />
                            </span>
                            <span>
                              {isRegenerating ? 'Regenerating response...' : 'Gemini is thinking...'}
                            </span>
                          </div>
                        ) : (
                          <>
                            <MarkdownView content={msg.content} />
                            {isActivelyStreaming && (
                              <span
                                aria-hidden="true"
                                className="inline-block w-1.5 h-3.5 ml-1 align-middle bg-[#8150E8] animate-pulse"
                              />
                            )}
                          </>
                        )}

                        {msg.codeSnippet && (
                          <div className="mt-3 pt-3 border-t border-slate-200 dark:border-slate-700">
                            <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 mb-1">
                              <span>Attached Code</span>
                              <button
                                type="button"
                                onClick={() => copyText(msg.codeSnippet!, `${msg.id}-code`)}
                                className="inline-flex items-center gap-1 hover:text-[#8150E8] cursor-pointer"
                              >
                                {copiedId === `${msg.id}-code` ? (
                                  <Check className="w-3 h-3 text-emerald-500" />
                                ) : (
                                  <Copy className="w-3 h-3" />
                                )}
                                <span>{copiedId === `${msg.id}-code` ? 'Copied' : 'Copy Code'}</span>
                              </button>
                            </div>
                            <pre className="bg-slate-900 text-slate-100 p-3 rounded-xl overflow-x-auto font-mono text-[11px] leading-normal">
                              <code>{msg.codeSnippet}</code>
                            </pre>
                          </div>
                        )}
                      </div>

                      {/* Footer row: Timestamp + Copy / Regenerate / Retry */}
                      {!isActivelyStreaming && (
                        <div
                          className={`flex flex-wrap items-center gap-3 text-[11px] text-slate-400 px-1 ${
                            isUser ? 'justify-end' : 'justify-start'
                          }`}
                        >
                          <span>{msg.timestamp}</span>

                          {!isUser && !msg.isError && msg.content.trim().length > 0 && (
                            <button
                              type="button"
                              onClick={() => copyText(fullCopyText, msg.id)}
                              className="inline-flex items-center gap-1 text-slate-500 hover:text-[#8150E8] transition-colors cursor-pointer"
                              aria-label="Copy response"
                            >
                              {copiedId === msg.id ? (
                                <>
                                  <Check className="w-3 h-3 text-emerald-500" />
                                  <span className="text-emerald-600 font-medium">Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3 h-3" />
                                  <span>Copy</span>
                                </>
                              )}
                            </button>
                          )}

                          {isLastAssistant && (
                            <button
                              type="button"
                              onClick={handleRegenerateLast}
                              disabled={isRegenerating || isStreaming}
                              className="inline-flex items-center gap-1 text-slate-500 hover:text-[#8150E8] disabled:opacity-40 transition-colors cursor-pointer"
                            >
                              <RefreshCw className="w-3 h-3" />
                              <span>Regenerate</span>
                            </button>
                          )}

                          {msg.isError && msg.retryQuestion && (
                            <button
                              type="button"
                              onClick={() =>
                                streamTutorRequest({
                                  question: msg.retryQuestion!,
                                  attachedCode: msg.retryCodeContext || '',
                                  appendUserMessage: false,
                                  replaceErrorMsgId: msg.id,
                                })
                              }
                              disabled={isStreaming}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-100 text-rose-700 hover:bg-rose-200 font-semibold cursor-pointer"
                            >
                              <RefreshCw className="w-3 h-3" />
                              <span>Retry</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {/* Quick Starter Prompts on fresh chat */}
              {!hasUserMessages && !isStreaming && (
                <div className="pt-2 pl-11 grid grid-cols-1 sm:grid-cols-2 gap-2 max-w-2xl">
                  {QUICK_STARTER_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => handleQuickPrompt(prompt)}
                      className="flex items-center gap-2 text-left p-2.5 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 hover:border-[#8150E8] hover:bg-purple-50/40 dark:hover:bg-purple-950/30 text-xs text-slate-700 dark:text-slate-200 transition-colors cursor-pointer"
                    >
                      <Sparkles className="w-3.5 h-3.5 text-[#8150E8] shrink-0" />
                      <span className="line-clamp-1">{prompt}</span>
                    </button>
                  ))}
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>

            {/* Input Container */}
            <form onSubmit={handleSendMessage} className="mt-3 shrink-0 space-y-2">
              {showCodeInput && (
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3 shadow-xs">
                  <div className="flex items-center justify-between text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1.5">
                    <div className="flex items-center gap-1.5">
                      <Terminal className="w-3.5 h-3.5 text-[#8150E8]" />
                      <span>Attach Code or Snippet</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowCodeInput(false)}
                      className="text-slate-400 hover:text-slate-600 text-xs cursor-pointer"
                    >
                      Hide
                    </button>
                  </div>
                  <textarea
                    value={codeInput}
                    onChange={(e) => setCodeInput(e.target.value)}
                    placeholder="// Paste your code here..."
                    rows={3}
                    className="w-full text-xs font-mono bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-2.5 text-slate-800 dark:text-slate-200 focus:outline-none"
                  />
                </div>
              )}

              <div className="flex items-center gap-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-2 shadow-xs focus-within:border-[#8150E8] focus-within:ring-2 focus-within:ring-purple-100 transition-all">
                <button
                  type="button"
                  onClick={() => setShowCodeInput((prev) => !prev)}
                  className={`p-2 rounded-xl transition-colors cursor-pointer shrink-0 ${
                    showCodeInput
                      ? 'bg-purple-50 dark:bg-purple-950/40 text-[#8150E8]'
                      : 'text-slate-400 hover:text-slate-600'
                  }`}
                  aria-label="Attach code snippet"
                >
                  <Terminal className="w-4 h-4" />
                </button>

                <textarea
                  ref={textareaRef}
                  value={questionInput}
                  onChange={(e) => setQuestionInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="Message AlphaWave AI Tutor..."
                  rows={1}
                  className="flex-1 text-xs sm:text-sm bg-transparent border-none text-slate-800 dark:text-slate-100 focus:outline-none resize-none py-1.5 px-2 min-w-0"
                />

                {isStreaming ? (
                  <button
                    type="button"
                    onClick={handleStopGeneration}
                    className="px-3 py-2 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 transition-all cursor-pointer shrink-0 flex items-center gap-1.5 text-xs font-semibold"
                    aria-label="Stop generating"
                  >
                    <Square className="w-3.5 h-3.5 fill-current" />
                    <span>Stop</span>
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!questionInput.trim() || isRegenerating}
                    className="p-2.5 rounded-xl bg-[#8150E8] text-white hover:opacity-90 disabled:opacity-40 transition-all cursor-pointer shrink-0 flex items-center justify-center"
                    aria-label="Send message"
                  >
                    <Send className="w-4 h-4" />
                  </button>
                )}
              </div>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};
