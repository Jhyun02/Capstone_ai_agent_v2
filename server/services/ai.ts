import OpenAI from "openai";
import * as ollamaService from "../ollama-service";

const openai = new OpenAI({
  apiKey: process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY || "not-set",
  baseURL: process.env.AI_INTEGRATIONS_OPENROUTER_BASE_URL,
});

const DEFAULT_OPENROUTER_MODEL = "nvidia/nemotron-3-super-120b-a12b:free";
const OLLAMA_MODEL = "mistral";
const OLLAMA_MODEL_B = "gemma2:2b";

export const OPENROUTER_FREE_MODELS = [
  { id: "nvidia/nemotron-3-super-120b-a12b:free", name: "Nemotron Super 120B", paramSize: "120B" },
  { id: "mistralai/devstral-2512:free", name: "Devstral", paramSize: "24B" },
  { id: "mistralai/mistral-small-3.2-24b-instruct:free", name: "Mistral Small 3.2", paramSize: "24B" },
  { id: "google/gemma-3-27b-it:free", name: "Gemma 3 27B", paramSize: "27B" },
  { id: "qwen/qwen3-32b:free", name: "Qwen3 32B", paramSize: "32B" },
];

export type FallbackType = "local" | "external";

export interface FallbackConfig {
  type: FallbackType;
  localModel: string;
  externalModel: string;
}

let fallbackConfig: FallbackConfig = {
  type: "local",
  localModel: "llama3",
  externalModel: DEFAULT_OPENROUTER_MODEL,
};

export function getFallbackConfig(): FallbackConfig {
  return { ...fallbackConfig };
}

export function setFallbackConfig(config: Partial<FallbackConfig>): void {
  if (config.type) fallbackConfig.type = config.type;
  if (config.localModel !== undefined) fallbackConfig.localModel = config.localModel;
  if (config.externalModel !== undefined) fallbackConfig.externalModel = config.externalModel;
}

export function getOpenRouterModel(): string {
  return fallbackConfig.externalModel;
}

interface GenerateParams {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
}

async function callOpenRouter(
  model: string,
  params: GenerateParams,
): Promise<string> {
  const response = await openai.chat.completions.create({
    model,
    messages: [
      { role: "system", content: params.systemPrompt },
      { role: "user", content: params.userPrompt },
    ],
    temperature: params.temperature ?? 0.7,
    max_tokens: params.maxTokens ?? 1024,
  });
  return response.choices[0]?.message?.content || "";
}

// 보조 모델(Ollama 경량 모델) - 실패 시 throw하여 호출부에서 null 처리
export async function generateTextSecondary(params: GenerateParams): Promise<string> {
  const connected = await ollamaService.checkOllamaConnection();
  if (connected) {
    const result = await ollamaService.generateWithOllama(
      OLLAMA_MODEL_B,
      params.userPrompt,
      params.systemPrompt,
      { temperature: params.temperature, maxTokens: params.maxTokens },
    );
    if ("response" in result && result.response) {
      return result.response;
    }
  }
  throw new Error("보조 모델 사용 불가 (Ollama 미연결 또는 gemma2:2b 미설치)");
}

// Ollama 우선 → OpenRouter fallback (기존 패턴 유지)
export async function generateTextPrimary(params: GenerateParams): Promise<string> {
  try {
    const connected = await ollamaService.checkOllamaConnection();
    if (connected) {
      const result = await ollamaService.generateWithOllama(
        OLLAMA_MODEL,
        params.userPrompt,
        params.systemPrompt,
        { temperature: params.temperature, maxTokens: params.maxTokens },
      );
      if ("response" in result && result.response) {
        return result.response;
      }
    }
  } catch {
    // Ollama 실패 시 OpenRouter fallback
  }
  return callOpenRouter(fallbackConfig.externalModel, params);
}

