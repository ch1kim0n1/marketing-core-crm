'use client';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import styles from './EvidenceList.module.css';

export type EvidenceItem = {
  id?: string;
  text: string;
};

export type EvidenceListProps = {
  items: (EvidenceItem | string)[];
  emptyMessage?: string;
};

export function EvidenceList({ items, emptyMessage = 'No evidence recorded.' }: EvidenceListProps) {
  if (items.length === 0) {
    return (
      <Text size="xs" color="primary">
        {emptyMessage}
      </Text>
    );
  }
  return (
    <ul className={styles.list}>
      {items.map((item, index) => {
        const text = typeof item === 'string' ? item : item.text;
        const key = typeof item === 'string' ? `${index}-${text}` : (item.id ?? `${index}-${text}`);
        return (
          <li key={key} className={styles.item}>
            <Text size="xs" color="primary">
              {text}
            </Text>
          </li>
        );
      })}
    </ul>
  );
}
