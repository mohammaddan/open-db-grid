import React, { useId } from 'react'

interface OpenDBGridLogoProps {
  size?: number
  className?: string
  glow?: boolean
}

/**
 * OpenDBGrid logo glyph: a database cylinder whose face is a data grid, with
 * one selected cell. Source of truth: resources/icon.svg (app icon) and
 * src/renderer/src/assets/logo.svg (this glyph, also the favicon).
 */
export const OpenDBGridLogo: React.FC<OpenDBGridLogoProps> = ({
  size = 16,
  className = '',
  glow = true
}) => {
  // unique ids so several logos on one page don't share gradients/masks
  const uid = useId().replace(/:/g, '')
  const id = (name: string): string => `odg-${uid}-${name}`
  return (
    <svg
      width={size}
      height={size}
      viewBox="99 102 314 314"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      style={{
        display: 'inline-block',
        verticalAlign: 'middle',
        filter: glow ? 'drop-shadow(0 0 4px rgba(6, 182, 212, 0.45))' : undefined
      }}
    >
      <defs>
      <linearGradient id={id('body')} x1="116" y1="0" x2="396" y2="0" gradientUnits="userSpaceOnUse">
      <stop offset="0" stopColor="#0e7490"/>
      <stop offset="0.35" stopColor="#22d3ee"/>
      <stop offset="0.6" stopColor="#06b6d4"/>
      <stop offset="1" stopColor="#155e75"/>
      </linearGradient>
      <linearGradient id={id('cap')} x1="0" y1="108" x2="0" y2="192" gradientUnits="userSpaceOnUse">
      <stop offset="0" stopColor="#a5f3fc"/>
      <stop offset="1" stopColor="#67e8f9"/>
      </linearGradient>
      <linearGradient id={id('hl')} x1="0" y1="222.66666666666669" x2="0" y2="337.33333333333337" gradientUnits="userSpaceOnUse">
      <stop offset="0" stopColor="#ddd6fe"/>
      <stop offset="1" stopColor="#8b5cf6"/>
      </linearGradient>
      <mask id={id('grid')} maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512">
      <path d="M116,150 V368 A140,42 0 0 0 396,368 V150 Z" fill="#fff"/>
      <g fill="none" stroke="#000" strokeWidth="20" strokeLinecap="butt">
      <path d="M114,156.0 A142,42 0 0 0 398,156.0"/>
      <path d="M114,222.7 A142,42 0 0 0 398,222.7"/>
      <path d="M114,295.3 A142,42 0 0 0 398,295.3"/>
      <line x1="158.7" y1="180.2" x2="158.7" y2="408.2"/>
      <line x1="256.0" y1="192.0" x2="256.0" y2="420.0"/>
      <line x1="353.3" y1="180.2" x2="353.3" y2="408.2"/>
      </g>
      </mask>
      </defs>
      <g mask={`url(#${id('grid')})`}>
      <path d="M116,150 V368 A140,42 0 0 0 396,368 V150 Z" fill={`url(#${id('body')})`}/>
      <path d="M256.0,264.7 A140,42 0 0 0 353.3,252.9 L353.3,325.5 A140,42 0 0 1 256.0,337.3 Z" fill={`url(#${id('hl')})`}/>
      </g>
      <ellipse cx="256" cy="150" rx="140" ry="42" fill={`url(#${id('cap')})`}/>
    </svg>
  )
}
