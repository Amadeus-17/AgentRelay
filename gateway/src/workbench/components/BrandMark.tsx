import React from 'react';

interface BrandMarkProps {
  size?: number;
}

export const BrandMark: React.FC<BrandMarkProps> = ({ size = 28 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 1024 1024"
    fill="none"
    aria-hidden="true"
    className="wb-brand-mark"
  >
    <defs>
      <linearGradient id="wb-ar-bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#161A24" />
        <stop offset="1" stopColor="#0B0B0E" />
      </linearGradient>
      <radialGradient id="wb-ar-glow" cx="0.62" cy="0.38" r="0.6">
        <stop offset="0" stopColor="#5B6CFA" stopOpacity="0.35" />
        <stop offset="1" stopColor="#5B6CFA" stopOpacity="0" />
      </radialGradient>
      <linearGradient id="wb-ar-back" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#B4A9F5" />
        <stop offset="1" stopColor="#7C5CFF" />
      </linearGradient>
      <linearGradient id="wb-ar-front" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#7DB3FF" />
        <stop offset="1" stopColor="#5B6CFA" />
      </linearGradient>
    </defs>
    <rect width="1024" height="1024" rx="232" fill="url(#wb-ar-bg)" />
    <rect width="1024" height="1024" rx="232" fill="url(#wb-ar-glow)" />
    <rect
      x="12"
      y="12"
      width="1000"
      height="1000"
      rx="220"
      stroke="#FFFFFF"
      strokeOpacity="0.09"
      strokeWidth="16"
    />
    <path
      d="M300 300 L512 512 L300 724"
      stroke="url(#wb-ar-back)"
      strokeWidth="112"
      strokeLinecap="round"
      strokeLinejoin="round"
      opacity="0.94"
    />
    <path
      d="M512 300 L724 512 L512 724"
      stroke="url(#wb-ar-front)"
      strokeWidth="112"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);
