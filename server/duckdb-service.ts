import { DuckDBInstance } from "@duckdb/node-api";
import path from "path";
import fs from "fs";
import { db } from "./db";
import { sql, eq } from "drizzle-orm";
import { datasets, structuredData, type ColumnInfo } from "@shared/schema";

const DB_PATH = path.join(process.cwd(), "data", "analytics.duckdb");

let instance: InstanceType<typeof DuckDBInstance> | null = null;

export async function getConnection() {
  if (!instance) {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    instance = await DuckDBInstance.create(DB_PATH);
  }
  return instance.connect();
}

function resultToRows(result: any): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let ci = 0; ci < result.chunkCount; ci++) {
    const chunk = result.getChunk(ci);
    for (let r = 0; r < chunk.rowCount; r++) {
      const row: Record<string, unknown> = {};
      for (let c = 0; c < chunk.columnCount; c++) {
        let val = chunk.getColumnVector(c).getItem(r);
        if (typeof val === "bigint") val = Number(val);
        row[result.columnName(c)] = val;
      }
      rows.push(row);
    }
  }
  return rows;
}

export async function executeQuery(sqlQuery: string): Promise<Record<string, unknown>[]> {
  const conn = await getConnection();
  const result = await conn.run(sqlQuery);
  return resultToRows(result);
}

export async function createTableFromCSV(
  datasetId: number,
  csvContent: string,
  columns: ColumnInfo[],
): Promise<void> {
  const tmpPath = path.join(process.cwd(), "data", `_tmp_upload_${datasetId}.csv`);
  fs.writeFileSync(tmpPath, csvContent, "utf-8");

  const tableName = `dataset_${datasetId}`;
  const conn = await getConnection();

  try {
    await conn.run(`DROP TABLE IF EXISTS "${tableName}"`);
    await conn.run(
      `CREATE TABLE "${tableName}" AS SELECT * FROM read_csv_auto('${tmpPath.replace(/'/g, "''")}')`,
    );

    const descResult = await conn.run(`DESCRIBE "${tableName}"`);
    const duckCols = resultToRows(descResult).map((r) => String(r.column_name));
    console.log(`[DuckDB] 테이블 ${tableName} 생성 완료 (${duckCols.length}개 컬럼, 컬럼: ${duckCols.join(", ")})`);
  } finally {
    try { fs.unlinkSync(tmpPath); } catch {}
  }
}

export async function dropTable(datasetId: number): Promise<void> {
  const conn = await getConnection();
  await conn.run(`DROP TABLE IF EXISTS "dataset_${datasetId}"`);
  console.log(`[DuckDB] 테이블 dataset_${datasetId} 삭제`);
}

export async function tableExists(datasetId: number): Promise<boolean> {
  const conn = await getConnection();
  const result = await conn.run(
    `SELECT COUNT(*) AS cnt FROM information_schema.tables WHERE table_name = 'dataset_${datasetId}'`,
  );
  const rows = resultToRows(result);
  return rows.length > 0 && Number(rows[0].cnt) > 0;
}

export async function getTableColumns(datasetId: number): Promise<{ name: string; type: string }[]> {
  const conn = await getConnection();
  const result = await conn.run(`DESCRIBE "dataset_${datasetId}"`);
  return resultToRows(result).map((r) => ({
    name: String(r.column_name),
    type: String(r.column_type),
  }));
}

export async function getRowCount(datasetId: number): Promise<number> {
  const rows = await executeQuery(`SELECT COUNT(*) AS cnt FROM "dataset_${datasetId}"`);
  return Number(rows[0]?.cnt ?? 0);
}

export async function migrateFromPostgres(): Promise<void> {
  const allDatasets = await db
    .select()
    .from(datasets)
    .where(eq(datasets.dataType, "structured"));

  for (const ds of allDatasets) {
    if (await tableExists(ds.id)) continue;

    console.log(`[DuckDB] 마이그레이션 시작: 데이터셋 ${ds.id} (${ds.name})`);

    const pgRows = await db
      .select()
      .from(structuredData)
      .where(eq(structuredData.datasetId, ds.id))
      .orderBy(structuredData.rowIndex);

    if (pgRows.length === 0) {
      console.log(`[DuckDB] 데이터셋 ${ds.id} — PostgreSQL에 데이터 없음, 건너뜀`);
      continue;
    }

    const columnInfo: ColumnInfo[] = ds.columnInfo ? JSON.parse(ds.columnInfo) : [];
    const headers = columnInfo.length > 0
      ? columnInfo.map((c) => c.name)
      : Object.keys(pgRows[0].data as Record<string, unknown>);

    const csvLines = [headers.join(",")];
    for (const row of pgRows) {
      const data = row.data as Record<string, unknown>;
      const values = headers.map((h) => {
        const v = data[h];
        if (v == null) return "";
        const s = String(v);
        if (s.includes(",") || s.includes('"') || s.includes("\n")) {
          return `"${s.replace(/"/g, '""')}"`;
        }
        return s;
      });
      csvLines.push(values.join(","));
    }

    const csvContent = csvLines.join("\n");
    await createTableFromCSV(ds.id, csvContent, columnInfo);
    console.log(`[DuckDB] 마이그레이션 완료: 데이터셋 ${ds.id} (${pgRows.length}행)`);
  }
}
