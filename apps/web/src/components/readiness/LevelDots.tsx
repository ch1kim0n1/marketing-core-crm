import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { readinessLevelLabel } from '../../lib/connectors.ts';

// Five dots plus the level word, so a level never depends on color alone.
// A null level reads "No data" with every dot empty.
export function LevelDots({ level, label }: { level: number | null; label?: string }) {
  const text = label ?? (level === null ? 'No data' : `Level ${level} of 5, ${readinessLevelLabel(level)}`);
  return (
    <span className="bc-level" role="img" aria-label={text}>
      <span className="bc-level-dots" aria-hidden="true">
        {[1, 2, 3, 4, 5].map((dot) => (
          <span
            key={dot}
            className="bc-level-dot"
            data-filled={level !== null && dot <= level}
          />
        ))}
      </span>
      <Text size="sm" color="secondary">
        {level === null ? 'No data' : `Level ${level} of 5`}
      </Text>
    </span>
  );
}
