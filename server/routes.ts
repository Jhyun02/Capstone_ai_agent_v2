import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { api, insightInputSchema } from "@shared/routes";
import { z } from "zod";
import { db } from "./db";
import { eq, desc } from "drizzle-orm";
import multer from "multer";
import Papa from "papaparse";
import {
  datasets,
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
import { generateTextPrimary, generateTextSecondary, getOpenRouterModel, OPENROUTER_FREE_MODELS, getFallbackConfig, setFallbackConfig } from "./services/ai";
import * as duckdb from "./duckdb-service";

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
    const values = rows.slice(0, 200).map((row) => String(row[header] ?? ""));
    const type = inferColumnType(values);
    const nonEmpty = values.filter((v) => v.trim() !== "");

    let uniqueValues: string[] | undefined;
    if (type === "text" && nonEmpty.length >= 10) {
      const uniqueSet = new Set(nonEmpty.map((v) => v.trim()));
      if (uniqueSet.size <= 20) {
        uniqueValues = Array.from(uniqueSet).sort();
      }
    }

    return {
      name: header,
      type,
      nullable: values.some((v) => !v || v.trim() === ""),
      sampleValues: values.slice(0, 3).filter((v) => v.trim() !== ""),
      ...(uniqueValues ? { uniqueValues } : {}),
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
          const tableName = `dataset_${dataset.id}`;

          schema += `\n=== 데이터셋 정보 ===\n`;
          schema += `이름: ${dataset.name}\n`;
          schema += `테이블: ${tableName}\n`;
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
                    : "VARCHAR";
            schema += `| ${col.name} | ${sqlType} |\n`;
          }

          examples += `\n=== 올바른 쿼리 작성 예시 (참고용) ===\n`;
          examples += `Q: "${datasetName}의 전체 데이터 수"\n`;
          examples += `A: SELECT COUNT(*) FROM ${tableName}\n\n`;

          const textCol = columns.find(c => c.type === 'text')?.name;
          if (textCol) {
            examples += `Q: "${datasetName}에서 ${textCol} 컬럼에 '검색어'가 포함된 데이터"\n`;
            examples += `A: SELECT * FROM ${tableName} WHERE "${textCol}" ILIKE '%검색어%'\n\n`;
          }

          const numCol = columns.find(c => c.type === 'number')?.name;
          if (numCol) {
            examples += `Q: "${datasetName}의 ${numCol} 평균"\n`;
            examples += `A: SELECT AVG("${numCol}") FROM ${tableName}\n\n`;
          }

          const groupCol = columns.find(c => c.type === 'text' && c !== columns.find(cc => cc.name === textCol))?.name || textCol;
          if (numCol && groupCol) {
            examples += `Q: "${datasetName}에서 ${groupCol}별 ${numCol} 평균"\n`;
            examples += `A: SELECT "${groupCol}", AVG("${numCol}") AS "평균_${numCol}" FROM ${tableName} GROUP BY "${groupCol}"\n\n`;
          }

          schema += `\n[쿼리 작성 규칙]\n`;
          schema += `1. 테이블: ${tableName}\n`;
          schema += `2. 컬럼 접근: 큰따옴표로 감싸기 (예: "${columns[0]?.name || "컬럼"}")\n`;
          schema += `3. 숫자 연산은 그대로 사용 (CAST 불필요): AVG("${numCol || "금액"}")\n`;
          schema += `4. 컬럼명은 위 스키마에 있는 이름을 정확히 그대로 사용할 것. 절대 영어로 번역하거나 축약하지 말 것\n`;
          schema += `   사용 가능한 컬럼: ${columnNames.join(', ')}\n`;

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
    }
  } catch (err) {
    console.error("Error building dynamic schema:", err);
  }

  // 캐시 저장
  schemaCache.set(cacheKey, { schema, examples, columnNames, cachedAt: Date.now() });
  return { schema, examples, columnNames };
}

