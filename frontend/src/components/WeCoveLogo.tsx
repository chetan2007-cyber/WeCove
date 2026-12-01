import React, { useId } from 'react';

interface WeCoveLogoProps {
  className?: string;
}

export const WeCoveLogo: React.FC<WeCoveLogoProps> = ({ className = 'h-7 w-auto' }) => {
  const uid = useId().replace(/:/g, '');
  const leafId = `wc-leaf-${uid}`;
  const leftId = `wc-left-${uid}`;
  const midId = `wc-mid-${uid}`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="2 2 71 40"
      className={className}
      role="img"
      aria-label="WeCove.in Logo"
    >
      <defs>
        <linearGradient id={leafId} x1="46" y1="20" x2="73" y2="2" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4CA2E4" />
          <stop offset="100%" stopColor="#6CBAF0" />
        </linearGradient>
        <linearGradient id={leftId} x1="2" y1="0" x2="32" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#194C8A" />
          <stop offset="100%" stopColor="#091B38" />
        </linearGradient>
        <linearGradient id={midId} x1="25" y1="0" x2="55" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#3A8AD0" />
          <stop offset="100%" stopColor="#14529A" />
        </linearGradient>
      </defs>
      <path
        d="M 44.2 15.6 C 47.2 7.6, 54.2 3.5, 64.5 3.5 C 69.5 3.5, 71.8 5.2, 70.4 8.6 C 69.1 11.6, 66.7 15.6, 64.1 17.6 C 62.3 18.6, 49.5 18.6, 44.2 15.6 Z"
        fill={`url(#${leafId})`}
      />
      <g transform="translate(16.8, 21.8) rotate(-8) skewX(23.268)">
        <rect x="-8.2" y="-19.5" width="16.4" height="39" rx="6.6" fill={`url(#${leftId})`} />
      </g>
      <g transform="translate(39.8, 21.8) rotate(-8) skewX(23.268)">
        <rect x="-8.2" y="-19.5" width="16.4" height="39" rx="6.6" fill={`url(#${midId})`} />
      </g>
    </svg>
  );
};
