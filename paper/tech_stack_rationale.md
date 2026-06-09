# 기술 스택 선택 근거

> 발표/면접에서 "왜 이 기술을 썼나요?" 질문 대비용 정리

## 설계 핵심 원칙

**풀스택 TypeScript 단일 언어 통일** — `shared/schema.ts`에서 정의한 타입이 서버 라우트와 React 컴포넌트에서 그대로 사용됨. 프론트-백 간 타입 불일치 버그를 원천 차단.

---

## 개별 기술 선택 근거

### TypeScript (JavaScript 대신)

- 프론트·서버·스키마가 하나의 타입을 공유 (`shared/schema.ts` → `server/routes.ts` → `client/src/`)
- 예: `Dataset` 타입을 한 번 정의하면 API 응답, DB 쿼리, UI 렌더링에서 동일하게 사용
- 컴파일 시점에 타입 오류를 잡아 런타임 버그 감소

### Express (NestJS, Fastify 대신)

- REST API 10여 개 수준의 소규모 프로젝트에 무거운 프레임워크 불필요
- 미들웨어 구조가 단순하여 학습 비용 낮음
- Vite 개발 서버와 쉽게 통합 가능 (하나의 포트에서 API + 프론트 동시 서빙)

### tsx (ts-node 대신)

- esbuild 기반으로 TypeScript 변환 속도가 빠름
- `--watch` 모드로 코드 수정 시 서버 자동 재시작 → 개발 생산성 향상
- 별도 `tsconfig` 빌드 설정 없이 `.ts` 파일 즉시 실행 가능

### Drizzle ORM (Sequelize, TypeORM 대신)

- 스키마 정의가 TypeScript 코드 그 자체 (별도 설정 파일, 데코레이터 불필요)
- `drizzle-zod` 연동으로 DB 스키마 → API 입력 검증 스키마를 자동 생성
- SQL에 가까운 쿼리 빌더 → 생성되는 SQL을 예측하기 쉬움

### DuckDB (PostgreSQL JSONB 대신 — 분석 엔진)

- **마이그레이션 동기**: 초기에 CSV 데이터를 PostgreSQL JSONB로 저장했으나 세 가지 문제 발생
  1. LLM이 `jsonb_array_elements`, `->>` 등 복잡한 JSONB 문법을 자주 틀림
  2. JSONB 파싱 오버헤드로 집계 쿼리 성능 저하
  3. 프롬프트에 JSONB 접근 방식을 설명해야 해서 토큰 낭비
- **해결**: DuckDB는 네이티브 컬럼형 저장 → 일반 SQL(`SELECT "컬럼명" FROM dataset_9`)로 분석 가능
- LLM이 생성해야 하는 SQL이 단순해져 정확도 향상

### PostgreSQL (DuckDB와 병행 — 메타데이터 저장소)

- DuckDB는 임베디드 분석 엔진이라 트랜잭션 기반 메타데이터 관리에 적합하지 않음
- 역할 분리: PostgreSQL = 메타데이터(데이터셋 목록, 컬럼 스키마, DCAT 품질 메트릭, 사용자)
- 각 DB의 강점을 활용하는 이중 DB 구조

### React + Vite (Next.js 대신)

- SSR이 필요 없는 SPA 구조 (채팅 인터페이스는 클라이언트 렌더링이 자연스러움)
- Express가 이미 API 서버 역할을 하고 있어 Next.js를 쓰면 서버가 이중으로 됨
- Vite는 HMR(Hot Module Replacement)이 빨라 개발 시 즉시 반영

### TanStack Query (Redux, Zustand 대신)

- 이 프로젝트의 상태는 대부분 서버 데이터 (데이터셋 목록, Ollama 상태 등)
- `staleTime: Infinity`로 캐시하고 업로드/삭제 시에만 명시적 무효화 → 불필요한 API 호출 최소화
- 클라이언트 전용 상태(대화 이력, 설정)는 localStorage로 충분

### Radix UI + shadcn/ui (Material UI, Ant Design 대신)

- Headless UI(Radix)에 필요한 스타일만 얹는 구조 → 번들 크기 작음
- shadcn/ui는 코드를 직접 복사하는 방식이라 커스터마이징 자유도 높음
- Tailwind CSS와 자연스럽게 통합

---

## 이중 DB 구조 요약

