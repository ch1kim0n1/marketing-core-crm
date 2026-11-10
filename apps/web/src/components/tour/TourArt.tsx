import styles from './Tour.module.css';

// Decorative SVG scenes for the guided tour. Brand tokens only, no external
// assets. When `animated` is false the same shapes render as still frames.
type ArtProps = { animated: boolean };

function cls(animated: boolean, name: string): string | undefined {
  return animated ? styles[name] : undefined;
}

function FileScene({ animated }: ArtProps) {
  return (
    <g>
      <rect x="120" y="18" width="80" height="100" rx="8" className={cls(animated, 'artFloat')} fill="var(--bc-surface)" stroke="var(--bc-line-strong)" strokeWidth="2" />
      <path d="M172 18v20a4 4 0 0 0 4 4h20" fill="var(--bc-surface-warm)" stroke="var(--bc-line-strong)" strokeWidth="2" />
      {[44, 62, 80].map((y) => (
        <rect key={y} x="134" y={y} width="52" height="6" rx="3" fill="var(--bc-surface-sunk)" />
      ))}
      <path d="M60 96 C 110 60, 170 140, 236 92" fill="none" stroke="var(--bc-clay)" strokeWidth="3" strokeLinecap="round" strokeDasharray="2 10" className={cls(animated, 'artMarch')} />
      <rect x="222" y="128" width="70" height="52" rx="8" className={cls(animated, 'artSink')} fill="var(--bc-clay-1)" stroke="var(--bc-clay)" strokeWidth="2" />
      <text x="257" y="160" textAnchor="middle" fontSize="13" fill="var(--bc-clay-text)">.csv</text>
    </g>
  );
}

function MapScene({ animated }: ArtProps) {
  const rows = [
    { y: 56, w: 96, pct: 96 },
    { y: 88, w: 84, pct: 82 },
    { y: 120, w: 104, pct: 74 },
  ];
  return (
    <g>
      <rect x="40" y="30" width="150" height="140" rx="8" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      <rect x="40" y="30" width="150" height="26" rx="8" fill="var(--bc-surface-warm)" />
      <rect x="52" y="40" width="60" height="7" rx="3" fill="var(--bc-muted)" />
      {rows.map((row, i) => (
        <g key={row.y}>
          <rect x="52" y={row.y} width={row.w} height="8" rx="4" fill="var(--bc-surface-sunk)" className={cls(animated, 'artGrow')} style={animated ? { animationDelay: `${i * 0.4}s` } : undefined} />
          <rect x="52" y={row.y + 14} width="110" height="6" rx="3" fill="var(--bc-line)" />
        </g>
      ))}
      <g className={cls(animated, 'artFloat')}>
        {rows.map((row) => (
          <g key={row.y}>
            <rect x="206" y={row.y - 4} width="76" height="26" rx="6" fill="var(--bc-clay-1)" stroke="var(--bc-clay)" strokeWidth="1.5" />
            <rect x="216" y={row.y + 5} width="34" height="6" rx="3" fill="var(--bc-clay)" />
            <rect x="256" y={row.y + 5} width="18" height="6" rx="3" fill="var(--bc-clay-4)" />
          </g>
        ))}
      </g>
    </g>
  );
}

function ApproveScene({ animated }: ArtProps) {
  return (
    <g>
      <rect x="60" y="40" width="200" height="120" rx="10" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      <rect x="76" y="58" width="90" height="10" rx="5" fill="var(--bc-ink)" />
      <rect x="76" y="80" width="150" height="8" rx="4" fill="var(--bc-line)" />
      <rect x="76" y="98" width="120" height="8" rx="4" fill="var(--bc-line)" />
      <circle cx="238" cy="120" r="34" fill="var(--bc-green-tint)" stroke="var(--bc-green)" strokeWidth="3" />
      <path
        d="M224 120 l10 10 l20 -22"
        fill="none"
        stroke="var(--bc-green)"
        strokeWidth="5"
        strokeLinecap="round"
        strokeLinejoin="round"
        pathLength={1}
        strokeDasharray={1}
        className={cls(animated, 'artDraw')}
      />
    </g>
  );
}

function RecordsScene({ animated }: ArtProps) {
  return (
    <g>
      <line x1="96" y1="60" x2="96" y2="150" stroke="var(--bc-line-strong)" strokeWidth="2" strokeDasharray="4 6" className={cls(animated, 'artMarch')} />
      <g className={cls(animated, 'artRise')} style={animated ? { animationDelay: '0.2s' } : undefined}>
        <rect x="34" y="42" width="124" height="52" rx="8" fill="var(--bc-surface)" stroke="var(--bc-line)" />
        <circle cx="56" cy="60" r="10" fill="var(--bc-clay-3)" />
        <rect x="76" y="52" width="66" height="8" rx="4" fill="var(--bc-ink)" />
        <rect x="76" y="66" width="44" height="6" rx="3" fill="var(--bc-muted)" />
        <rect x="44" y="80" width="34" height="7" rx="3" fill="var(--bc-clay-2)" stroke="var(--bc-clay)" strokeWidth="1" />
      </g>
      <g className={cls(animated, 'artRise')} style={animated ? { animationDelay: '0.7s' } : undefined}>
        <rect x="162" y="96" width="124" height="52" rx="8" fill="var(--bc-surface)" stroke="var(--bc-line)" />
        <rect x="174" y="106" width="34" height="34" rx="6" fill="var(--bc-clay-1)" stroke="var(--bc-clay)" strokeWidth="1.5" />
        <rect x="218" y="112" width="56" height="8" rx="4" fill="var(--bc-ink)" />
        <rect x="218" y="126" width="38" height="6" rx="3" fill="var(--bc-muted)" />
        <rect x="174" y="136" width="30" height="7" rx="3" fill="var(--bc-clay-2)" stroke="var(--bc-clay)" strokeWidth="1" />
      </g>
    </g>
  );
}

function UndoScene({ animated }: ArtProps) {
  return (
    <g>
      <rect x="96" y="66" width="128" height="68" rx="8" fill="var(--bc-surface)" stroke="var(--bc-line)" />
      <rect x="112" y="84" width="70" height="9" rx="4" fill="var(--bc-ink)" />
      <rect x="112" y="102" width="50" height="7" rx="3" fill="var(--bc-muted)" />
      <rect x="112" y="116" width="60" height="7" rx="3" fill="var(--bc-line)" />
      <g className={cls(animated, 'artSpin')} style={{ transformOrigin: '160px 100px' }}>
        <path d="M196 60 a44 44 0 1 1 -30 -12" fill="none" stroke="var(--bc-clay)" strokeWidth="4" strokeLinecap="round" />
        <path d="M160 30 l4 14 l14 -4 z" fill="var(--bc-clay)" />
      </g>
      <rect x="226" y="140" width="70" height="20" rx="10" fill="var(--bc-green-tint)" />
      <text x="261" y="154" textAnchor="middle" fontSize="11" fill="var(--bc-green)">logged</text>
    </g>
  );
}

const SCENE_ART = [FileScene, MapScene, ApproveScene, RecordsScene, UndoScene] as const;

export function TourArt({ scene, animated }: { scene: number; animated: boolean }) {
  const Art = SCENE_ART[Math.min(Math.max(scene, 0), SCENE_ART.length - 1)] ?? FileScene;
  return (
    <svg viewBox="0 0 320 200" className={styles.art} data-motion={animated ? 'animate' : 'still'} aria-hidden="true">
      <Art animated={animated} />
    </svg>
  );
}
