import OpenAI from "openai";
import * as ollamaService from "./ollama-service";
import * as duckdb from "./duckdb-service";
import type { SqlValidationItem, SqlValidation } from "@shared/routes";
import { getOpenRouterModel, getFallbackConfig } from "./services/ai";

const openai = new OpenAI({
  apiKey: process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY || "not-set",
  baseURL: process.env.AI_INTEGRATIONS_OPENROUTER_BASE_URL,
});

const OLLAMA_MODEL = "mistral";
const MAX_RETRIES = 1;

// === 오류 유형 정의 ===

export type SqlErrorType =
  | "SCHEMA_MISMATCH"
  | "SYNTAX_ERROR"
  | "UNKNOWN";

export interface PipelineLog {
  primaryLlm: "ollama" | "openrouter";
  primarySql: string;
  primaryLatencyMs: number;
  schemaValidation: { passed: boolean; failedItems: string[] };
  errorClassification?: SqlErrorType;
  fallbackUsed: boolean;
  fallbackLlm?: "ollama" | "openrouter";
  fallbackSql?: string;
  fallbackLatencyMs?: number;
  selfCorrectionAttempts: number;
  selfCorrectionHistory: Array<{
    attempt: number;
    errorType: SqlErrorType;
    errorMessage: string;
    correctedSql: string;
    latencyMs: number;
  }>;
  finalSql: string;
  success: boolean;
  totalLatencyMs: number;
}

export interface PipelineParams {
  userQuestion: string;
  datasetId?: number;
  dynamicSchema: string;
  dynamicExamples: string;
  columnNames: string[];
  onEvent?: (event: string, data: any) => void;
}

export interface PipelineResult {
  generatedSql: string;
  queryResult: any[];
  lastError: string | null;
  validation: SqlValidation;
  pipelineLog: PipelineLog;
}

// === 유틸리티 함수 ===

export function cleanSql(rawSql: string): string {
  let cleaned = rawSql
    .replace(/```sql/gi, "")
    .replace(/```/g, "")
    .trim();
  cleaned = cleaned.replace(/\n\s*(?:Notes?:|Corrected|I |This |The |Here )[\s\S]*/i, "");
  const sqlMatch = cleaned.match(/SELECT[\s\S]*?(?:;|$)/i);
  if (sqlMatch) {
    cleaned = sqlMatch[0].replace(/;$/, "");
  }
  // COUNT("*") → COUNT(*) 등 잘못 인용된 와일드카드 수정
  cleaned = cleaned.replace(/\(\s*"\*"\s*\)/g, "(*)");
  return cleaned;
}

export function validateGeneratedSql(
  sqlQuery: string,
  columnNames: string[],
  datasetId?: number,
): { items: SqlValidationItem[]; overall: boolean } {
  const items: SqlValidationItem[] = [];
  const trimmed = sqlQuery.trim().toLowerCase();

  const dangerousKeywords = /\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE)\b/i;
  const isSafe = trimmed.startsWith("select") && !dangerousKeywords.test(sqlQuery);
  items.push({
    key: "syntax",
    label: "구문 검증",
    passed: isSafe,
    message: isSafe ? "SELECT 쿼리 확인" : "허용되지 않는 SQL 구문 감지",
  });

  if (datasetId != null) {
    const tablePattern = new RegExp(`\\bdataset_${datasetId}\\b`);
    const hasTable = tablePattern.test(sqlQuery);
    items.push({
      key: "dataset_id",
      label: "테이블 검증",
      passed: hasTable,
      message: hasTable
        ? `dataset_${datasetId} 테이블 참조 확인`
        : `FROM dataset_${datasetId} 누락`,
    });
  }

  if (columnNames.length > 0) {
    const sqlWithoutAliases = sqlQuery.replace(/\bAS\s+"[^"]+"/gi, "");
    const colRegex = /"([^"]+)"/g;
    const usedColumns: string[] = [];
    let match;
    while ((match = colRegex.exec(sqlWithoutAliases)) !== null) {
      const col = match[1];
      if (!col.startsWith("dataset_")) usedColumns.push(col);
    }

    if (usedColumns.length > 0) {
      const invalidColumns = usedColumns.filter(c => !columnNames.includes(c));
      const schemaValid = invalidColumns.length === 0;
      items.push({
        key: "schema",
        label: "스키마 검증",
        passed: schemaValid,
        message: schemaValid
          ? `사용된 컬럼 ${usedColumns.length}개 모두 유효`
          : `존재하지 않는 컬럼: ${invalidColumns.join(", ")}`,
      });
    }
  }

  const overall = items.every(item => item.passed);
  return { items, overall };
}