```
┌──────────────┐     ┌──────────────┐
│   DuckDB     │     │  PostgreSQL  │
│  (분석 엔진)  │     │ (메타데이터)  │
├──────────────┤     ├──────────────┤
│ dataset_{id} │     │ datasets     │
│ 네이티브 컬럼 │     │ quality_metrics│
│ SQL 쿼리 실행 │     │ users        │
└──────────────┘     └──────────────┘
```

---

## 핵심 함수 레퍼런스

> presentation.html 슬라이드에 등장하는 함수들. "이 함수가 뭘 하나요?" 질문 대비.

### 1. SQL 생성 파이프라인 (`server/sql-pipeline.ts`)

전체 흐름: `executeSqlPipeline()` 하나가 아래 단계를 순서대로 실행함.

#### `executeSqlPipeline(params)` — 파이프라인 메인 함수 (L294)
- 입력: 사용자 질문, 데이터셋 ID, 스키마, 컬럼 목록
- **1단계**: LLM으로 SQL 생성 → `cleanSql()`로 정리
- **2단계**: `validateGeneratedSql()`로 사전 검증
- **3단계**: 검증 실패 시 `classifyFromValidation()` → `fixSqlWithLLM()`으로 복구 시도
- **4단계**: DuckDB에서 실행, 실패 시 `classifySqlError()` → `fixSqlWithLLM()`으로 자동 수정 (최대 1회)
- 출력: 최종 SQL, 쿼리 결과, 검증 결과, `PipelineLog`