const ENHANCED_SCHEMA = `
=== 데이터베이스 스키마 (DuckDB) ===

사용자가 업로드한 데이터셋을 통해서만 질의가 가능합니다.
각 데이터셋은 dataset_N 이름의 테이블로 저장되어 있습니다.
`;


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
        provenanceInstruction = `\n- 답변 마지막에 "---출처---"를 적고 다음 정보를 한 줄로 요약: 데이터셋: ${provenance.datasetName}, 품질 점수: ${provenance.qualityScore}/100${provenance.warnings.length > 0 ? `, 주의: ${provenance.warnings.slice(0, 2).join("; ")}` : ""}`;
      }

      const summaryPrompt = `
사용자 질문: "${message}"
실행된 SQL: "${pipelineResult.generatedSql}"
결과 데이터: ${JSON.stringify(pipelineResult.queryResult.slice(0, 10))} ${pipelineResult.queryResult.length > 10 ? `(총 ${pipelineResult.queryResult.length}건 중 10건 표시)` : `(${pipelineResult.queryResult.length}건)`}

작업:
- 데이터를 기반으로 사용자 질문에 친절하게 한국어로 답변
- 숫자는 천 단위 구분자(,)만 적용하여 원본값 그대로 표시할 것 (COUNT: 10000 → "10,000건" / SUM: 825136460 → "825,136,460원" / AVG: 소수점은 반올림하여 정수로 표시) — 만·억 등 한국어 단위로 변환 절대 금지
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
        data: pipelineResult.queryResult,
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

      sendEvent("data", { rows: pipelineResult.queryResult, rowCount: pipelineResult.queryResult.length });

      const provenance = datasetId
        ? await qualityService.getProvenanceInfo(datasetId)
        : null;

      sendEvent("step", { step: "summarizing", label: "답변 생성 중..." });

      let provenanceInstruction = "";
      if (provenance && provenance.qualityScore >= 0) {
        provenanceInstruction = `\n- 답변 마지막에 "---출처---"를 적고 다음 정보를 한 줄로 요약: 데이터셋: ${provenance.datasetName}, 품질 점수: ${provenance.qualityScore}/100${provenance.warnings.length > 0 ? `, 주의: ${provenance.warnings.slice(0, 2).join("; ")}` : ""}`;
      }

      const summaryPrompt = `
사용자 질문: "${message}"
실행된 SQL: "${pipelineResult.generatedSql}"
결과 데이터: ${JSON.stringify(pipelineResult.queryResult.slice(0, 10))} ${pipelineResult.queryResult.length > 10 ? `(총 ${pipelineResult.queryResult.length}건 중 10건 표시)` : `(${pipelineResult.queryResult.length}건)`}

