import React from 'react';

const ICON_SIZE_CLASSES = {
  sm: 'w-8 h-8',
  md: 'w-9 h-9',
  lg: 'w-10 h-10',
};

/**
 * Clean transparent SkillSync AI gradient S logo mark.
 */
export const BrandLogoMark = ({ size = 'md', className = '' }) => {
  const sizeClass = ICON_SIZE_CLASSES[size] || ICON_SIZE_CLASSES.md;
  return (
    <div
      className={`${sizeClass} rounded-xl flex items-center justify-center shrink-0 overflow-hidden group-hover:scale-105 transition-transform ${className}`.trim()}
    >
      <img
        src="/logo.png"
        alt="SkillSync AI"
        className="w-full h-full object-contain select-none"
      />
    </div>
  );
};

/**
 * Shared SkillSync AI logo + wordmark lockup preserving existing sizing and typography.
 */
export const BrandLogo = ({
  size = 'md',
  showWordmark = true,
  wordmarkClassName = 'font-bold text-base text-slate-900 dark:text-white tracking-tight',
}) => (
  <>
    <BrandLogoMark size={size} />
    {showWordmark && <span className={wordmarkClassName}>SkillSync AI</span>}
  </>
);

export default BrandLogo;
