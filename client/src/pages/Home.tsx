import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useChat, type Message } from "@/hooks/use-chat";
import { useChatStream } from "@/hooks/use-chat-stream";
import { useInsight } from "@/hooks/use-insight";
import { Sidebar, type Conversation } from "@/components/Sidebar";
import { TopNav, type TabType } from "@/components/TopNav";
import { ChatInput } from "@/components/ChatInput";
import { SqlBlock } from "@/components/SqlBlock";
import { DataTable } from "@/components/DataTable";
import { DataChart, ChartToggle, canShowChart } from "@/components/DataChart";
import { StepProgress } from "@/components/StepProgress";
import { SettingsPage } from "@/components/SettingsPage";
import { DatabasePage } from "@/components/DatabasePage";
import { FileUploadDialog } from "@/components/FileUploadDialog";
import { ProvenanceFootnote } from "@/components/ProvenanceFootnote";
import { InsightOverlay } from "@/components/InsightOverlay";
import { BeeIcon } from "@/components/BeeIcon";
import { motion, AnimatePresence } from "framer-motion";
import {
  Filter,
  User,
  AlertCircle,
  Sparkles,
  Database,
  Brain,
  Loader2,
} from "lucide-react";
import type { Dataset, ColumnInfo } from "@shared/schema";
import { canEnableInference } from "@shared/inference";
import { scanColumnsInSql, isAnalyzableColumn } from "@/lib/insight";

interface SampleQuestionsResponse {
  questions: string[];
  datasetQuestions: {
    datasetId: number;
    datasetName: string;
    questions: string[];
  }[];
}

const STORAGE_KEY = "sqlchat_history_v2";
const MAX_CONVERSATIONS = 20;
const MAX_MESSAGES = 80;

interface StoredConversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: Message[];
  datasetId?: number | null;
  insight?: string | null;
}