export function addExecutionResult(
  validation: { items: SqlValidationItem[]; overall: boolean },
  success: boolean,
  errorMessage?: string,
): SqlValidation {
  const executionItem: SqlValidationItem = {
    key: "execution",
    label: "실행 결과",
    passed: success,
    message: success ? "쿼리 실행 성공" : `실행 오류: ${errorMessage || "알 수 없는 오류"}`,
  };
  const items = [...validation.items, executionItem];
  return { items, overall: items.every(item => item.passed) };
}

// === 오류 유형 분류 ===

export function classifySqlError(
  errorMessage: string,
  sqlQuery: string,
  columnNames: string[],
): SqlErrorType {
  const msg = errorMessage.toLowerCase();

  if (/column.*does not exist/.test(msg) || /table.*does not exist/.test(msg) || /not found/.test(msg)) {
    return "SCHEMA_MISMATCH";
  }

  if (/syntax error/.test(msg) || /parser error/.test(msg)) {
    return "SYNTAX_ERROR";
  }

  return "UNKNOWN";
}

function classifyFromValidation(
  items: SqlValidationItem[],
): SqlErrorType {
  const failedKeys = items.filter(i => !i.passed).map(i => i.key);
  if (failedKeys.includes("dataset_id")) return "SCHEMA_MISMATCH";
  if (failedKeys.includes("syntax")) return "SYNTAX_ERROR";
  if (failedKeys.includes("schema")) return "SCHEMA_MISMATCH";
  return "UNKNOWN";
}

// === 오류 유형별 맞춤 프롬프트 ===

function buildErrorSpecificPrompt(
  errorType: SqlErrorType,
  originalSql: string,
  errorMessage: string,
  schema: string,
  columnNames: string[],
): string {
  const basePrompt = `Original SQL: ${originalSql}\nError: ${errorMessage}\n\nDatabase Schema:\n${schema}\n`;

  const hints: Record<SqlErrorType, string> = {
    SCHEMA_MISMATCH: `HINT: 사용 가능한 컬럼 목록: [${columnNames.join(", ")}]\n컬럼은 반드시 큰따옴표로 감싸서 "컬럼명" 형태로 접근하세요. 스키마에 없는 컬럼은 사용할 수 없습니다.\n한글 컬럼명을 영어로 번역하지 마세요!`,
    SYNTAX_ERROR: `HINT: DuckDB SQL 문법을 정확히 따르세요. 한글 컬럼명은 큰따옴표로 감싸세요.\n조건부 집계는 SUM(CASE WHEN condition THEN 1 ELSE 0 END)를 사용하세요.\nBOOLEAN 비교는 true/false를 사용하세요 (문자열 'TRUE' 금지).`,
    UNKNOWN: `HINT: 에러 메시지를 참고하여 SQL을 수정하세요.\n사용 가능한 컬럼: [${columnNames.join(", ")}]`,
  };

  return `${basePrompt}\n${hints[errorType]}\n\nRules:\n1. Output ONLY the corrected SQL query\n2. No explanations, no markdown\n\nFixed SQL:`;
}

// === LLM 래퍼 ===

function getPrimaryLlm(): "ollama" | "openrouter" {
  return "ollama";
}

async function callLlm(
  llm: "ollama" | "openrouter",
  prompt: string,
  systemPrompt: string,
  options: { temperature?: number; maxTokens?: number } = {},
  ollamaModelOverride?: string,
): Promise<string> {
  if (llm === "openrouter") {
    const model = getOpenRouterModel();
    console.log(`[Pipeline] LLM 호출: OpenRouter (${model})`);
    const start = Date.now();
    const completion = await openai.chat.completions.create({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: prompt },
      ],
      temperature: options.temperature ?? 0,
      max_tokens: options.maxTokens ?? 2048,
    });
    console.log(`[Pipeline] OpenRouter 응답: ${Date.now() - start}ms`);
    return completion.choices[0]?.message?.content || "";
  } else {
    const model = ollamaModelOverride || OLLAMA_MODEL;
    console.log(`[Pipeline] LLM 호출: Ollama (${model})`);
    const start = Date.now();
    const result = await ollamaService.generateWithOllama(
      model,
      prompt,
      systemPrompt,
      { temperature: options.temperature ?? 0, maxTokens: options.maxTokens ?? 200 },
    );
    console.log(`[Pipeline] Ollama 응답: ${Date.now() - start}ms`);
    return result.response || "";
  }
}

// === 시스템 프롬프트 생성 ===