작업:
- 데이터를 기반으로 사용자 질문에 친절하게 한국어로 답변
- 숫자는 천 단위 구분자(,)만 적용하여 원본값 그대로 표시할 것 (COUNT: 10000 → "10,000건" / SUM: 825136460 → "825,136,460원" / AVG: 소수점은 반올림하여 정수로 표시) — 만·억 등 한국어 단위로 변환 절대 금지
- 데이터가 없으면 "조회된 데이터가 없습니다"라고 안내
- SQL이나 기술 용어 사용 금지, 결과만 자연스럽게 설명${provenanceInstruction}
`;

      let answer = "결과를 확인해 주세요.";
      try {
        answer = await generateTextPrimary({
          systemPrompt: "당신은 친절한 데이터 분석 어시스턴트입니다. 자연스럽고 간결한 한국어로 답변하세요.",
          userPrompt: summaryPrompt,
          temperature: 0.2,
          maxTokens: 512,
        });
      } catch {}

      sendEvent("done", {
        answer,
        mode: "sql_only",
        validation: pipelineResult.validation,
        provenance,
      });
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
        rows = await duckdb.executeQuery(
          `SELECT * FROM "dataset_${id}" LIMIT ${limit} OFFSET ${offset}`,
        );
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

  app.post("/api/datasets/:id/quality-recompute", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      await db.delete(datasetQualityMetrics).where(eq(datasetQualityMetrics.datasetId, id));
      await qualityService.computeQualityMetrics(id);
      res.json({ message: "ok" });
    } catch (err) {
      console.error("Quality recompute error:", err);
      res.status(500).json({ message: "Failed to recompute quality metrics" });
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

      const srcTable = `"dataset_${id}"`;
      const useSampling = ds.rowCount > 10000;
      const sampleCte = useSampling
        ? `WITH sampled AS (SELECT * FROM ${srcTable} USING SAMPLE 10000)`
        : `WITH sampled AS (SELECT * FROM ${srcTable})`;
      const tableName = "sampled";

      const selectParts: string[] = [`COUNT(*) AS total_count`];

      for (const col of columnInfo) {
        const q = `"${col.name}"`;
        const colAlias = col.name.replace(/[^a-zA-Z0-9_\uAC00-\uD7A3]/g, "_");

        selectParts.push(
          `SUM(CASE WHEN ${q} IS NULL OR CAST(${q} AS VARCHAR) = '' THEN 1 ELSE 0 END) AS "${colAlias}_null"`,
        );
        selectParts.push(
          `COUNT(DISTINCT ${q}) AS "${colAlias}_unique"`,
        );

        if (col.type === "number") {
          selectParts.push(
            `SUM(CASE WHEN TRY_CAST(${q} AS DOUBLE) IS NOT NULL THEN 1 ELSE 0 END) AS "${colAlias}_type_match"`,
          );
          selectParts.push(`MIN(TRY_CAST(${q} AS DOUBLE)) AS "${colAlias}_min"`);
          selectParts.push(`MAX(TRY_CAST(${q} AS DOUBLE)) AS "${colAlias}_max"`);
          selectParts.push(`AVG(TRY_CAST(${q} AS DOUBLE)) AS "${colAlias}_mean"`);
          selectParts.push(`STDDEV(TRY_CAST(${q} AS DOUBLE)) AS "${colAlias}_stddev"`);
        } else if (col.type === "date") {
          selectParts.push(
            `SUM(CASE WHEN TRY_CAST(${q} AS DATE) IS NOT NULL THEN 1 ELSE 0 END) AS "${colAlias}_type_match"`,
          );
          selectParts.push(`MIN(CAST(${q} AS VARCHAR)) AS "${colAlias}_min_date"`);
          selectParts.push(`MAX(CAST(${q} AS VARCHAR)) AS "${colAlias}_max_date"`);
        } else if (col.type === "boolean") {
          selectParts.push(
            `SUM(CASE WHEN LOWER(CAST(${q} AS VARCHAR)) IN ('true','false','yes','no','1','0','y','n','예','아니오') THEN 1 ELSE 0 END) AS "${colAlias}_type_match"`,
          );
        } else {
          selectParts.push(`MIN(LENGTH(CAST(${q} AS VARCHAR))) AS "${colAlias}_min_len"`);
          selectParts.push(`MAX(LENGTH(CAST(${q} AS VARCHAR))) AS "${colAlias}_max_len"`);
        }
      }

      const mainQuery = `${sampleCte} SELECT ${selectParts.join(", ")} FROM ${tableName}`;
      const mainRows = await duckdb.executeQuery(mainQuery);
      const stats = mainRows[0] as Record<string, any>;
      const totalCount = Number(stats.total_count);

      const textTopValues: Record<string, { value: string; count: number }[]> = {};
      const textCols = columnInfo.filter((c) => c.type === "text");
      for (const col of textCols) {
        const q = `"${col.name}"`;
        const topQuery = `${sampleCte} SELECT CAST(${q} AS VARCHAR) AS value, COUNT(*) AS cnt FROM ${tableName} WHERE ${q} IS NOT NULL AND CAST(${q} AS VARCHAR) != '' GROUP BY ${q} ORDER BY cnt DESC LIMIT 5`;
        const topRows = await duckdb.executeQuery(topQuery);
        textTopValues[col.name] = topRows.map((r: any) => ({
          value: String(r.value),
          count: Number(r.cnt),
        }));
      }

      const outlierCounts: Record<string, number> = {};
      const numCols = columnInfo.filter((c) => c.type === "number");
      for (const col of numCols) {
        const colAlias = col.name.replace(/[^a-zA-Z0-9_\uAC00-\uD7A3]/g, "_");
        const mean = Number(stats[`${colAlias}_mean`]);
        const stddev = Number(stats[`${colAlias}_stddev`]);
        if (!isNaN(mean) && !isNaN(stddev) && stddev > 0) {
          const q = `"${col.name}"`;
          const outlierQuery = `${sampleCte} SELECT COUNT(*) AS cnt FROM ${tableName} WHERE TRY_CAST(${q} AS DOUBLE) IS NOT NULL AND ABS(TRY_CAST(${q} AS DOUBLE) - ${mean}) > 3 * ${stddev}`;
          const outlierRows = await duckdb.executeQuery(outlierQuery);
          outlierCounts[col.name] = Number(outlierRows[0]?.cnt ?? 0);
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

      // Create dataset record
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
        await duckdb.createTableFromCSV(newDataset.id, csvContent, columnInfo);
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

  // AI 인사이트 생성 (3단계 병렬 처리)
  app.post("/api/insight", async (req, res) => {
    try {
      const { systemPrompt, userPrompt } = insightInputSchema.parse(req.body);

      const supplementarySystemPrompt =
        "너는 데이터 분석 보조자다. 아래 분석에서 놓친 관점 3가지 이내를 간결하게 제시해라.";

      // 1단계: 모델A(주 분석) + 모델B(보완 관점) 병렬 실행
      const [modelAResult, modelBResult] = await Promise.all([
        generateTextPrimary({
          systemPrompt,
          userPrompt,
          temperature: 0.2,
          maxTokens: 900,
        }),
        (async (): Promise<string | null> => {
          try {
            return await generateTextSecondary({
              systemPrompt: supplementarySystemPrompt,
              userPrompt,
              temperature: 0.3,
              maxTokens: 180,
            });
          } catch {
            return null;
          }
        })(),
      ]);

      // 2단계: 모델B 결과가 있으면 모델C(통합)로 병합
      if (modelBResult) {
        try {
          const integrationPrompt = `[주 분석]\n${modelAResult}\n\n[보완 관점]\n${modelBResult}\n\n위 두 분석을 통합하라. 구조: [사용된 주요 컬럼] / [핵심 관찰] / [결론 및 시사점] / [주의 사항]. 보완 관점 중 가치 있는 것만 포함할 것.`;
          const integrated = await generateTextPrimary({
            systemPrompt,
            userPrompt: integrationPrompt,
            temperature: 0.2,
            maxTokens: 1100,
          });
          return res.json({ insight: integrated });
        } catch {
          // 통합 실패 → 모델A 단독 결과 사용
        }
      }

      res.json({ insight: modelAResult });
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

      // Get dataset info
      const [dataset] = await db
        .select()
        .from(datasets)
        .where(eq(datasets.id, id))
        .limit(1);

      if (!dataset) {
        console.log(`[Delete] Dataset ID ${id} not found`);
        return res.status(404).json({ message: "Dataset not found" });
      }

      // DuckDB 테이블 삭제
      if (dataset.dataType === "structured") {
        await duckdb.dropTable(id).catch(err =>
          console.error(`[Delete] DuckDB 테이블 삭제 실패:`, err),
        );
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

  // 폴백 LLM 설정
  app.get("/api/fallback/config", (req, res) => {
    res.json(getFallbackConfig());
  });

  app.put("/api/fallback/config", (req, res) => {
    const { type, localModel, externalModel } = req.body;
    setFallbackConfig({ type, localModel, externalModel });
    res.json(getFallbackConfig());
  });

  app.get("/api/fallback/external-models", (req, res) => {
    res.json({ models: OPENROUTER_FREE_MODELS });
  });

  return httpServer;
}