#### `cleanSql(rawSql)` — SQL 정규화 (L64)
- LLM 응답에서 마크다운 코드블록(` ```sql `)을 제거
- 불필요한 설명 텍스트("Notes:", "I ", "This " 등)를 잘라냄
- SELECT 문만 추출, 세미콜론 제거
- `COUNT("*")` → `COUNT(*)` 같은 잘못된 인용 수정

#### `validateGeneratedSql(sql, columnNames, datasetId)` — 3단계 사전 검증 (L79)
1. **구문 검증**: SELECT로 시작하는지, INSERT/DROP 등 위험 키워드가 없는지
2. **테이블 검증**: `dataset_{id}` 테이블을 참조하는지
3. **스키마 검증**: SQL에 사용된 컬럼명이 실제 데이터셋 컬럼 목록에 존재하는지
- 모든 검증 항목을 배열로 반환 → 프론트에서 배지로 표시됨

#### `classifySqlError(errorMessage, sql, columnNames)` — 오류 유형 분류 (L154)
- DuckDB 실행 에러 메시지를 3가지로 분류:
  - `SCHEMA_MISMATCH`: "column does not exist", "table does not exist" 등
  - `SYNTAX_ERROR`: "syntax error", "parser error"
  - `UNKNOWN`: 위에 해당 안 되는 경우
- 분류 결과에 따라 `fixSqlWithLLM()`이 **다른 프롬프트**를 사용

#### `fixSqlWithLLM(originalSql, error, ...)` — LLM 자동 수정 (L270)
- 오류 유형에 맞는 힌트를 포함한 프롬프트 생성 (`buildErrorSpecificPrompt`)
  - SCHEMA_MISMATCH → "사용 가능한 컬럼: [목록], 한글 컬럼명을 영어로 번역하지 마세요!"
  - SYNTAX_ERROR → "DuckDB 문법을 정확히 따르세요"
  - UNKNOWN → "에러 메시지를 참고하여 수정하세요"
- 수정된 SQL 반환, 실패 시 원본 SQL 그대로 반환

#### `PipelineLog` — 파이프라인 추적 로그 (L22)
```typescript
{
  primaryLlm: "ollama" | "openrouter",  // 어떤 모델이 1차 생성했는지
  primarySql: string,                    // 최초 생성된 SQL
  primaryLatencyMs: number,              // 1차 생성 소요 시간
  schemaValidation: { passed, failedItems },  // 사전 검증 결과
  errorClassification?: SqlErrorType,    // 오류 유형 (있을 경우)
  fallbackUsed: boolean,                 // 폴백 모델 사용 여부
  selfCorrectionAttempts: number,        // 자동 수정 시도 횟수
  selfCorrectionHistory: [...],          // 수정 이력 (attempt별 에러+수정SQL+소요시간)
  finalSql: string,                      // 최종 실행된 SQL
  success: boolean,                      // 최종 성공 여부
  totalLatencyMs: number,                // 전체 소요 시간
}
```

### 2. 스키마 구성 (`server/routes.ts`)

#### `buildDynamicSchema(targetDatasetId?)` — 동적 스키마 생성 (L101)
- 데이터셋 ID를 받아 LLM에게 전달할 스키마 문자열을 구성
- PostgreSQL `datasets` 테이블에서 메타데이터(컬럼명, 타입) 조회
- 스키마 + 쿼리 예시(텍스트 검색, 숫자 집계, GROUP BY 등)를 자동 생성
- DCAT 품질 컨텍스트도 포함 (결측률 높은 컬럼 경고 등)
- **TTL 1분 캐시**: 동일 데이터셋 반복 질문 시 DB 조회 생략

### 3. AI 인사이트 (`server/routes.ts` L943, `client/src/lib/insight.ts`)

#### `/api/insight` 엔드포인트 — 3단계 병렬 인사이트 (L943)
1. **모델 A (주 분석)** + **모델 B (보완 관점)** — `Promise.all()`로 병렬 실행
   - 모델 A: 메인 분석 (패턴 도출 + 결론), temperature 0.2
   - 모델 B: 놓친 관점 3가지 이내, temperature 0.3
2. **모델 C (통합)**: A+B 결과를 합쳐 최종 인사이트 생성
   - 출력 구조: [사용된 주요 컬럼] → [핵심 관찰] → [결론 및 시사점] → [주의 사항]
   - 모델 B 실패 시 → 모델 A 결과만 반환 (graceful degradation)

#### `scanColumnsInSql(sql, columnNames)` — 컬럼 추출 (insight.ts L211)
- 대화 이력의 SQL들에서 실제 사용된 컬럼명을 추출
- 단어 경계(`\b`) + DuckDB 큰따옴표 케이스 둘 다 검사
- 추출된 컬럼의 사용 빈도를 카운트 → 자주 분석된 컬럼 중심으로 인사이트 생성

### 4. DuckDB 서비스 (`server/duckdb-service.ts`)

#### `createTableFromCSV(datasetId, csvContent, columnInfo)` — 테이블 생성
- CSV 문자열을 받아 DuckDB에 `dataset_{id}` 테이블로 생성
- `columnInfo`의 타입 정보를 바탕으로 네이티브 컬럼 타입 적용 (VARCHAR/DOUBLE/BOOLEAN/TIMESTAMP)

#### `migrateFromPostgres()` — 자동 마이그레이션 (서버 시작 시 실행)
- PostgreSQL `structured_data` 테이블의 JSONB 데이터를 DuckDB로 이전
- DuckDB에 해당 테이블이 이미 있으면 건너뜀
- JSONB → CSV 변환 → `createTableFromCSV()` 호출

### 5. 보안 및 안전장치

| 장치 | 구현 위치 | 동작 |
|------|-----------|------|
| SELECT만 허용 | `validateGeneratedSql()` | INSERT/DROP 등 8개 위험 키워드 정규식 차단 |
| 테이블 격리 | DuckDB `dataset_{id}` | 각 데이터셋이 독립 테이블 → 교차 접근 불가 |
| 파일 크기 제한 | multer 설정 | 업로드 최대 500MB |
| API 키 보호 | `server/sql-pipeline.ts` | OpenRouter 키는 서버에서만 사용, 클라이언트에 노출 안 됨 |
| 스키마 캐시 TTL | `buildDynamicSchema()` | 1분 후 만료 → 메모리 누수 방지 |

### 6. LLM 호출 구조 (`server/sql-pipeline.ts`, `server/services/ai.ts`)

#### Dual-LLM 전략
```
사용자 질문
    │
    ▼
Ollama (로컬, Mistral) ──── 1차 시도
    │
    ├── 성공 → 결과 반환
    │
    └── 실패 → OpenRouter (클라우드, Nemotron 120B) ──── 폴백
                │
                └── 결과 반환
```
- `getPrimaryLlm()`: 항상 "ollama" 반환 → 로컬 우선
- `callLlm(llm, prompt, systemPrompt)`: ollama/openrouter 분기 처리
- `getFallbackConfig()`: 폴백 전략 결정 (로컬 다른 모델 or OpenRouter)

### 7. 프론트엔드 컴포넌트 (`client/src/`)

| 컴포넌트 | 파일 | 하는 일 |
|----------|------|---------|
| `Home.tsx` | pages/ | 대화 목록 관리, localStorage 저장/복원 (최대 20개 대화, 각 80메시지) |
| `ChatInput.tsx` | components/ | 질문 입력 + 데이터셋 선택 드롭다운 |
| `SqlBlock.tsx` | components/ | 생성된 SQL 표시 + 검증 결과 배지 (구문/테이블/스키마/실행) |
| `DataTable.tsx` | components/ | 쿼리 결과를 테이블로 렌더링 |
| `DataChart.tsx` | components/ | Recharts 기반 자동 차트 (데이터 형태에 따라 Bar/Line/Pie 선택) |
| `InsightOverlay.tsx` | components/ | AI 인사이트 오버레이 패널 |
| `DatabasePage.tsx` | components/ | 데이터셋 업로드/삭제/미리보기 관리 |
| `SettingsPage.tsx` | components/ | AI 모델, temperature, Ollama 연결 설정 |
| `use-chat.ts` | hooks/ | `/api/sql-chat` 호출 mutation 훅 (TanStack Query) |
| `insight.ts` | lib/ | `scanColumnsInSql()` + 인사이트 프롬프트 구성 로직 |

---

## 질문 대응 예시

**Q: 왜 풀스택을 TypeScript로 통일했나요?**
> 프론트-서버-스키마 간 타입을 공유하기 위해서입니다. `shared/schema.ts`에서 DB 테이블과 API 스키마를 한 번 정의하면 서버와 클라이언트 양쪽에서 동일한 타입을 사용할 수 있어 데이터 구조 불일치로 인한 버그를 원천 차단합니다.

**Q: DuckDB는 생소한데 왜 썼나요?**
> 처음에는 PostgreSQL JSONB로 CSV 데이터를 저장했는데, LLM이 JSONB 문법을 자주 틀려서 SQL 생성 정확도가 낮았습니다. DuckDB로 마이그레이션하니 일반 SQL로 분석할 수 있어 LLM의 SQL 생성 정확도가 크게 올랐습니다. PostgreSQL은 메타데이터 관리 용도로 유지하고 있습니다.

**Q: 왜 Next.js를 안 쓰고 Express + React로 분리했나요?**
> 채팅 인터페이스라 SSR이 필요 없는 SPA 구조이고, Express가 이미 API와 AI 파이프라인을 처리하고 있어서 Next.js를 도입하면 서버가 이중으로 됩니다. 하나의 Express 서버에서 API와 프론트를 동시에 서빙하는 것이 더 단순한 구조입니다.

**Q: LLM이 SQL을 틀리게 생성하면 어떻게 처리하나요?**
> 3단계 사전 검증(`validateGeneratedSql`)으로 구문, 테이블, 컬럼명을 먼저 체크합니다. 검증 실패 시 오류 유형을 SCHEMA_MISMATCH, SYNTAX_ERROR, UNKNOWN으로 분류(`classifySqlError`)한 뒤, 유형별 맞춤 힌트를 포함한 프롬프트로 LLM에게 수정을 요청합니다(`fixSqlWithLLM`). DuckDB 실행 에러가 나도 동일한 방식으로 최대 1회 자동 수정을 시도합니다.

**Q: 인사이트 생성은 어떻게 동작하나요?**
> 대화 이력에서 자주 분석된 컬럼을 `scanColumnsInSql()`로 추출하고, 3개 모델을 병렬로 돌립니다. 모델A가 주 분석, 모델B가 놓친 관점을 제시하고, 모델C가 둘을 통합해서 최종 인사이트를 만듭니다. 모델B가 실패하면 모델A 결과만 반환하는 방식으로 안정성을 확보합니다.

**Q: `buildDynamicSchema()`는 뭔가요?**
> LLM에게 전달할 프롬프트의 핵심 부분입니다. 사용자가 선택한 데이터셋의 컬럼 이름, 타입, 쿼리 예시를 자동으로 구성해서 LLM이 정확한 SQL을 생성할 수 있도록 문맥을 만들어줍니다. TTL 1분 캐시가 적용되어 반복 질문 시 DB 조회를 건너뜁니다.