export function buildSqlSystemPrompt(
  dynamicSchema: string,
  dynamicExamples: string,
  datasetId?: number,
): string {
  return `You are a DuckDB SQL expert. Convert natural language questions into valid DuckDB SQL queries.

${dynamicSchema}

${dynamicExamples}

Rules:
1. Output ONLY the SQL query (no code blocks, no explanation)
2. Use the table name from schema (e.g. dataset_${datasetId || "N"})
3. Quote column names with double quotes (e.g. "채널", "금액")
4. Use LIMIT for "top", "best", "most" queries
5. CRITICAL: Use exact column names from schema AS-IS. NEVER translate, abbreviate, or modify column names in any way.
6. For numeric aggregation, use functions directly: AVG("금액"), SUM("금액") — no CAST needed
7. DuckDB syntax: use ILIKE for case-insensitive search, regexp_matches() for regex
8. Conditional counting: NEVER use COUNT(col = 'value'). Use SUM(CASE WHEN col = 'value' THEN 1 ELSE 0 END)
9. Ratio/percentage: use ROUND(SUM(CASE WHEN condition THEN 1 ELSE 0 END) * 100.0 / COUNT(*), 1)
10. BOOLEAN columns: compare with true/false (not 'TRUE'/'FALSE' strings). Example: WHERE "housing" = true`;
}

// === fixSqlWithLLM ===

async function fixSqlWithLLM(
  originalSql: string,
  errorMessage: string,
  userQuestion: string,
  schema: string,
  columnNames: string[],
  errorType: SqlErrorType,
  preferredLlm: "ollama" | "openrouter",
  ollamaModelOverride?: string,
): Promise<string> {
  const prompt = buildErrorSpecificPrompt(errorType, originalSql, errorMessage, schema, columnNames);
  const systemPrompt = "You are a SQL expert. Output only valid DuckDB SQL queries.";

  try {
    const raw = await callLlm(preferredLlm, prompt, systemPrompt, { temperature: 0 }, ollamaModelOverride);
    return cleanSql(raw);
  } catch (err) {
    console.error(`[Pipeline] fixSqlWithLLM (${preferredLlm}) 실패:`, err);
    return originalSql;
  }
}

// === 핵심: SQL 파이프라인 ===

