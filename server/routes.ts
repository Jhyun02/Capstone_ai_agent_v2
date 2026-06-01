import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { api, insightInputSchema } from "@shared/routes";
import { z } from "zod";
import { db } from "./db";
import { sql, eq, desc } from "drizzle-orm";
import multer from "multer";
import Papa from "papaparse";
import {
  datasets,
  structuredData,
  unstructuredData,
  datasetQualityMetrics,
  type ColumnInfo,
  type SemanticRole,
  type QualityReport,
  type QualityReportColumn,
  type ProvenanceInfo,
} from "@shared/schema";
import * as ollamaService from "./ollama-service";
import * as qualityService from "./quality-service";
import { executeSqlPipeline } from "./sql-pipeline";
import { generateTextPrimary } from "./services/ai";

// buildDynamicSchema 캐시 (datasetId 기준, TTL 1분)
const schemaCache = new Map<string, { schema: string; examples: string; columnNames: string[]; cachedAt: number }>();
const SCHEMA_CACHE_TTL = 60_000; // 1분

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 500 * 1024 * 1024 }, // 500MB limit
});

// Fix Korean filename encoding (multer returns latin1 encoded filenames)
function decodeFilename(filename: string): string {
  try {
    // Try to decode from latin1 to UTF-8
    return Buffer.from(filename, "latin1").toString("utf8");
  } catch {
    return filename;
  }
}

function inferColumnType(
  values: string[],
): "text" | "number" | "date" | "boolean" {
  const nonEmptyValues = values.filter(
    (v) => v !== null && v !== undefined && v.trim() !== "",
  );
  if (nonEmptyValues.length === 0) return "text";

  const numberCount = nonEmptyValues.filter(
    (v) => !isNaN(Number(v.replace(/,/g, ""))),
  ).length;
  if (numberCount / nonEmptyValues.length > 0.8) return "number";

  const booleanCount = nonEmptyValues.filter((v) =>
    ["true", "false", "yes", "no", "1", "0", "예", "아니오", "Y", "N"].includes(
      v.toLowerCase(),
    ),
  ).length;
  if (booleanCount / nonEmptyValues.length > 0.8) return "boolean";

  const datePatterns = [
    /^\d{4}-\d{2}-\d{2}/,
    /^\d{2}\/\d{2}\/\d{4}/,
    /^\d{4}\/\d{2}\/\d{2}/,
  ];
  const dateCount = nonEmptyValues.filter((v) =>
    datePatterns.some((p) => p.test(v)),
  ).length;
  if (dateCount / nonEmptyValues.length > 0.8) return "date";

  return "text";
}

function analyzeColumns(headers: string[], rows: any[]): ColumnInfo[] {
  return headers.map((header) => {
    const values = rows.slice(0, 100).map((row) => String(row[header] || ""));
    return {
      name: header,
      type: inferColumnType(values),
      nullable: values.some((v) => !v || v.trim() === ""),
      sampleValues: values.slice(0, 3).filter((v) => v.trim() !== ""),
    };
  });
}

