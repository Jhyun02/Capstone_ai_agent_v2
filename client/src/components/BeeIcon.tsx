interface BeeIconProps {
  className?: string;
  size?: number;
}

export function BeeIcon({ className, size = 24 }: BeeIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
    >
      {/* 날개 */}
      <ellipse cx="20" cy="22" rx="10" ry="7" fill="#a5d8ff" opacity="0.7" transform="rotate(-20 20 22)" />
      <ellipse cx="44" cy="22" rx="10" ry="7" fill="#a5d8ff" opacity="0.7" transform="rotate(20 44 22)" />

      {/* 몸통 */}
      <ellipse cx="32" cy="36" rx="16" ry="18" fill="#fbbf24" />

      {/* 줄무늬 */}
      <rect x="16" y="30" width="32" height="4" rx="2" fill="#92400e" />
      <rect x="18" y="40" width="28" height="4" rx="2" fill="#92400e" />

      {/* 얼굴 */}
      <circle cx="26" cy="28" r="2.5" fill="#1e293b" />
      <circle cx="38" cy="28" r="2.5" fill="#1e293b" />
      <path d="M28 34 Q32 38 36 34" stroke="#92400e" strokeWidth="2" fill="none" strokeLinecap="round" />

      {/* 더듬이 */}
      <path d="M26 18 Q24 10 20 8" stroke="#92400e" strokeWidth="2" fill="none" strokeLinecap="round" />
      <path d="M38 18 Q40 10 44 8" stroke="#92400e" strokeWidth="2" fill="none" strokeLinecap="round" />
      <circle cx="20" cy="8" r="2.5" fill="#fbbf24" />
      <circle cx="44" cy="8" r="2.5" fill="#fbbf24" />

      {/* 침 (아래쪽 포인트) */}
      <path d="M32 54 L30 58 L32 60 L34 58 Z" fill="#92400e" />
    </svg>
  );
}
