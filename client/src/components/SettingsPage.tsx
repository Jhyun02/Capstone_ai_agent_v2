import { useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { MessageSquare, Trash2, Info, Database, Server, CircleCheck, CircleX, Globe, Monitor } from "lucide-react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";

interface Settings {
  modelName: string;
  temperature: number;
}

interface SettingsPageProps {
  settings: Settings;
  onSettingsChange: (settings: Settings) => void;
  conversationCount: number;
  messageCount: number;
  onClearAllConversations: () => void;
}

interface ExternalModel {
  id: string;
  name: string;
  paramSize: string;
}

interface OllamaModelInfo {
  name: string;
  size: number;
  details?: { parameter_size?: string };
}

interface FallbackConfig {
  type: "local" | "external";
  localModel: string;
  externalModel: string;
}

export function SettingsPage({ settings, onSettingsChange, conversationCount, messageCount, onClearAllConversations }: SettingsPageProps) {
  const [confirmClear, setConfirmClear] = useState(false);
  const queryClient = useQueryClient();

  // Ollama 연결 상태
  const { data: ollamaStatus } = useQuery<{ connected: boolean; error?: string }>({
    queryKey: ['/api/ollama/status'],
    refetchInterval: 10000,
  });

  // Ollama 설정 (현재 모델 표시용)
  const { data: ollamaConfig } = useQuery<{ baseUrl: string; enabled: boolean; model: string }>({
    queryKey: ['/api/ollama/config'],
  });

  // 폴백 LLM 설정
  const { data: fallbackConfig } = useQuery<FallbackConfig>({
    queryKey: ['/api/fallback/config'],
  });

  const { data: externalModels } = useQuery<{ models: ExternalModel[] }>({
    queryKey: ['/api/fallback/external-models'],
  });

  const { data: ollamaModels } = useQuery<{ models: OllamaModelInfo[] }>({
    queryKey: ['/api/ollama/models'],
    enabled: ollamaStatus?.connected === true,
  });

  const updateFallback = useMutation({
    mutationFn: async (config: Partial<FallbackConfig>) => {
      const res = await fetch('/api/fallback/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(config),
      });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/fallback/config'] });
    },
  });

  const handleClearAll = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      setTimeout(() => setConfirmClear(false), 3000);
      return;
    }
    onClearAllConversations();
    setConfirmClear(false);
  };

  return (
    <div className="p-6 max-w-4xl mx-auto grid grid-cols-1 md:grid-cols-2 gap-6">
      {/* 채팅 관리 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <MessageSquare className="w-5 h-5" />
            채팅 관리
          </CardTitle>
          <CardDescription>대화 기록을 관리합니다</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm">저장된 대화</p>
              <p className="text-xs text-muted-foreground">
                {conversationCount}개 대화, 총 {messageCount}개 메시지
              </p>
            </div>
            <Button
              variant={confirmClear ? "destructive" : "outline"}
              size="sm"
              onClick={handleClearAll}
              disabled={conversationCount === 0}
            >
              <Trash2 className="w-4 h-4 mr-1" />
              {confirmClear ? "확인" : "전체 삭제"}
            </Button>
          </div>

          <div className="p-3 rounded-lg bg-muted/50 text-xs text-muted-foreground space-y-1">
            <p>대화는 브라우저 로컬 저장소에 보관됩니다.</p>
            <p>최대 20개 대화, 대화당 80개 메시지까지 저장됩니다.</p>
          </div>
        </CardContent>
      </Card>

      {/* 폴백 LLM 모델 설정 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {fallbackConfig?.type === "local" ? <Monitor className="w-5 h-5" /> : <Globe className="w-5 h-5" />}
            폴백 LLM 모델
          </CardTitle>
          <CardDescription>1차 LLM 실패 시 재시도할 모델을 선택합니다</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">폴백 방식</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => updateFallback.mutate({ type: "local" })}
                className={`p-2.5 rounded-lg border text-sm font-medium transition-colors ${
                  fallbackConfig?.type === "local"
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-input bg-background text-muted-foreground hover:bg-muted"
                }`}
              >
                <Monitor className="w-4 h-4 inline mr-1.5" />
                로컬 모델
              </button>
              <button
                onClick={() => updateFallback.mutate({ type: "external" })}
                className={`p-2.5 rounded-lg border text-sm font-medium transition-colors ${
                  fallbackConfig?.type === "external"
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-input bg-background text-muted-foreground hover:bg-muted"
                }`}
              >
                <Globe className="w-4 h-4 inline mr-1.5" />
                외부 API
              </button>
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">모델 선택</label>
            <select
              value={fallbackConfig?.type === "local" ? (fallbackConfig?.localModel || "") : (fallbackConfig?.externalModel || "")}
              onChange={(e) =>
                fallbackConfig?.type === "local"
                  ? updateFallback.mutate({ localModel: e.target.value })
                  : updateFallback.mutate({ externalModel: e.target.value })
              }
              className="w-full h-9 rounded-md border border-input bg-background px-3 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            >
              <option value="" disabled>모델을 선택하세요</option>
              {fallbackConfig?.type === "local"
                ? ollamaModels?.models.map((m) => (
                    <option key={m.name} value={m.name}>
                      {m.name.replace(/:latest$/, "")} ({m.details?.parameter_size || "?"})
                    </option>
                  ))
                : externalModels?.models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} ({m.paramSize})
                    </option>
                  ))
              }
            </select>
          </div>

          <div className="p-3 rounded-lg bg-muted/50 text-xs text-muted-foreground">
            <p>
              {fallbackConfig?.type === "local"
                ? "1차 LLM 실패 시 Ollama 로컬 모델로 재시도합니다. 데이터가 외부로 전송되지 않습니다."
                : "1차 LLM 실패 시 OpenRouter 외부 API로 재시도합니다. 무료 모델만 제공됩니다."}
            </p>
          </div>
        </CardContent>
      </Card>

      {/* 시스템 정보 */}
      <Card className="md:col-span-2">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Info className="w-5 h-5" />
            시스템 정보
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 gap-3">
            <div className="flex items-center justify-between p-3 rounded-lg bg-muted/30 border border-border/50">
              <div className="flex items-center gap-2 text-sm">
                <Database className="w-4 h-4 text-muted-foreground" />
                PostgreSQL
              </div>
              <Badge variant="secondary" className="bg-green-500/20 text-green-600 border-green-500/30 text-xs">
                <CircleCheck className="w-3 h-3 mr-1" />
                연결됨
              </Badge>
            </div>

            <div className="flex items-center justify-between p-3 rounded-lg bg-muted/30 border border-border/50">
              <div className="flex items-center gap-2 text-sm">
                <Server className="w-4 h-4 text-muted-foreground" />
                Ollama
                {ollamaConfig?.model && (
                  <span className="text-xs text-muted-foreground">({ollamaConfig.model})</span>
                )}
              </div>
              {ollamaStatus?.connected ? (
                <Badge variant="secondary" className="bg-green-500/20 text-green-600 border-green-500/30 text-xs">
                  <CircleCheck className="w-3 h-3 mr-1" />
                  연결됨
                </Badge>
              ) : (
                <Badge variant="secondary" className="bg-red-500/20 text-red-500 border-red-500/30 text-xs">
                  <CircleX className="w-3 h-3 mr-1" />
                  연결 안됨
                </Badge>
              )}
            </div>
          </div>
          <div className="mt-3 text-xs text-muted-foreground text-right">
            쿼비 v1.0.0
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