async function buildDynamicSchema(targetDatasetId?: number): Promise<{ schema: string; examples: string; columnNames: string[] }> {
  // 캐시 확인
  const cacheKey = String(targetDatasetId ?? "none");
  const cached = schemaCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < SCHEMA_CACHE_TTL) {
    return { schema: cached.schema, examples: cached.examples, columnNames: cached.columnNames };
  }

  let schema = ENHANCED_SCHEMA;
  let examples = "";
  let columnNames: string[] = [];

  try {
    const uploadedDatasets = targetDatasetId
      ? await db.select().from(datasets).where(eq(datasets.id, targetDatasetId))
      : []; // [최적화] 데이터셋 미선택 시 커스텀 스키마를 로드하지 않아 프롬프트 크기를 줄임

    if (uploadedDatasets.length > 0) {
      schema += "\n\n=== 사용자 업로드 데이터셋 ===\n";

      for (const dataset of uploadedDatasets) {
        if (dataset.dataType === "structured" && dataset.columnInfo) {
          const columns: ColumnInfo[] = JSON.parse(dataset.columnInfo);
          columnNames = columns.map(c => c.name);
          const datasetName = dataset.name;

          // PostgreSQL storage
          schema += `\n=== 데이터셋 정보 (ID: ${dataset.id}) ===\n`;
          schema += `이름: ${dataset.name}\n`;
          schema += `설명: ${dataset.description || dataset.fileName}\n`;
          schema += "| 컬럼명 | 타입 |\n";
          schema += "|--------|------|\n";

          for (const col of columns) {
            const sqlType =
              col.type === "number"
                ? "NUMERIC"
                : col.type === "date"
                  ? "TIMESTAMP"
                  : col.type === "boolean"
                    ? "BOOLEAN"
                    : "TEXT";
            schema += `| ${col.name} | ${sqlType} |\n`;
          }

          // [핵심] 현재 데이터셋에 맞춤화된 Few-Shot 예시 생성
          examples += `\n=== 올바른 쿼리 작성 예시 (참고용) ===\n`;
          examples += `Q: "${datasetName}의 전체 데이터 수"\n`;
          examples += `A: SELECT COUNT(*) FROM structured_data WHERE dataset_id = ${dataset.id}\n\n`;

          const textCol = columns.find(c => c.type === 'text')?.name;
          if (textCol) {
            examples += `Q: "${datasetName}에서 ${textCol} 컬럼에 '검색어'가 포함된 데이터"\n`;
            examples += `A: SELECT * FROM structured_data WHERE dataset_id = ${dataset.id} AND data->>'${textCol}' LIKE '%검색어%'\n\n`;
          }

          const numCol = columns.find(c => c.type === 'number')?.name;
          if (numCol) {
            examples += `Q: "${datasetName}의 ${numCol} 평균"\n`;
            examples += `A: SELECT AVG(CAST(NULLIF(data->>'${numCol}', '') AS NUMERIC)) FROM structured_data WHERE dataset_id = ${dataset.id}\n\n`;
          }

          const groupCol = columns.find(c => c.type === 'text' && c !== columns.find(cc => cc.name === textCol))?.name || textCol;
          if (numCol && groupCol) {
            examples += `Q: "${datasetName}에서 ${groupCol}별 ${numCol} 평균"\n`;
            examples += `A: SELECT data->>'${groupCol}' AS ${groupCol}, AVG(CAST(NULLIF(data->>'${numCol}', '') AS NUMERIC)) AS avg_${numCol} FROM structured_data WHERE dataset_id = ${dataset.id} GROUP BY data->>'${groupCol}'\n\n`;
          }

          schema += `\n[쿼리 작성 규칙]\n`;
          schema += `1. 테이블: structured_data\n`;
          schema += `2. 필수 조건: WHERE dataset_id = ${dataset.id} (주의: 데이터셋 이름 '${dataset.name}'이 아닌 숫자 ID ${dataset.id}를 사용해야 함)\n`;
          schema += `3. 컬럼 접근: data->>'컬럼명' (예: data->>'${columns[0]?.name || "column"}')\n`;
          schema += `4. 형변환: 숫자 비교 시 CAST(NULLIF(data->>'컬럼명', '') AS NUMERIC) 형태 필수. 빈 문자열 대비 NULLIF의 두 번째 인자는 반드시 ''(빈 문자열)을 사용할 것 (0이 아님). 날짜는 CAST(data->>'컬럼명' AS DATE)\n`;

          // DCAT 3.0 DQV 컨텍스트 보호막: 품질 경고 주입
          const qualityContext = await qualityService.getQualityContext(dataset.id);
          if (qualityContext) {
            schema += `\n${qualityContext}\n`;
          }
        } else if (dataset.dataType === "unstructured") {
          schema += `설명: ${dataset.description || dataset.fileName} (비정형 텍스트 데이터, 키워드 검색 지원)\n`;
          schema += "| 컬럼명 | 타입 | 설명 |\n";
          schema += "|--------|------|------|\n";
          schema += "| raw_content | TEXT | 원본 텍스트 |\n";
          schema += "| search_text | TEXT | 검색용 텍스트 (소문자) |\n";
          schema += `\n쿼리 예시: SELECT raw_content FROM unstructured_data WHERE dataset_id = ${dataset.id} AND search_text LIKE '%검색어%'\n`;
        }
      }

      schema += `\n[참고] 정형 데이터는 JSON 형식으로 저장됨. data->>'컬럼명'으로 접근\n`;
    }
  } catch (err) {
    console.error("Error building dynamic schema:", err);
  }

  // 캐시 저장
  schemaCache.set(cacheKey, { schema, examples, columnNames, cachedAt: Date.now() });
  return { schema, examples, columnNames };
}

const ENHANCED_SCHEMA = `
=== 데이터베이스 스키마 (PostgreSQL) ===

기본 데이터베이스에는 사전 정의된 테이블이 없습니다.
사용자가 업로드한 데이터셋(structured_data)을 통해서만 질의가 가능합니다.
`;

/**
 * structured_data 쿼리 결과에서 JSONB 'data' 컬럼을 개별 컬럼으로 펼침.
 * 예: { id: 1, dataset_id: 3, data: { "이름": "홍길동" } }
 *   → { "이름": "홍길동" }
 */
function flattenJsonbRows(rows: any[]): any[] {
  if (rows.length === 0) return rows;

  const first = rows[0];
  if (!first || typeof first.data !== "object" || first.data === null) return rows;

  return rows.map((row) => {
    if (typeof row.data === "object" && row.data !== null && !Array.isArray(row.data)) {
      return { ...row.data };
    }
    return row;
  });
}

