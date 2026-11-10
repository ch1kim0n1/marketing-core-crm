import { useId } from 'react';

import { useAppearance } from './appearance.ts';
import type { TextSize, Theme } from './appearance.ts';
import styles from './AppearanceControls.module.css';

const THEMES: Array<{ value: Theme; label: string }> = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];
const SIZES: Array<{ value: TextSize; label: string }> = [
  { value: 'normal', label: 'Normal' },
  { value: 'large', label: 'Large' },
  { value: 'xlarge', label: 'Extra large' },
];

export function AppearanceControls() {
  const { theme, textSize, setTheme, setTextSize } = useAppearance();
  const name = useId();
  return (
    <div className={styles.panel}>
      <fieldset className={styles.group}>
        <legend className={styles.legend}>Theme</legend>
        <div className={styles.options}>
          {THEMES.map((o) => (
            <label key={o.value} className={styles.option}>
              <input type="radio" name={`${name}-theme`} value={o.value} checked={theme === o.value} onChange={() => setTheme(o.value)} />
              {o.label}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className={styles.group}>
        <legend className={styles.legend}>Text size</legend>
        <div className={styles.options}>
          {SIZES.map((o) => (
            <label key={o.value} className={styles.option}>
              <input type="radio" name={`${name}-size`} value={o.value} checked={textSize === o.value} onChange={() => setTextSize(o.value)} />
              {o.label}
            </label>
          ))}
        </div>
      </fieldset>
      <p className={styles.preview}>The quick brown fox keeps your records in order.</p>
    </div>
  );
}
