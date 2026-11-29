// Inline stroke icons (no emoji, no icon font). Decorative by default.

export function Logo() {
  return (
    <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
      <rect x="2" y="3" width="24" height="16" rx="4" fill="none" stroke="var(--accent)" strokeWidth="2" />
      <path d="M7 25h14M10 19l-1 6M18 19l1 6" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" />
      <path d="M11 11l2.5 2.5L18 9" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function CheckCircle({ size = 20, label }: { size?: number; label?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <circle cx="10" cy="10" r="9" fill="var(--ok)" />
      <path d="M6 10.3l2.6 2.6L14 7.4" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function FailCircle({ size = 20, label }: { size?: number; label?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <circle cx="10" cy="10" r="9" fill="var(--bad)" />
      <path d="M7 7l6 6M13 7l-6 6" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function SkipCircle({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="8.5" fill="none" stroke="var(--muted)" strokeWidth="1.5" strokeDasharray="3 2" />
      <path d="M7 10h6" stroke="var(--muted)" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

export function Check({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 14 14" aria-hidden="true">
      <path d="M3 7.2l2.6 2.6L11 4.4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function Warn({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 1.5l6.5 12h-13z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M8 6v3.5M8 11.6v.1" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

export function Lock() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="3" y="7" width="10" height="7" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

export function Shield() {
  return (
    <svg width="36" height="36" viewBox="0 0 36 36" aria-hidden="true" style={{ flex: 'none', color: 'var(--ok)' }}>
      <path d="M18 3l12 5v9c0 8-5.4 13.6-12 16-6.6-2.4-12-8-12-16V8z" fill="var(--okSoft)" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M12.5 18l4 4 7-8" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <path d={open ? 'M3 5l4 4 4-4' : 'M5 3l4 4-4 4'} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** The ThinkSmart View with the volume keys and the power plug highlighted (manual EDL entry). */
export function EdlIllustration() {
  return (
    <svg width="300" height="190" viewBox="0 0 320 200" role="img" aria-label="ThinkSmart View: hold both volume buttons on the top edge while plugging in the power cable" style={{ flex: 'none', color: 'var(--warn)' }}>
      <rect x="78" y="34" width="176" height="104" rx="10" fill="var(--surface)" stroke="currentColor" strokeWidth="2" />
      <rect x="90" y="46" width="152" height="80" rx="4" fill="var(--surface2)" stroke="currentColor" strokeOpacity=".35" strokeWidth="1.5" />
      <path d="M66 138h200l14 34a8 8 0 0 1-7 11H59a8 8 0 0 1-7-11z" fill="var(--surface)" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <g fill="currentColor" opacity=".45">
        {[110, 122, 134, 146, 158, 170, 182, 194, 206, 218].map((x) => <circle key={x} cx={x} cy="162" r="2" />)}
      </g>
      <rect x="196" y="27" width="20" height="7" rx="3" fill="currentColor" />
      <rect x="222" y="27" width="20" height="7" rx="3" fill="currentColor" />
      <path d="M206 6v14M201 15l5 5 5-5M232 6v14M227 15l5 5 5-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <text x="168" y="14" fontFamily="Inter, sans-serif" fontSize="12" fontWeight="600" fill="currentColor">hold</text>
      <path d="M52 176c-18 0-26 8-34 20" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
      <rect x="44" y="170" width="12" height="12" rx="2" fill="currentColor" />
      <text x="6" y="160" fontFamily="Inter, sans-serif" fontSize="12" fontWeight="600" fill="currentColor">power in</text>
    </svg>
  );
}