interface AppSettings {
  modelName: string;
  temperature: number;
}

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversationMessages, setConversationMessages] = useState<
    Record<string, Message[]>
  >({});
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<
    string | null
  >(null);
  const [activeTab, setActiveTab] = useState<TabType>("chat");
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("sidebarCollapsed");
      return saved === "true";
    }
    return false;
  });
  const [isDarkMode, setIsDarkMode] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("theme");
      return saved ? saved === "dark" : true;
    }
    return true;
  });
  const [settings, setSettings] = useState<AppSettings>(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("sqlchat_settings");
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch {}
      }
    }
    return {
      modelName: "mistralai/mistral-7b-instruct:free",
      temperature: 0,
    };
  });
  const [isFileDialogOpen, setIsFileDialogOpen] = useState(false);
  const [datasetRefreshKey, setDatasetRefreshKey] = useState(0);
  const [showChartForMessage, setShowChartForMessage] = useState<
    Record<string, boolean>
  >({});
  const [selectedDatasetId, setSelectedDatasetId] = useState<number | null>(null);
  const [conversationDatasets, setConversationDatasets] = useState<Record<string, number | null>>({});
  const [conversationInsights, setConversationInsights] = useState<Record<string, string>>({});

  const bottomRef = useRef<HTMLDivElement>(null);
  const hasInitialized = useRef(false);
  const chatMutation = useChat();

  // 폴백 함수: 스트리밍 실패 시 기존 chatMutation 사용
  const handleFallback = useCallback((message: string, datasetId?: number) => {
    chatMutation.mutate(
      { message, datasetId: datasetId || undefined },
      {
        onSuccess: (data) => {
          const responseMessage: Message = {
            id: crypto.randomUUID(),
            role: "assistant",
            content: data.answer,
            sql: data.sql,
            data: data.data,
            error: (data as any).error,
            provenance: (data as any).provenance,
            timestamp: new Date(),
          };
          setMessages((prev) => [...prev, responseMessage]);
        },
        onError: (error) => {
          const errorMessage: Message = {
            id: crypto.randomUUID(),
            role: "assistant",
            content: "죄송합니다, 요청을 처리하는 중 오류가 발생했습니다.",
            error: error.message,
            timestamp: new Date(),
          };
          setMessages((prev) => [...prev, errorMessage]);
        },
      },
    );
  }, [chatMutation]);

  const stream = useChatStream({ onFallback: handleFallback });

  // Fetch dynamic sample questions based on uploaded datasets
  const { data: sampleQuestionsData } = useQuery<SampleQuestionsResponse>({
    queryKey: ["/api/sample-questions", datasetRefreshKey],
    queryFn: async () => {
      const res = await fetch("/api/sample-questions");
      if (!res.ok) throw new Error("Failed to fetch sample questions");
      return res.json();
    },
    staleTime: 30000, // Cache for 30 seconds
  });

  // Fetch datasets for selection
  const { data: datasetsList } = useQuery<Dataset[]>({
    queryKey: ["/api/datasets", datasetRefreshKey],
    queryFn: async () => {
      const res = await fetch("/api/datasets");
      if (!res.ok) throw new Error("Failed to fetch datasets");
      return res.json();
    },
  });

  // 인사이트 활성화 조건 계산
  const inferenceStatus = useMemo(() => {
    const zero = canEnableInference({
      recentUniqueQuestionCount: 0,
      analyzableColumnCount: 0,
      distinctUsedAnalyzableColumns: 0,
      datasetRowCount: 0,
    });
    if (!selectedDatasetId || !datasetsList) return zero;

    const dataset = datasetsList.find((d) => d.id === selectedDatasetId);
    if (!dataset) return zero;

    const columns: ColumnInfo[] = dataset.columnInfo
      ? typeof dataset.columnInfo === "string"
        ? JSON.parse(dataset.columnInfo)
        : dataset.columnInfo
      : [];

    const analyzableColumnNames = columns.filter(isAnalyzableColumn).map((c) => c.name);

    // 최근 15개 SQL 메시지만 사용
    const sqlMessages = messages
      .filter((m) => m.role === "assistant" && m.sql?.trim())
      .slice(-15);
    const uniqueSqls = new Set(sqlMessages.map((m) => m.sql));

    // 컬럼별 등장 횟수 카운트
    const usedColumnCounts: Record<string, number> = {};
    for (const msg of sqlMessages) {
      for (const col of scanColumnsInSql(msg.sql || "", analyzableColumnNames)) {
        usedColumnCounts[col] = (usedColumnCounts[col] || 0) + 1;
      }
    }

    return canEnableInference({
      recentUniqueQuestionCount: uniqueSqls.size,
      analyzableColumnCount: analyzableColumnNames.length,
      distinctUsedAnalyzableColumns: Object.keys(usedColumnCounts).length,
      datasetRowCount: dataset.rowCount,
    });
  }, [selectedDatasetId, datasetsList, messages]);

  // 사용 빈도 내림차순 정렬된 분석 컬럼 목록 (프롬프트 구성용)
  const usedAnalyzableColumnsList = useMemo(() => {
    if (!selectedDatasetId || !datasetsList) return [];
    const dataset = datasetsList.find((d) => d.id === selectedDatasetId);
    if (!dataset?.columnInfo) return [];
    const columns: ColumnInfo[] =
      typeof dataset.columnInfo === "string"
        ? JSON.parse(dataset.columnInfo)
        : dataset.columnInfo;
    const analyzableNames = columns.filter(isAnalyzableColumn).map((c) => c.name);
    const sqlMessages = messages
      .filter((m) => m.role === "assistant" && m.sql?.trim())
      .slice(-15);
    const counts: Record<string, number> = {};
    for (const msg of sqlMessages) {
      for (const col of scanColumnsInSql(msg.sql || "", analyzableNames)) {
        counts[col] = (counts[col] || 0) + 1;
      }
    }
    return Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .map(([col]) => col);
  }, [selectedDatasetId, datasetsList, messages]);

  const handleInsightResult = useCallback((result: string) => {
    if (activeConversationId) {
      setConversationInsights((prev) => ({ ...prev, [activeConversationId]: result }));
    }
  }, [activeConversationId]);

  const insight = useInsight({
    messages,
    usedAnalyzableColumnsList,
    enabled: inferenceStatus.enabled,
    reliabilityWarning: inferenceStatus.reliabilityWarning,
    savedResult: activeConversationId ? conversationInsights[activeConversationId] ?? null : null,
    onResult: handleInsightResult,
  });

  const makeWelcomeMessage = (): Message => ({
    id: "welcome",
    role: "assistant",
    content:
      '안녕하세요! 쿼비예요 🐝 데이터에 대해 궁금한 점을 물어보세요!',
    timestamp: new Date(),
  });

  // Initialize from localStorage
  useEffect(() => {
    if (hasInitialized.current) return;
    hasInitialized.current = true;

    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      try {
        const parsed: StoredConversation[] = JSON.parse(stored);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const restored = parsed.map((c) => ({
            id: c.id,
            title: c.title,
            createdAt: new Date(c.createdAt),
            updatedAt: new Date(c.updatedAt),
          }));

          const msgMap: Record<string, Message[]> = {};
          parsed.forEach((c) => {
            msgMap[c.id] = (c.messages || []).map((m: any) => ({
              ...m,
              timestamp: new Date(m.timestamp),
            }));
          });

          const datasetMap: Record<string, number | null> = {};
          const insightMap: Record<string, string> = {};
          parsed.forEach((c) => {
            if (c.datasetId) datasetMap[c.id] = c.datasetId;
            if (c.insight) insightMap[c.id] = c.insight;
          });

          setConversations(restored);
          setConversationMessages(msgMap);
          setConversationDatasets(datasetMap);
          setConversationInsights(insightMap);
          setActiveConversationId(restored[0].id);
          setSelectedDatasetId(datasetMap[restored[0].id] || null);
          const firstMsgs = msgMap[restored[0].id];
          setMessages(
            firstMsgs && firstMsgs.length > 0
              ? firstMsgs
              : [makeWelcomeMessage()],
          );
          return;
        }
      } catch (e) {
        localStorage.removeItem(STORAGE_KEY);
      }
    }

    // Create first conversation inline
    const id = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const welcomeMsg = makeWelcomeMessage();
    const newConv: Conversation = {
      id,
      title: "새 대화",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    setConversations([newConv]);
    setConversationMessages({ [id]: [welcomeMsg] });
    setActiveConversationId(id);
    setMessages([welcomeMsg]);
  }, []);

  // Save conversations to localStorage when they change
  useEffect(() => {
    if (conversations.length === 0 || !activeConversationId) return;

    // Update the current conversation's messages in the map
    const updatedMsgMap = {
      ...conversationMessages,
      [activeConversationId]: messages.slice(-MAX_MESSAGES),
    };

    const toStore: StoredConversation[] = conversations
      .slice(0, MAX_CONVERSATIONS)
      .map((c) => ({
        id: c.id,
        title: c.title,
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
        messages: (updatedMsgMap[c.id] || []).slice(-MAX_MESSAGES).map((m) => ({
          ...m,
          id: m.id,
          role: m.role,
          content: m.content,
          timestamp: m.timestamp,
          sql: m.sql,
          data: undefined, // Don't store data to save space
          error: m.error,
        })),
        datasetId: conversationDatasets[c.id] || null,
        insight: conversationInsights[c.id] || null,
      }));

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(toStore));
    } catch (e) {
      localStorage.removeItem(STORAGE_KEY);
    }
  }, [conversations, messages, activeConversationId, conversationMessages, conversationDatasets]);

  // Update conversation title when messages change
  useEffect(() => {
    if (!activeConversationId || messages.length === 0) return;

    setConversations((prev) => {
      const existing = prev.find((c) => c.id === activeConversationId);
      if (!existing) return prev;

      const firstUserMsg = messages.find((m) => m.role === "user");
      const newTitle =
        existing.title === "새 대화" && firstUserMsg?.content
          ? firstUserMsg.content.slice(0, 24)
          : existing.title;

      if (newTitle === existing.title) return prev;

      return prev.map((c) =>
        c.id === activeConversationId
          ? { ...c, title: newTitle, updatedAt: new Date() }
          : c,
      );
    });
  }, [messages, activeConversationId]);

  // Theme toggle with persistence
  useEffect(() => {
    document.documentElement.classList.toggle("dark", isDarkMode);
    localStorage.setItem("theme", isDarkMode ? "dark" : "light");
  }, [isDarkMode]);

  // Sidebar collapse persistence
  useEffect(() => {
    localStorage.setItem("sidebarCollapsed", isSidebarCollapsed.toString());
  }, [isSidebarCollapsed]);

  // Settings persistence
  useEffect(() => {
    localStorage.setItem("sqlchat_settings", JSON.stringify(settings));
  }, [settings]);

  // Scroll to bottom on new messages or streaming updates
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, chatMutation.isPending, stream.isStreaming, stream.sql, stream.data]);

  function createNewConversation() {
    // Save current messages to the map before switching
    if (activeConversationId && messages.length > 0) {
      setConversationMessages((prev) => ({
        ...prev,
        [activeConversationId]: messages,
      }));
    }

    const id = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const welcomeMsg = makeWelcomeMessage();
    const newConv: Conversation = {
      id,
      title: "새 대화",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    setConversations((prev) => [newConv, ...prev]);
    setConversationMessages((prev) => ({
      ...prev,
      [id]: [welcomeMsg],
    }));
    setActiveConversationId(id);
    setMessages([welcomeMsg]);
    setSelectedDatasetId(null);
    setActiveTab("chat");
  }

  // 스트리밍 완료 시 메시지로 변환하여 대화 기록에 저장
  const prevStreamStep = useRef(stream.currentStep);
  useEffect(() => {
    if (prevStreamStep.current !== "done" && stream.currentStep === "done") {
      const responseMessage: Message = {
        id: crypto.randomUUID(),
        role: "assistant",
        content: stream.answer || "",
        sql: stream.sql,
        data: stream.data,
        validation: stream.validation,
        provenance: stream.provenance,
        timestamp: new Date(),
      };

      setMessages((prev) => [...prev, responseMessage]);
      stream.reset();
    }
    prevStreamStep.current = stream.currentStep;
  }, [stream.currentStep]);

  const handleSend = (content: string, datasetId?: number) => {
    const newMessage: Message = {
      id: crypto.randomUUID(),
      role: "user",
      content,
      timestamp: new Date(),
    };

    setMessages((prev) => [...prev, newMessage]);

    const targetDatasetId = datasetId !== undefined ? datasetId : selectedDatasetId;

    stream.sendStream(content, targetDatasetId || undefined);
  };

  const handleSelectConversation = (id: string) => {
    setActiveTab("chat");

    if (id === activeConversationId) return;

    // Save current messages before switching
    if (activeConversationId && messages.length > 0) {
      setConversationMessages((prev) => ({
        ...prev,
        [activeConversationId]: messages,
      }));
    }

    const conv = conversations.find((c) => c.id === id);
    if (!conv) return;

    setActiveConversationId(id);
    setSelectedDatasetId(conversationDatasets[id] || null);
    const storedMessages = conversationMessages[id];
    setMessages(
      storedMessages && storedMessages.length > 0
        ? storedMessages
        : [makeWelcomeMessage()],
    );
  };

  const handleDeleteConversation = (id: string) => {
    if (!confirm("이 대화를 삭제할까요?")) return;
    const nextList = conversations.filter((c) => c.id !== id);
    setConversations(nextList);

    // Remove from message map
    setConversationMessages((prev) => {
      const updated = { ...prev };
      delete updated[id];
      // Note: conversationDatasets cleanup is optional but good practice
      return updated;
    });

    if (activeConversationId === id) {
      if (nextList.length > 0) {
        setActiveConversationId(nextList[0].id);
        setMessages(
          conversationMessages[nextList[0].id] || [makeWelcomeMessage()],
        );
        setSelectedDatasetId(conversationDatasets[nextList[0].id] || null);
      } else {
        createNewConversation();
      }
    }
  };

  const handleRenameConversation = (id: string, newTitle: string) => {
    setConversations((prev) =>
      prev.map((c) => (c.id === id ? { ...c, title: newTitle } : c)),
    );
  };

  const handleFileUpload = () => {
    setIsFileDialogOpen(true);
  };

  const handleUploadSuccess = () => {
    setDatasetRefreshKey((prev) => prev + 1);
    // Switch to database tab to show uploaded data
    setActiveTab("database");
  };

  const handleDatasetChange = (datasetId: number | null) => {
    setSelectedDatasetId(datasetId);
    if (activeConversationId) {
      setConversationDatasets(prev => ({
        ...prev,
        [activeConversationId]: datasetId
      }));
    }
  };

  // Use dynamic sample queries from API, with fallback to static ones
  const defaultQueries: string[] = [];
  const sampleQueries = sampleQuestionsData?.questions || defaultQueries;
  const datasetQueries = sampleQuestionsData?.datasetQuestions || [];
  const filteredDatasetQueries = selectedDatasetId
    ? datasetQueries.filter((dq) => dq.datasetId === selectedDatasetId)
    : datasetQueries;

  const renderChatContent = () => (
    <div className="flex-1 flex flex-col relative h-full overflow-hidden">
      <div className="flex-1 px-2 sm:px-4 py-4 sm:py-8 overflow-y-auto min-h-0">
        <div className="space-y-4 sm:space-y-8 pb-4 max-w-4xl mx-auto">
          <AnimatePresence mode="popLayout">
            {messages.map((msg) => (
              <motion.div
                key={msg.id}
                initial={{ opacity: 0, y: 20, scale: 0.95 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ duration: 0.3 }}
                className={`flex gap-4 ${msg.role === "user" ? "flex-row-reverse" : ""}`}
              >
                <div
                  className={`
                  flex-shrink-0 w-10 h-10 rounded-xl flex items-center justify-center shadow-sm
                  ${
                    msg.role === "assistant"
                      ? "bg-amber-100 dark:bg-amber-900/30 shadow-amber-200/30"
                      : "bg-muted text-muted-foreground"
                  }
                `}
                >
                  {msg.role === "assistant" ? (
                    <BeeIcon size={28} />
                  ) : (
                    <User className="w-6 h-6" />
                  )}
                </div>

                <div
                  className={`flex flex-col gap-2 max-w-[90%] sm:max-w-[85%] ${msg.role === "user" ? "items-end" : "items-start"}`}
                >
                  <div
                    className={`
                    px-3 sm:px-5 py-2.5 sm:py-3.5 rounded-2xl shadow-sm text-sm leading-relaxed
                    ${
                      msg.role === "user"
                        ? "bg-white dark:bg-card text-foreground border border-border rounded-tr-none"
                        : "bg-card border border-border/50 text-foreground rounded-tl-none"
                    }
                  `}
                  >
                    {msg.content}
                  </div>

                  {msg.role === "assistant" && (
                    <div className="w-full space-y-4 animate-in fade-in slide-in-from-top-4 duration-500">
                      {msg.error && (
                        <div className="flex items-start gap-3 p-4 rounded-xl bg-destructive/5 border border-destructive/20 text-destructive text-sm">
                          <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
                          <div className="flex flex-col gap-1">
                            <span className="font-semibold">
                              쿼리 처리 오류
                            </span>
                            <span className="opacity-90">{msg.error}</span>
                          </div>
                        </div>
                      )}

                      {msg.sql && (
                        <motion.div
                          initial={{ opacity: 0, height: 0 }}
                          animate={{ opacity: 1, height: "auto" }}
                          className="w-full"
                        >
                          <SqlBlock code={msg.sql} validation={msg.validation} />
                        </motion.div>
                      )}

                      {msg.data && msg.data.length > 0 && (
                        <motion.div
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          transition={{ delay: 0.2 }}
                          className="w-full space-y-3"
                        >
                          <div className="flex items-center gap-2">
                            <ChartToggle
                              showChart={
                                showChartForMessage[msg.id] ??
                                canShowChart(msg.data || [])
                              }
                              onToggle={() =>
                                setShowChartForMessage((prev) => ({
                                  ...prev,
                                  [msg.id]: !(
                                    prev[msg.id] ?? canShowChart(msg.data || [])
                                  ),
                                }))
                              }
                              canChart={canShowChart(msg.data || [])}
                            />
                          </div>
                          {(showChartForMessage[msg.id] ??
                            canShowChart(msg.data || [])) &&
                            canShowChart(msg.data || []) && (
                              <DataChart data={msg.data || []} />
                            )}
                          <DataTable data={msg.data} />
                          {msg.provenance && (
                            <ProvenanceFootnote provenance={msg.provenance} />
                          )}
                        </motion.div>
                      )}

                    </div>
                  )}

                  <span className="text-[10px] text-muted-foreground opacity-60 px-1">
                    {msg.timestamp instanceof Date
                      ? msg.timestamp.toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })
                      : new Date(msg.timestamp).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                  </span>
                </div>
              </motion.div>
            ))}
          </AnimatePresence>

          {/* 스트리밍 진행 중 UI */}
          {stream.isStreaming && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              className="flex gap-4"
            >
              <div className="w-10 h-10 rounded-xl bg-amber-100 dark:bg-amber-900/30 flex items-center justify-center shadow-lg shadow-amber-200/30 animate-pulse">
                <BeeIcon size={28} />
              </div>
              <div className="flex flex-col gap-2 max-w-[90%] sm:max-w-[85%]">
                <StepProgress currentStep={stream.currentStep} />

                {stream.sql && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    className="w-full"
                  >
                    <SqlBlock code={stream.sql} validation={stream.validation} />
                  </motion.div>
                )}

                {stream.data.length > 0 && (
                  <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    className="w-full space-y-3"
                  >
                    {canShowChart(stream.data) && <DataChart data={stream.data} />}
                    <DataTable data={stream.data} />
                    {stream.provenance && (
                      <ProvenanceFootnote provenance={stream.provenance} />
                    )}
                  </motion.div>
                )}

              </div>
            </motion.div>
          )}

          {/* 폴백 시 로딩 표시 */}
          {chatMutation.isPending && !stream.isStreaming && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              className="flex gap-4"
            >
              <div className="w-10 h-10 rounded-xl bg-amber-100 dark:bg-amber-900/30 flex items-center justify-center shadow-lg shadow-amber-200/30 animate-pulse">
                <BeeIcon size={28} />
              </div>
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2 p-4 rounded-2xl rounded-tl-none bg-card border border-border/50 shadow-sm w-fit">
                  <span className="w-2 h-2 rounded-full bg-primary animate-bounce [animation-delay:-0.3s]" />
                  <span className="w-2 h-2 rounded-full bg-primary animate-bounce [animation-delay:-0.15s]" />
                  <span className="w-2 h-2 rounded-full bg-primary animate-bounce" />
                </div>
                <span className="text-xs text-muted-foreground animate-pulse ml-1">
                  데이터베이스 분석 중...
                </span>
              </div>
            </motion.div>
          )}

          <div ref={bottomRef} />

          {messages.length <= 1 && (
            <div className="space-y-6 mt-4 sm:mt-8 px-1 sm:px-4">
              {filteredDatasetQueries.length > 0 ? (
                // Dataset-specific questions
                <div className="space-y-4">
                  {filteredDatasetQueries.map((ds, dsIdx) => (
                    <div key={dsIdx} className="space-y-3">
                      <div className="flex items-center gap-2 text-sm font-medium text-primary">
                        <Database className="w-4 h-4" />
                        <span>{ds.datasetName} 관련 질문</span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {ds.questions.map((query, i) => (
                          <button
                            key={i}
                            onClick={() => {
                              handleDatasetChange(ds.datasetId);
                              handleSend(query, ds.datasetId);
                            }}
                            className="group p-3 sm:p-4 rounded-xl border border-primary/30 bg-primary/5 hover:border-primary hover:bg-primary/10 hover:shadow-lg hover:shadow-primary/5 text-left transition-all duration-300"
                            data-testid={`dataset-query-${dsIdx}-${i}`}
                          >
                            <span className="text-sm text-muted-foreground group-hover:text-foreground/90 transition-colors">
                              "{query}"
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                // Default sample queries
                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
                    <Database className="w-4 h-4" />
                    <span>기본 테이블 질문</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
                    {sampleQueries.map((query, i) => (
                      <button
                        key={i}
                        onClick={() => handleSend(query)}
                        className="group p-3 sm:p-4 rounded-xl border border-border bg-card hover:border-primary/50 hover:shadow-lg hover:shadow-primary/5 text-left transition-all duration-300"
                        data-testid={`sample-query-${i}`}
                      >
                        <span className="text-sm text-muted-foreground group-hover:text-foreground/80 transition-colors">
                          "{query}"
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="w-full bg-background border-t border-border pt-4 pb-4 px-2 sm:px-4 z-40 shrink-0">
        <div className="max-w-4xl mx-auto mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Filter className="w-3.5 h-3.5 text-muted-foreground" />
            <select
              value={selectedDatasetId || ""}
              onChange={(e) => handleDatasetChange(e.target.value ? Number(e.target.value) : null)}
              className="h-7 text-xs rounded-md border border-input bg-background px-2 py-1 focus:outline-none focus:ring-1 focus:ring-primary"
            >
              <option value="" disabled>데이터셋 선택</option>
              {datasetsList?.map((ds) => (
                <option key={ds.id} value={ds.id}>
                  {ds.name}
                </option>
              ))}
            </select>

            {insight.result && !insight.isLoading ? (
              <button
                onClick={insight.open}
                title="저장된 인사이트 보기"
                className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-all bg-violet-500/20 text-violet-600 hover:bg-violet-500/30 border border-violet-500/40"
              >
                <Brain className="w-3 h-3" />
                인사이트 보기
              </button>
            ) : (
              <button
                onClick={insight.requestInsight}
                disabled={!inferenceStatus.enabled || insight.isLoading}
                title={inferenceStatus.enabled ? "대화 기반 인사이트 생성" : inferenceStatus.notice}
                className={`flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-all ${
                  inferenceStatus.enabled && !insight.isLoading
                    ? "bg-violet-500/10 text-violet-600 hover:bg-violet-500/20 border border-violet-500/30"
                    : "bg-muted text-muted-foreground cursor-not-allowed"
                }`}
              >
                {insight.isLoading ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Brain className="w-3 h-3" />
                )}
                {insight.isLoading ? "분석 중..." : "인사이트"}
              </button>
            )}
          </div>
        </div>
        <ChatInput onSend={handleSend} isLoading={chatMutation.isPending || stream.isStreaming} />
      </div>

      <InsightOverlay
        isOpen={insight.isOpen}
        isLoading={insight.isLoading}
        elapsedSeconds={insight.elapsedSeconds}
        result={insight.result}
        onClose={insight.close}
      />
    </div>
  );

  const renderContent = () => {
    switch (activeTab) {
      case "chat":
        return renderChatContent();
      case "database":
        return <DatabasePage refreshKey={datasetRefreshKey} />;
      case "settings":
        return (
          <SettingsPage
            settings={settings}
            onSettingsChange={setSettings}
            conversationCount={conversations.length}
            messageCount={Object.values(conversationMessages).reduce((sum, msgs) => sum + msgs.length, 0)}
            onClearAllConversations={() => {
              setConversations([]);
              setConversationMessages({});
              setConversationDatasets({});
              localStorage.removeItem(STORAGE_KEY);
              createNewConversation();
            }}
          />
        );
      default:
        return renderChatContent();
    }
  };

  return (
    <div className="h-dvh flex bg-background font-sans overflow-hidden">
      <FileUploadDialog
        open={isFileDialogOpen}
        onOpenChange={setIsFileDialogOpen}
        onUploadSuccess={handleUploadSuccess}
      />

      <Sidebar
        conversations={conversations}
        activeConversationId={activeConversationId}
        onNewConversation={() => createNewConversation()}
        onSelectConversation={handleSelectConversation}
        onDeleteConversation={handleDeleteConversation}
        onRenameConversation={handleRenameConversation}
        onFileUpload={handleFileUpload}
        isDarkMode={isDarkMode}
        onToggleTheme={() => setIsDarkMode(!isDarkMode)}
        isOpen={isSidebarOpen}
        onClose={() => setIsSidebarOpen(false)}
        isCollapsed={isSidebarCollapsed}
        onToggleCollapse={() => setIsSidebarCollapsed(!isSidebarCollapsed)}
      />

      <div className="flex-1 flex flex-col overflow-hidden lg:ml-0">
        <TopNav
          activeTab={activeTab}
          onTabChange={setActiveTab}
          onMenuClick={() => setIsSidebarOpen(true)}
        />
        <main className="flex-1 overflow-hidden flex flex-col">
          {renderContent()}
        </main>
      </div>
    </div>
  );
}
