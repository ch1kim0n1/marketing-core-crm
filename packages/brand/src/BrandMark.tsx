import styles from './BrandMark.module.css';

export type BrandTone = 'light' | 'dark';

export type BrandMarkProps = {
  size?: number;
  title?: string;
  tone?: BrandTone;
};

export function BrandMark({ size = 24, title, tone = 'light' }: BrandMarkProps) {
  const accessibilityProps = title
    ? { role: 'img' as const, 'aria-label': title }
    : { 'aria-hidden': true as const };
  return (
    <svg
      className={styles.mark}
      data-tone={tone}
      viewBox="0 0 32 32"
      width={size}
      height={size}
      {...accessibilityProps}
    >
      {title ? <title>{title}</title> : null}
      <rect className={styles.base} x="1.5" y="1.5" width="29" height="29" rx="9" />
      <rect className={styles.inner} x="6" y="5" width="17" height="17" rx="5" />
      <rect className={styles.notch} x="18.5" y="17.5" width="4.5" height="4.5" rx="1.2" />
    </svg>
  );
}
