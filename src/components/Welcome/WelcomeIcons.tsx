/**
 * Minimal inline icon set for the welcome hub.
 *
 * The app's MSIcon renders Material Symbols from a font; the welcome screen
 * must stay correct even before that font settles (it is the first screen a
 * user sees), so these are plain SVGs — no font dependency, no layout shift.
 */
interface IconProps {
  className?: string
}

const BASE = 'shrink-0'

export function FolderIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg viewBox="0 0 20 20" fill="currentColor" className={`${BASE} ${className}`} aria-hidden>
      <path d="M2 6a2 2 0 012-2h4l2 2h6a2 2 0 012 2v6a2 2 0 01-2 2H4a2 2 0 01-2-2V6z" />
    </svg>
  )
}

export function PlayIcon({ className = 'w-3.5 h-3.5' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" className={`${BASE} ${className}`} aria-hidden>
      <path d="M5 3.5a.75.75 0 011.14-.64l6 3.5a.75.75 0 010 1.28l-6 3.5A.75.75 0 015 10.5v-7z" />
    </svg>
  )
}

export function ArrowRightIcon({ className = 'w-3.5 h-3.5' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" className={`${BASE} ${className}`} aria-hidden>
      <path d="M3 8h9M8.5 4.5L12 8l-3.5 3.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function ArrowUpIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" className={`${BASE} ${className}`} aria-hidden>
      <path d="M8 13V3.5M4.5 7L8 3.5 11.5 7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function ClockIcon({ className = 'w-3.5 h-3.5' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className={`${BASE} ${className}`} aria-hidden>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M8 4.8V8l2.2 1.4" strokeLinecap="round" />
    </svg>
  )
}

export function FileIcon({ className = 'w-3.5 h-3.5' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" className={`${BASE} ${className}`} aria-hidden>
      <path d="M9.2 2H4.6A1.6 1.6 0 003 3.6v8.8A1.6 1.6 0 004.6 14h6.8a1.6 1.6 0 001.6-1.6V5.4L9.2 2z" strokeLinejoin="round" />
      <path d="M9 2.2V5.5h3.4" strokeLinejoin="round" />
    </svg>
  )
}

export function ChatIcon({ className = 'w-3.5 h-3.5' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" className={`${BASE} ${className}`} aria-hidden>
      <path d="M13 9.2a1.6 1.6 0 01-1.6 1.6H6.4L3.4 13.4V4a1.6 1.6 0 011.6-1.6h6.4A1.6 1.6 0 0113 4v5.2z" strokeLinejoin="round" />
    </svg>
  )
}

export function WarningIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className={`${BASE} ${className}`} aria-hidden>
      <path d="M8 2.6l5.4 9.6H2.6L8 2.6z" strokeLinejoin="round" />
      <path d="M8 6.4v2.6" strokeLinecap="round" />
      <circle cx="8" cy="10.9" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function ChevronDownIcon({ className = 'w-3.5 h-3.5' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" className={`${BASE} ${className}`} aria-hidden>
      <path d="M4 6.5L8 10.5l4-4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function SearchIcon({ className = 'w-3.5 h-3.5' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className={`${BASE} ${className}`} aria-hidden>
      <circle cx="7" cy="7" r="4.3" />
      <path d="M10.2 10.2L13.5 13.5" strokeLinecap="round" />
    </svg>
  )
}

export function CheckIcon({ className = 'w-3.5 h-3.5' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" className={`${BASE} ${className}`} aria-hidden>
      <path d="M3.5 8.5l3 3 6-7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function PlusIcon({ className = 'w-3.5 h-3.5' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" className={`${BASE} ${className}`} aria-hidden>
      <path d="M8 3.5v9M3.5 8h9" strokeLinecap="round" />
    </svg>
  )
}

export function TrashIcon({ className = 'w-3.5 h-3.5' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" className={`${BASE} ${className}`} aria-hidden>
      <path d="M2.8 4.2h10.4M6.2 4.2V2.9h3.6v1.3M4.2 4.2l.6 8.2c.03.5.45.9.95.9h4.5c.5 0 .92-.4.95-.9l.6-8.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M6.7 6.8v4M9.3 6.8v4" strokeLinecap="round" />
    </svg>
  )
}

export function InfoIcon({ className = 'w-3.5 h-3.5' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" className={`${BASE} ${className}`} aria-hidden>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M8 7.4v3.2" strokeLinecap="round" />
      <circle cx="8" cy="5.4" r="0.65" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function StarIcon({ className = 'w-3.5 h-3.5', filled = false }: IconProps & { filled?: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="1.4"
      className={`${BASE} ${className}`}
      aria-hidden
    >
      <path d="M8 2.5l1.72 3.5 3.85.56-2.79 2.72.66 3.84L8 11.3l-3.44 1.82.66-3.84L2.43 6.56l3.85-.56L8 2.5z" strokeLinejoin="round" />
    </svg>
  )
}

export function RefreshIcon({ className = 'w-3.5 h-3.5' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className={`${BASE} ${className}`} aria-hidden>
      <path d="M13.2 8a5.2 5.2 0 1 1-1.53-3.68" strokeLinecap="round" />
      <path d="M13.4 2.6v2.9h-2.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function SlidersIcon({ className = 'w-3.5 h-3.5' }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" className={`${BASE} ${className}`} aria-hidden>
      <path d="M2.6 5.2h6M11.4 5.2h2M2.6 10.8h2M7.4 10.8h6" strokeLinecap="round" />
      <circle cx="9.9" cy="5.2" r="1.5" />
      <circle cx="6.1" cy="10.8" r="1.5" />
    </svg>
  )
}