export async function registerRoutes(
  httpServer: Server,
  app: Express,
): Promise<Server> {
  // await storage.seed(); // Default data seeding disabled

  // 스키마 캐시 무효화 콜백 등록 (품질 서비스에서 사용)
  qualityService.setSchemaCacheInvalidator((datasetId) => {
    schemaCache.delete(datasetId);
  });

  app.get("/api/tables", async (req, res) => {
    try {
      res.json([]);
    } catch (err) {
      console.error("Tables error:", err);
      res.status(500).json({ message: "Failed to get tables" });
    }
  });

  app.post(api.chat.sql.path, async (req, res) => {
    try {
      const { message, datasetId } = api.chat.sql.input.parse(req.body);
      const { schema: dynamicSchema, examples: dynamicExamples, columnNames } = await buildDynamicSchema(datasetId);

      const pipelineResult = await executeSqlPipeline({
        userQuestion: message,
        datasetId,
        dynamicSchema,
        dynamicExamples,
        columnNames,
      });

      if (!pipelineResult.generatedSql) {
        return res.json({
          answer: "데이터셋을 선택하거나 업로드해주세요. 기본 데이터에 대한 질의는 지원하지 않습니다.",
          sql: "",
          data: [],
        });
      }

      if (pipelineResult.lastError) {
        return res.status(200).json({
          answer: "죄송합니다. 해당 질문에 대한 쿼리를 실행할 수 없습니다. 다른 방식으로 질문해 주시겠어요?",
          sql: pipelineResult.generatedSql,
          data: [],
          error: pipelineResult.lastError,
          validation: pipelineResult.validation,
          pipelineLog: pipelineResult.pipelineLog,
        });
      }

      const provenance = datasetId
        ? await qualityService.getProvenanceInfo(datasetId)
        : null;

      let provenanceInstruction = "";
      if (provenance && provenance.qualityScore >= 0) {
        provenanceInstruction = `\n- 답변 마지막에 "---출처---"를 적고 다음 정보를 한 줄로 요약: 데이터셋: ${provenance.datasetName}, 행 수: ${provenance.rowCount.toLocaleString()}, 품질 점수: ${provenance.qualityScore}/100${provenance.warnings.length > 0 ? `, 주의: ${provenance.warnings.slice(0, 2).join("; ")}` : ""}`;
      }

      const summaryPrompt = `
사용자 질문: "${message}"
실행된 SQL: "${pipelineResult.generatedSql}"
결과 데이터: ${JSON.stringify(pipelineResult.queryResult.slice(0, 10))} ${pipelineResult.queryResult.length > 10 ? `(총 ${pipelineResult.queryResult.length}건 중 10건 표시)` : `(${pipelineResult.queryResult.length}건)`}

작업:
- 데이터를 기반으로 사용자 질문에 친절하게 한국어로 답변
- 숫자가 있으면 읽기 쉽게 포맷 (예: 1000000 → 100만)
- 데이터가 없으면 "조회된 데이터가 없습니다"라고 안내
- SQL이나 기술 용어 사용 금지, 결과만 자연스럽게 설명${provenanceInstruction}
- 답변 마지막에 "---추천 질문---"이라고 적고, 이어서 데이터 분석에 도움이 될만한 후속 질문 3가지를 줄바꿈으로 구분하여 작성해줘.
`;

      let answer = "결과를 확인해 주세요.";
      try {
        answer = await generateTextPrimary({
          systemPrompt: "당신은 친절한 데이터 분석 어시스턴트입니다. 자연스럽고 간결한 한국어로 답변하세요.",
          userPrompt: summaryPrompt,
          temperature: 0.2,
          maxTokens: 512,
        });
      } catch {
        // fallback 실패 시 기본 답변 유지
      }

      let finalAnswer = answer;
      let suggestedQuestions: string[] = [];
      if (answer.includes("---추천 질문---")) {
        const parts = answer.split("---추천 질문---");
        finalAnswer = parts[0].trim();
        suggestedQuestions = parts[1]
          .split("\n")
          .map((q) => q.trim().replace(/^-\s*/, "").replace(/^\d+\.\s*/, ""))
          .filter((q) => q.length > 0);
      }

      res.json({
        answer: finalAnswer,
        sql: pipelineResult.generatedSql,
        data: flattenJsonbRows(pipelineResult.queryResult),
        suggestedQuestions,
        validation: pipelineResult.validation,
        provenance,
        pipelineLog: pipelineResult.pipelineLog,
      });
    } catch (err) {
      console.error("Chat error:", err);
      if (err instanceof z.ZodError) {
        res.status(400).json({ message: "Invalid input" });
      } else {
        res.status(500).json({ message: "Internal server error" });
      }
    }
  });

  // === SQL 채팅 SSE 엔드포인트 ===
  app.post("/api/chat/hybrid", async (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const sendEvent = (event: string, data: any) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    try {
      const { message, datasetId } = api.chat.hybrid.input.parse(req.body);

      sendEvent("step", { step: "generating_sql", label: "SQL 생성 중..." });
      sendEvent("intent", { mode: "sql_only", reason: "SQL 분석 모드" });

      const { schema: dynamicSchema, examples: dynamicExamples, columnNames } = await buildDynamicSchema(datasetId);

      const pipelineResult = await executeSqlPipeline({
        userQuestion: message,
        datasetId,
        dynamicSchema,
        dynamicExamples,
        columnNames,
        onEvent: sendEvent,
      });

      if (!pipelineResult.generatedSql) {
        sendEvent("done", { answer: "데이터셋을 선택하거나 업로드해주세요.", sql: "", data: [], mode: "sql_only" });
        res.end();
        return;
      }

      if (pipelineResult.lastError) {
        sendEvent("done", {
          answer: "SQL 실행에 실패했습니다. 다른 방식으로 질문해 주세요.",
          sql: pipelineResult.generatedSql, data: [], mode: "sql_only",
          error: pipelineResult.lastError, validation: pipelineResult.validation,
        });
        res.end();
        return;
      }

      const flatRows = flattenJsonbRows(pipelineResult.queryResult);
      sendEvent("data", { rows: flatRows, rowCount: flatRows.length });

      const provenance = datasetId
        ? await qualityService.getProvenanceInfo(datasetId)
        : null;
      sendEvent("done", { mode: "sql_only", validation: pipelineResult.validation, provenance });
      res.end();
    } catch (err: any) {
      if (err.name === "AbortError") return;
      console.error("SQL chat error:", err);
      try {
        sendEvent("error", { message: err.message || "Internal server error" });
      } catch {}
      res.end();
    }
  });


  // === Dataset Management API ===

  // List all datasets
  app.get("/api/datasets", async (req, res) => {
    try {
      const allDatasets = await db
        .select()
        .from(datasets)
        .orderBy(desc(datasets.createdAt));
      res.json(allDatasets);
    } catch (err) {
      console.error("Get datasets error:", err);
      res.status(500).json({ message: "Failed to get datasets" });
    }
  });

  // Get single dataset
  app.get("/api/datasets/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const dataset = await db
        .select()
        .from(datasets)
        .where(eq(datasets.id, id))
        .limit(1);
      if (dataset.length === 0) {
        return res.status(404).json({ message: "Dataset not found" });
      }
      res.json(dataset[0]);
    } catch (err) {
      console.error("Get dataset error:", err);
      res.status(500).json({ message: "Failed to get dataset" });
    }
  });

  // Get dataset data with pagination
  app.get("/api/datasets/:id/data", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const page = parseInt(req.query.page as string) || 1;
      const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
      const offset = (page - 1) * limit;

      const dataset = await db
        .select()
        .from(datasets)
        .where(eq(datasets.id, id))
        .limit(1);
      if (dataset.length === 0) {
        return res.status(404).json({ message: "Dataset not found" });
      }

      const ds = dataset[0];
      let rows: any[] = [];

      if (ds.dataType === "structured") {
        // Data in PostgreSQL
        const result = await db
          .select()
          .from(structuredData)
          .where(eq(structuredData.datasetId, id))
          .orderBy(structuredData.rowIndex)
          .limit(limit)
          .offset(offset);
        rows = result.map((r) => r.data);
      } else {
        // Unstructured data from PostgreSQL
        const result = await db
          .select()
          .from(unstructuredData)
          .where(eq(unstructuredData.datasetId, id))
          .orderBy(unstructuredData.rowIndex)
          .limit(limit)
          .offset(offset);
        rows = result.map((r) => ({
          _id: r.id,
          _content: r.rawContent,
          _metadata: r.metadata,
        }));
      }

      res.json({
        dataset: ds,
        data: rows,
        pagination: {
          page,
          limit,
          total: ds.rowCount,
          totalPages: Math.ceil(ds.rowCount / limit),
        },
        storage: "PostgreSQL",
      });
    } catch (err) {
      console.error("Get dataset data error:", err);
      res.status(500).json({ message: "Failed to get dataset data" });
    }
  });

  // DCAT 3.0 DQV 품질 메트릭 요약 (데이터셋 카드용)
  app.get("/api/datasets/:id/quality-metrics", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const result = await db
        .select()
        .from(datasetQualityMetrics)
        .where(eq(datasetQualityMetrics.datasetId, id))
        .limit(1);

      if (result.length === 0) {
        return res.json(null);
      }

      const qm = result[0];
      const warnings: string[] = [];
      if (qm.columnMetrics) {
        const metrics = qm.columnMetrics as any[];
        for (const col of metrics) {
          for (const w of col.warnings) {
            warnings.push(`${col.name}: ${w}`);
          }
        }
      }

      res.json({
        overallScore: parseInt(String(qm.overallScore)),
        completeness: parseInt(String(qm.completeness)),
        consistency: parseInt(String(qm.consistency)),
        validity: parseInt(String(qm.validity)),
        timeliness: qm.timeliness ? parseInt(String(qm.timeliness)) : null,
        warnings,
        measuredAt: qm.measuredAt?.toISOString() || null,
      });
    } catch (err) {
      console.error("Quality metrics error:", err);
      res.status(500).json({ message: "Failed to get quality metrics" });
    }
  });

  // 데이터 품질 리포트
  app.get("/api/datasets/:id/quality-report", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const dataset = await db
        .select()
        .from(datasets)
        .where(eq(datasets.id, id))
        .limit(1);
      if (dataset.length === 0) {
        return res.status(404).json({ message: "Dataset not found" });
      }

      const ds = dataset[0];
      if (ds.dataType !== "structured") {
        return res.status(400).json({ message: "Quality report is only available for structured datasets" });
      }

      // 캐시된 리포트가 있으면 즉시 반환
      const cached = await db
        .select({ reportCache: datasetQualityMetrics.reportCache, dcatMetadata: datasetQualityMetrics.dcatMetadata })
        .from(datasetQualityMetrics)
        .where(eq(datasetQualityMetrics.datasetId, id))
        .limit(1);

      if (cached.length > 0 && cached[0].reportCache) {
        const report = cached[0].reportCache as QualityReport;
        return res.json({ ...report, dcatMetadata: cached[0].dcatMetadata });
      }

      const columnInfo: ColumnInfo[] = ds.columnInfo ? JSON.parse(ds.columnInfo) : [];
      if (columnInfo.length === 0) {
        return res.status(400).json({ message: "No column info available" });
      }

      const useSampling = ds.rowCount > 10000;
      const sampleCte = useSampling
        ? `WITH sampled AS (SELECT * FROM structured_data WHERE dataset_id = ${id} ORDER BY RANDOM() LIMIT 10000)`
        : `WITH sampled AS (SELECT * FROM structured_data WHERE dataset_id = ${id})`;
      const tableName = "sampled";

      // 메인 집계 쿼리 동적 생성
      const selectParts: string[] = [`COUNT(*) AS total_count`];

      for (const col of columnInfo) {
        const colKey = col.name.replace(/'/g, "''");
        const colAlias = col.name.replace(/[^a-zA-Z0-9_\uAC00-\uD7A3]/g, "_");

        // null/빈값 카운트
        selectParts.push(
          `SUM(CASE WHEN data->>'${colKey}' IS NULL OR TRIM(data->>'${colKey}') = '' THEN 1 ELSE 0 END) AS "${colAlias}_null"`
        );
        // 고유값 수
        selectParts.push(
          `COUNT(DISTINCT data->>'${colKey}') AS "${colAlias}_unique"`
        );

        if (col.type === "number") {
          // 타입 일관성 (숫자 정규식)
          selectParts.push(
            `SUM(CASE WHEN data->>'${colKey}' IS NOT NULL AND TRIM(data->>'${colKey}') != '' AND data->>'${colKey}' ~ '^-?[0-9,]+\\.?[0-9]*$' THEN 1 ELSE 0 END) AS "${colAlias}_type_match"`
          );
          // 숫자 통계 (숫자 정규식 필터 + DOUBLE PRECISION으로 오버플로 방지)
          const numFilter = `data->>'${colKey}' IS NOT NULL AND TRIM(data->>'${colKey}') != '' AND REGEXP_REPLACE(TRIM(data->>'${colKey}'), ',', '', 'g') ~ '^-?[0-9]+\\.?[0-9]*$'`;
          const numCast = `CAST(REGEXP_REPLACE(TRIM(data->>'${colKey}'), ',', '', 'g') AS DOUBLE PRECISION)`;
          selectParts.push(
            `MIN(CASE WHEN ${numFilter} THEN ${numCast} END) AS "${colAlias}_min"`
          );
          selectParts.push(
            `MAX(CASE WHEN ${numFilter} THEN ${numCast} END) AS "${colAlias}_max"`
          );
          selectParts.push(
            `AVG(CASE WHEN ${numFilter} THEN ${numCast} END) AS "${colAlias}_mean"`
          );
          selectParts.push(
            `STDDEV(CASE WHEN ${numFilter} THEN ${numCast} END) AS "${colAlias}_stddev"`
          );
        } else if (col.type === "date") {
          selectParts.push(
            `SUM(CASE WHEN data->>'${colKey}' IS NOT NULL AND TRIM(data->>'${colKey}') != '' AND data->>'${colKey}' ~ '^\\d{4}[-/]\\d{2}[-/]\\d{2}' THEN 1 ELSE 0 END) AS "${colAlias}_type_match"`
          );
          selectParts.push(`MIN(data->>'${colKey}') AS "${colAlias}_min_date"`);
          selectParts.push(`MAX(data->>'${colKey}') AS "${colAlias}_max_date"`);
        } else if (col.type === "boolean") {
          selectParts.push(
            `SUM(CASE WHEN data->>'${colKey}' IS NOT NULL AND TRIM(data->>'${colKey}') != '' AND LOWER(TRIM(data->>'${colKey}')) IN ('true','false','yes','no','1','0','y','n','예','아니오') THEN 1 ELSE 0 END) AS "${colAlias}_type_match"`
          );
        } else {
          // text: 길이 통계
          selectParts.push(
            `MIN(LENGTH(data->>'${colKey}')) AS "${colAlias}_min_len"`
          );
          selectParts.push(
            `MAX(LENGTH(data->>'${colKey}')) AS "${colAlias}_max_len"`
          );
        }
      }

      const mainQuery = `${sampleCte} SELECT ${selectParts.join(", ")} FROM ${tableName}`;
      const mainResult = await db.execute(sql.raw(mainQuery));
      const stats = (mainResult as any).rows[0];
      const totalCount = parseInt(stats.total_count);

      // 텍스트 컬럼 top 5 값 쿼리
      const textTopValues: Record<string, { value: string; count: number }[]> = {};
      const textCols = columnInfo.filter((c) => c.type === "text");
      for (const col of textCols) {
        const colKey = col.name.replace(/'/g, "''");
        const topQuery = `${sampleCte} SELECT data->>'${colKey}' AS value, COUNT(*) AS cnt FROM ${tableName} WHERE data->>'${colKey}' IS NOT NULL AND TRIM(data->>'${colKey}') != '' GROUP BY data->>'${colKey}' ORDER BY cnt DESC LIMIT 5`;
        const topResult = await db.execute(sql.raw(topQuery));
        textTopValues[col.name] = (topResult as any).rows.map((r: any) => ({
          value: r.value,
          count: parseInt(r.cnt),
        }));
      }

      // 숫자 컬럼 이상치 카운트
      const outlierCounts: Record<string, number> = {};
      const numCols = columnInfo.filter((c) => c.type === "number");
      for (const col of numCols) {
        const colAlias = col.name.replace(/[^a-zA-Z0-9_\uAC00-\uD7A3]/g, "_");
        const mean = parseFloat(stats[`${colAlias}_mean`]);
        const stddev = parseFloat(stats[`${colAlias}_stddev`]);
        if (!isNaN(mean) && !isNaN(stddev) && stddev > 0) {
          const colKey = col.name.replace(/'/g, "''");
          const outlierQuery = `${sampleCte} SELECT COUNT(*) AS cnt FROM ${tableName} WHERE data->>'${colKey}' IS NOT NULL AND TRIM(data->>'${colKey}') != '' AND data->>'${colKey}' ~ '^-?[0-9,]+\\.?[0-9]*$' AND ABS(CAST(REGEXP_REPLACE(TRIM(data->>'${colKey}'), ',', '', 'g') AS DOUBLE PRECISION) - ${mean}) > 3 * ${stddev}`;
          const outlierResult = await db.execute(sql.raw(outlierQuery));
          outlierCounts[col.name] = parseInt((outlierResult as any).rows[0].cnt);
        } else {
          outlierCounts[col.name] = 0;
        }
      }

      // 컬럼별 결과 조합
      const reportColumns: QualityReportColumn[] = columnInfo.map((col) => {
        const colAlias = col.name.replace(/[^a-zA-Z0-9_\uAC00-\uD7A3]/g, "_");
        const nullCount = parseInt(stats[`${colAlias}_null`]) || 0;
        const uniqueCount = parseInt(stats[`${colAlias}_unique`]) || 0;
        const nonNullCount = totalCount - nullCount;
        const completeness = totalCount > 0 ? Math.round((nonNullCount / totalCount) * 100) : 0;

        let typeConsistency = 100;
        if (col.type !== "text" && nonNullCount > 0) {
          const typeMatch = parseInt(stats[`${colAlias}_type_match`]) || 0;
          typeConsistency = Math.round((typeMatch / nonNullCount) * 100);
        }

        const result: QualityReportColumn = {
          name: col.name,
          type: col.type,
          totalCount,
          nullCount,
          completeness,
          uniqueCount,
          typeConsistency,
        };

        if (col.type === "number") {
          const minVal = parseFloat(stats[`${colAlias}_min`]);
          const maxVal = parseFloat(stats[`${colAlias}_max`]);
          const meanVal = parseFloat(stats[`${colAlias}_mean`]);
          if (!isNaN(minVal)) result.min = Math.round(minVal * 100) / 100;
          if (!isNaN(maxVal)) result.max = Math.round(maxVal * 100) / 100;
          if (!isNaN(meanVal)) result.mean = Math.round(meanVal * 100) / 100;
          result.outlierCount = outlierCounts[col.name] || 0;
        } else if (col.type === "text") {
          const minLen = parseInt(stats[`${colAlias}_min_len`]);
          const maxLen = parseInt(stats[`${colAlias}_max_len`]);
          if (!isNaN(minLen)) result.minLength = minLen;
          if (!isNaN(maxLen)) result.maxLength = maxLen;
          result.topValues = textTopValues[col.name] || [];
        } else if (col.type === "date") {
          result.minDate = stats[`${colAlias}_min_date`] || undefined;
          result.maxDate = stats[`${colAlias}_max_date`] || undefined;
        }

        return result;
      });

      // 전체 점수: 각 컬럼의 (완전성 + 타입일관성) / 2 의 평균
      const overallScore = reportColumns.length > 0
        ? Math.round(
            reportColumns.reduce((sum, col) => sum + (col.completeness + col.typeConsistency) / 2, 0) / reportColumns.length
          )
        : 0;

      const report: QualityReport = {
        datasetId: id,
        datasetName: ds.name,
        totalRows: ds.rowCount,
        sampledRows: useSampling ? 10000 : ds.rowCount,
        overallScore,
        columns: reportColumns,
        generatedAt: new Date().toISOString(),
      };

      // 리포트를 캐시에 저장 (다음 요청부터 즉시 반환)
      const dqvResult = await db
        .select()
        .from(datasetQualityMetrics)
        .where(eq(datasetQualityMetrics.datasetId, id))
        .limit(1);

      if (dqvResult.length > 0) {
        await db
          .update(datasetQualityMetrics)
          .set({ reportCache: report })
          .where(eq(datasetQualityMetrics.datasetId, id));
        res.json({ ...report, dcatMetadata: dqvResult[0].dcatMetadata });
      } else {
        res.json(report);
      }
    } catch (err: any) {
      console.error("Quality report error:", err);
      res.status(500).json({
        message: "Failed to generate quality report",
        detail: err?.message || String(err),
        hint: err?.hint,
        position: err?.position,
      });
    }
  });

  // Upload CSV file
  app.post("/api/datasets/upload", (req, res, next) => {
    // Multer 미들웨어를 수동으로 호출하여 에러를 명시적으로 잡습니다.
    upload.any()(req, res, (err) => {
      if (err) {
        return res.status(400).json({ message: "File upload failed: " + err.message });
      }
      next();
    });
  }, async (req, res) => {
    try {
      // req.files(배열) 또는 req.file에서 파일을 찾습니다.
      const file = (req.files as Express.Multer.File[])?.[0] || req.file;

      if (!file) {
        return res.status(400).json({ message: "No file uploaded" });
      }

      const { name, dataType, description, encoding } = req.body;
      if (!name || !dataType) {
        return res
          .status(400)
          .json({ message: "Name and dataType are required" });
      }

      console.log(`[Upload] Starting upload. Name: ${name}, Encoding: ${encoding || 'utf-8'}`);

      // Use TextDecoder to handle various encodings like UTF-8 and EUC-KR
      const decoder = new TextDecoder(encoding || "utf-8");
      const csvContent = decoder.decode(file.buffer);
      
      // [디버깅] CSV 내용 미리보기 (한글 깨짐 확인용)
      console.log(`[Upload] Content Preview: ${csvContent.substring(0, 50)}...`);

      const parsed = Papa.parse(csvContent, {
        header: true,
        skipEmptyLines: true,
        transformHeader: (header) => header.trim(),
      });

      if (parsed.errors.length > 0) {
        console.error("CSV parse errors:", parsed.errors);
      }

      const rows = parsed.data as Record<string, string>[];
      const headers = parsed.meta.fields || [];

      if (rows.length === 0) {
        return res.status(400).json({ message: "CSV file is empty" });
      }

      // Analyze column types for structured data
      // [차이점 1] 정형 데이터만 컬럼 타입(숫자, 날짜 등)을 분석하여 SQL 쿼리 생성을 준비합니다.
      const columnInfo =
        dataType === "structured" ? analyzeColumns(headers, rows) : null;

      // Decode file name properly for Korean/UTF-8 characters
      let fileName = file.originalname;
      try {
        // Multer may encode non-ASCII names incorrectly, try to decode
        fileName = decodeFilename(file.originalname);
        console.log(`[Upload] Filename decoded: ${fileName}`);
      } catch {
        // Keep original if decoding fails
      }

      // Create dataset record (without DuckDB table name first)
      const [newDataset] = await db
        .insert(datasets)
        .values({
          name,
          fileName,
          dataType,
          rowCount: rows.length,
          columnInfo: columnInfo ? JSON.stringify(columnInfo) : null,
          description: description || null,
        })
        .returning();

      // Insert data rows
      if (dataType === "structured" && columnInfo) {
        // [차이점 2] 정형 데이터 처리
        // 목적: SQL 쿼리를 통한 정확한 데이터 분석 및 통계
        // 방식: 각 행을 JSON 객체로 유지하여 저장 (data->>'column' 형태로 쿼리 가능)
        const batchSize = 100;
        for (let i = 0; i < rows.length; i += batchSize) {
          const batch = rows.slice(i, i + batchSize).map((row, idx) => ({
            datasetId: newDataset.id,
            rowIndex: i + idx,
            data: row,
          }));
          await db.insert(structuredData).values(batch);
        }
      } else {
        // [차이점 3] 비정형 데이터 처리
        // 목적: 텍스트 기반의 의미 검색 및 RAG(검색 증강 생성)
        // 방식: 행의 모든 값을 하나의 텍스트로 병합하여 저장
        const batchSize = 100;
        for (let i = 0; i < rows.length; i += batchSize) {
          const batch = rows.slice(i, i + batchSize).map((row, idx) => {
            // 모든 컬럼의 값을 공백으로 연결하여 하나의 텍스트 덩어리로 만듦
            const content = Object.values(row).join(" ").trim();
            return {
              datasetId: newDataset.id,
              rowIndex: i + idx,
              rawContent: content,
              metadata: row,
              searchText: content.toLowerCase(),
            };
          });
          await db.insert(unstructuredData).values(batch);
        }
      }

      // DCAT 3.0 DQV 품질 분석 비동기 트리거 (정형 데이터만)
      if (dataType === "structured") {
        qualityService.computeQualityMetrics(newDataset.id).catch((err) =>
          console.error("[DQV] 품질 분석 실패:", err),
        );
      }

      res.json({
        message: "Dataset uploaded successfully",
        dataset: newDataset,
        columns: columnInfo,
        storage: "PostgreSQL",
      });
    } catch (err) {
      console.error("Upload error:", err);
      res.status(500).json({ message: "Failed to upload dataset" });
    }
  });

  // Update dataset metadata
  app.put("/api/datasets/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { name, description } = req.body;

      const [updated] = await db
        .update(datasets)
        .set({
          name: name || undefined,
          description: description !== undefined ? description : undefined,
          updatedAt: new Date(),
        })
        .where(eq(datasets.id, id))
        .returning();

      if (!updated) {
        return res.status(404).json({ message: "Dataset not found" });
      }

      res.json(updated);
    } catch (err) {
      console.error("Update dataset error:", err);
      res.status(500).json({ message: "Failed to update dataset" });
    }
  });

  // Update dataset column semantic roles
  const SEMANTIC_ROLES: SemanticRole[] = ["metric", "dimension", "date", "id", "boolean"];
  function isSemanticRole(value: unknown): value is SemanticRole {
    return typeof value === "string" && SEMANTIC_ROLES.includes(value as SemanticRole);
  }

  app.put("/api/datasets/:id/columns", async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { columns } = req.body as {
        columns?: Array<{ name?: string; semanticRole?: unknown }>;
      };

      if (!Array.isArray(columns)) {
        return res.status(400).json({ message: "컬럼 정보가 필요합니다." });
      }

      const [dataset] = await db
        .select()
        .from(datasets)
        .where(eq(datasets.id, id))
        .limit(1);

      if (!dataset || !dataset.columnInfo) {
        return res.status(404).json({ message: "Dataset not found" });
      }

      const currentColumns: ColumnInfo[] =
        typeof dataset.columnInfo === "string"
          ? JSON.parse(dataset.columnInfo)
          : dataset.columnInfo || [];

      const updatesByName = new Map(
        columns
          .filter((c) => c.name)
          .map((c) => [c.name, c])
      );

      const nextColumns = currentColumns.map((col) => {
        const update = updatesByName.get(col.name);
        if (!update) return col;
        return {
          ...col,
          semanticRole: isSemanticRole(update.semanticRole)
            ? update.semanticRole
            : undefined,
        };
      });

      const [updated] = await db
        .update(datasets)
        .set({
          columnInfo: JSON.stringify(nextColumns),
          updatedAt: new Date(),
        })
        .where(eq(datasets.id, id))
        .returning();

      schemaCache.delete(String(id));

      res.json(updated);
    } catch (err) {
      console.error("Update dataset columns error:", err);
      res.status(500).json({ message: "컬럼 타입 저장에 실패했습니다." });
    }
  });

  // AI 인사이트 생성
  app.post("/api/insight", async (req, res) => {
    try {
      const { systemPrompt, userPrompt } = insightInputSchema.parse(req.body);

      const insight = await generateTextPrimary({
        systemPrompt,
        userPrompt,
        temperature: 0.2,
        maxTokens: 900,
      });

      res.json({ insight });
    } catch (err) {
      console.error("Insight generation error:", err);
      res.status(500).json({ message: "인사이트 생성에 실패했습니다." });
    }
  });

  // Generate sample questions based on datasets
  app.get("/api/sample-questions", async (req, res) => {
    try {
      // Base sample queries for default schema
      const defaultQueries: string[] = [];

      // Fetch uploaded datasets
      const uploadedDatasets = await db
        .select()
        .from(datasets)
        .orderBy(desc(datasets.createdAt))
        .limit(3); // [최적화] 최근 3개 데이터셋만 분석하여 초기 로딩 속도 향상

      if (uploadedDatasets.length === 0) {
        return res.json({ questions: defaultQueries, datasetQuestions: [] });
      }

      // Generate questions for each dataset based on its columns
      const datasetQuestions: { datasetId: number; datasetName: string; questions: string[] }[] =
        [];

      for (const dataset of uploadedDatasets) {
        const datasetName = dataset.name;
        const questions: string[] = [];

        if (dataset.dataType === "unstructured") {
          questions.push(`${datasetName}의 내용을 요약해줘`);
          questions.push(`${datasetName}의 핵심 주제가 뭐야?`);
          questions.push(`${datasetName}에 어떤 내용이 포함되어 있어?`);
        } else if (dataset.columnInfo) {
          try {
            const columns: ColumnInfo[] = JSON.parse(dataset.columnInfo);

            // Filter columns with valid (non-empty) names
            const validColumns = columns.filter(
              (c) => c.name && c.name.trim() !== "",
            );
            const numberCols = validColumns.filter(
              (c) => c.type === "number" && c.name.trim(),
            );
            const textCols = validColumns.filter(
              (c) => c.type === "text" && c.name.trim(),
            );
            const dateCols = validColumns.filter(
              (c) => c.type === "date" && c.name.trim(),
            );

            // Pattern 1: Count total records (always valid)
            questions.push(`${datasetName}의 전체 데이터 수는?`);

            // Pattern 2: Simple aggregation (Sum)
            if (numberCols.length > 0) {
              const numCol = numberCols[0].name.trim();
              questions.push(`${datasetName}의 총 ${numCol} 합계는?`);
            }

            // Pattern 3: Show sample data (Simple SELECT)
            questions.push(`${datasetName} 데이터 5개만 보여줘`);

            // Pattern 4: Search specific value (only if sample values exist)
            // 로컬 LLM이 WHERE 절을 잘 못 만들 수 있으므로, 가장 단순한 형태의 검색 질문만 생성
            if (textCols.length > 0 && textCols[0].sampleValues?.length > 0) {
              const sampleValue = textCols[0].sampleValues[0];
              if (
                sampleValue &&
                sampleValue.trim() &&
                sampleValue.length <= 30
              ) {
                questions.push(
                  `${datasetName}에서 "${sampleValue}" 관련 데이터 찾아줘`,
                );
              }
            }
          } catch (parseErr) {
            console.error(
              "Failed to parse column info for dataset:",
              dataset.id,
              parseErr,
            );
          }
        }

        // Only add if we have meaningful questions
        if (questions.length >= 2) {
          datasetQuestions.push({
            datasetId: dataset.id,
            datasetName,
            questions: questions.slice(0, 4), // Limit to 4 questions per dataset
          });
        }
      }

      res.json({
        questions: defaultQueries,
        datasetQuestions,
      });
    } catch (err) {
      console.error("Sample questions error:", err);
      res.status(500).json({ message: "Failed to generate sample questions" });
    }
  });

  // Delete dataset
  app.delete("/api/datasets/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      console.log(`[Delete] Request received for dataset ID: ${id}`);

      // Get dataset to check for DuckDB table
      const [dataset] = await db
        .select()
        .from(datasets)
        .where(eq(datasets.id, id))
        .limit(1);

      if (!dataset) {
        console.log(`[Delete] Dataset ID ${id} not found`);
        return res.status(404).json({ message: "Dataset not found" });
      }

      // Delete from PostgreSQL (cascade will delete related data)
      await db.delete(datasets).where(eq(datasets.id, id));
      console.log(`[Delete] Dataset ID ${id} deleted successfully`);

      res.json({ message: "Dataset deleted successfully" });
    } catch (err) {
      console.error("Delete dataset error:", err);
      res.status(500).json({ message: "Failed to delete dataset" });
    }
  });

  // Ollama API Endpoints

  // Get Ollama configuration
  app.get("/api/ollama/config", async (req, res) => {
    try {
      const config = ollamaService.getOllamaConfig();
      res.json(config);
    } catch (err) {
      console.error("Get Ollama config error:", err);
      res
        .status(500)
        .json({ message: "Ollama 설정을 가져오는데 실패했습니다" });
    }
  });

  // Update Ollama configuration
  app.put("/api/ollama/config", async (req, res) => {
    try {
      const { baseUrl, enabled } = req.body;

      if (baseUrl !== undefined && enabled !== undefined) {
        ollamaService.setOllamaConfig(baseUrl, enabled);
      }

      const config = ollamaService.getOllamaConfig();
      res.json(config);
    } catch (err) {
      console.error("Update Ollama config error:", err);
      res.status(500).json({ message: "Ollama 설정 업데이트에 실패했습니다" });
    }
  });

  // Check Ollama connection
  app.get("/api/ollama/status", async (req, res) => {
    try {
      const status = await ollamaService.checkOllamaConnection();
      res.json(status);
    } catch (err) {
      console.error("Ollama status check error:", err);
      res.status(500).json({ connected: false, error: "연결 확인 실패" });
    }
  });

  // List Ollama models
  app.get("/api/ollama/models", async (req, res) => {
    try {
      const result = await ollamaService.listOllamaModels();
      res.json(result);
    } catch (err) {
      console.error("List Ollama models error:", err);
      res.status(500).json({ models: [], error: "모델 목록 조회 실패" });
    }
  });

  // Get recommended Ollama models for low-spec systems
  app.get("/api/ollama/recommended-models", async (req, res) => {
    res.json({ models: ollamaService.RECOMMENDED_OLLAMA_MODELS });
  });

  return httpServer;
}