export async function executeSqlPipeline(params: PipelineParams): Promise<PipelineResult> {
  const { userQuestion, datasetId, dynamicSchema, dynamicExamples, columnNames, onEvent } = params;
  const totalStart = Date.now();

  const pipelineLog: PipelineLog = {
    primaryLlm: getPrimaryLlm(),
    primarySql: "",
    primaryLatencyMs: 0,
    schemaValidation: { passed: false, failedItems: [] },
    fallbackUsed: false,
    selfCorrectionAttempts: 0,
    selfCorrectionHistory: [],
    finalSql: "",
    success: false,
    totalLatencyMs: 0,
  };

  const systemPrompt = buildSqlSystemPrompt(dynamicSchema, dynamicExamples, datasetId);

  // === 1단계: SQL 생성 ===
  onEvent?.("step", { step: "generating_sql", label: "SQL 생성 중..." });
  const primaryLlm = getPrimaryLlm();
  console.log(`[Pipeline] === 1단계: SQL 생성 (${primaryLlm}) ===`);
  const genStart = Date.now();

  let generatedSql = "";
  try {
    const enhancedPrompt = columnNames.length > 0
      ? `[사용 가능한 컬럼: ${columnNames.join(', ')}]\n${userQuestion}`
      : userQuestion;
    const raw = await callLlm(primaryLlm, enhancedPrompt, systemPrompt, { temperature: 0 });
    generatedSql = cleanSql(raw);
  } catch (err) {
    console.error(`[Pipeline] 1차 생성 (${primaryLlm}) 실패:`, err);
  }

  pipelineLog.primaryLatencyMs = Date.now() - genStart;
  pipelineLog.primarySql = generatedSql;

  if (!generatedSql || !generatedSql.toLowerCase().startsWith("select")) {
    pipelineLog.totalLatencyMs = Date.now() - totalStart;
    pipelineLog.finalSql = "";

    return {
      generatedSql: "",
      queryResult: [],
      lastError: null,
      validation: { items: [], overall: false },
      pipelineLog,
    };
  }

  // === 2단계: 스키마 검증 ===
  let preValidation = validateGeneratedSql(generatedSql, columnNames, datasetId);
  pipelineLog.schemaValidation = {
    passed: preValidation.overall,
    failedItems: preValidation.items.filter(i => !i.passed).map(i => i.key),
  };

  onEvent?.("sql", { sql: generatedSql });
  onEvent?.("validation", preValidation);

  // === 3단계: 검증 실패 시 오류 분류 + fallback 재생성 ===
  if (!preValidation.overall) {
    const errorType = classifyFromValidation(preValidation.items);
    pipelineLog.errorClassification = errorType;

    const errorMsg = preValidation.items
      .filter(i => !i.passed)
      .map(i => i.message)
      .join("; ");

    pipelineLog.fallbackLlm = "ollama";
    const fallbackStart = Date.now();
    console.log(`[Pipeline] === 3단계-1: 검증 실패 복구 (Ollama) === 오류: ${errorType}`);

    const localFixedSql = await fixSqlWithLLM(
      generatedSql, errorMsg, userQuestion, dynamicSchema,
      columnNames, errorType, "ollama",
    );

    if (localFixedSql && localFixedSql !== generatedSql) {
      generatedSql = localFixedSql;
      preValidation = validateGeneratedSql(generatedSql, columnNames, datasetId);
      onEvent?.("sql", { sql: generatedSql });
      onEvent?.("validation", preValidation);
    }

    if (!preValidation.overall) {
      const fbConfig = getFallbackConfig();

      if (fbConfig.type === "local" && fbConfig.localModel) {
        console.log(`[Pipeline] === 3단계-2: 로컬 폴백 (${fbConfig.localModel}) ===`);
        pipelineLog.fallbackLlm = "ollama";
        const localFbSql = await fixSqlWithLLM(
          generatedSql, errorMsg, userQuestion, dynamicSchema,
          columnNames, errorType, "ollama", fbConfig.localModel,
        );
        if (localFbSql && localFbSql !== generatedSql) {
          generatedSql = localFbSql;
          preValidation = validateGeneratedSql(generatedSql, columnNames, datasetId);
          onEvent?.("sql", { sql: generatedSql });
          onEvent?.("validation", preValidation);
        }
      } else if (fbConfig.type === "external" && process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY) {
        console.log(`[Pipeline] === 3단계-2: OpenRouter 폴백 ===`);
        pipelineLog.fallbackLlm = "openrouter";
        const openrouterFixedSql = await fixSqlWithLLM(
          generatedSql, errorMsg, userQuestion, dynamicSchema,
          columnNames, errorType, "openrouter",
        );
        if (openrouterFixedSql && openrouterFixedSql !== generatedSql) {
          generatedSql = openrouterFixedSql;
          preValidation = validateGeneratedSql(generatedSql, columnNames, datasetId);
          onEvent?.("sql", { sql: generatedSql });
          onEvent?.("validation", preValidation);
        }
      }
    }

    pipelineLog.fallbackLatencyMs = Date.now() - fallbackStart;
    if (pipelineLog.fallbackLlm) {
      pipelineLog.fallbackUsed = true;
      pipelineLog.fallbackSql = generatedSql;
    }
  }

  // === 4단계: DuckDB SQL 실행 + Self-Correction (최대 1회) ===
  console.log(`[Pipeline] === 4단계: SQL 실행 ===\n  SQL: ${generatedSql}`);
  onEvent?.("sql", { sql: generatedSql });
  onEvent?.("step", { step: "executing_sql", label: "쿼리 실행 중..." });

  let queryResult: any[] = [];
  let lastError: string | null = null;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      queryResult = await duckdb.executeQuery(generatedSql);
      lastError = null;
      break;
    } catch (dbError: any) {
      lastError = dbError.message;
      console.error(`[Pipeline] SQL 실행 오류 (attempt ${attempt + 1}):`, dbError.message);

      if (attempt < MAX_RETRIES) {
        const correctionStart = Date.now();
        const errorType = classifySqlError(dbError.message, generatedSql, columnNames);

        const fixedSql = await fixSqlWithLLM(
          generatedSql, dbError.message, userQuestion, dynamicSchema,
          columnNames, errorType, primaryLlm,
        );

        const latency = Date.now() - correctionStart;
        pipelineLog.selfCorrectionAttempts++;
        pipelineLog.selfCorrectionHistory.push({
          attempt: attempt + 1,
          errorType,
          errorMessage: dbError.message,
          correctedSql: fixedSql,
          latencyMs: latency,
        });

        if (fixedSql && fixedSql !== generatedSql) {
          generatedSql = fixedSql;
          preValidation = validateGeneratedSql(generatedSql, columnNames, datasetId);
          onEvent?.("sql", { sql: generatedSql });
          onEvent?.("validation", preValidation);
        }
      }
    }
  }

  // === 최종 결과 ===
  pipelineLog.finalSql = generatedSql;
  pipelineLog.success = lastError === null;
  pipelineLog.totalLatencyMs = Date.now() - totalStart;
  console.log(`[Pipeline] === 완료 === 성공: ${pipelineLog.success}, 소요: ${pipelineLog.totalLatencyMs}ms, 폴백: ${pipelineLog.fallbackUsed ? pipelineLog.fallbackLlm : '없음'}, 자기교정: ${pipelineLog.selfCorrectionAttempts}회`);

  const validation = addExecutionResult(preValidation, !lastError, lastError || undefined);

  return {
    generatedSql,
    queryResult,
    lastError,
    validation,
    pipelineLog,
  };
}
