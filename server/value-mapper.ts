// 컬럼명(소문자) → 값 매핑 테이블
const COLUMN_VALUE_MAPS: Record<string, Record<string, string>> = {
  education: {
    primary: "초등",
    secondary: "중등",
    tertiary: "대학",
    unknown: "미상",
  },
  marital: {
    married: "기혼",
    single: "미혼",
    divorced: "이혼",
    unknown: "미상",
  },
  job: {
    admin: "행정직",
    "blue-collar": "생산직",
    entrepreneur: "기업가",
    housemaid: "가사도우미",
    management: "관리직",
    retired: "은퇴",
    "self-employed": "자영업",
    services: "서비스직",
    student: "학생",
    technician: "기술직",
    unemployed: "실업자",
    unknown: "미상",
  },
  housing: { yes: "있음", no: "없음" },
  loan: { yes: "있음", no: "없음" },
  default: { yes: "연체", no: "정상" },
  contact: {
    cellular: "휴대폰",
    telephone: "유선전화",
    unknown: "미상",
  },
  poutcome: {
    success: "성공",
    failure: "실패",
    other: "기타",
    unknown: "미상",
  },
  month: {
    jan: "1월", feb: "2월", mar: "3월", apr: "4월",
    may: "5월", jun: "6월", jul: "7월", aug: "8월",
    sep: "9월", oct: "10월", nov: "11월", dec: "12월",
  },
  y: { yes: "가입", no: "미가입" },
};

export function mapValue(column: string, value: unknown): unknown {
  if (typeof value !== "string" || value === "") return value;
  const map = COLUMN_VALUE_MAPS[column.toLowerCase()];
  return map?.[value.toLowerCase()] ?? value;
}

export function applyMappings(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  if (rows.length === 0) return rows;
  return rows.map((row) => {
    const result: Record<string, unknown> = {};
    for (const [col, val] of Object.entries(row)) {
      result[col] = mapValue(col, val);
    }
    return result;
  });
}
