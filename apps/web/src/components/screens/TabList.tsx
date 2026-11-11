'use client';

import { useRef } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

export type TabListItem = { key: string; label: string };

// Accessible tab strip shared by the approvals queue and the Ask screen.
// Same roving-tabindex and arrow-key pattern as the settings tabs.
export function TabList({
  label,
  tabs,
  active,
  onChange,
  idPrefix,
}: {
  label: string;
  tabs: readonly TabListItem[];
  active: string;
  onChange: (key: string) => void;
  idPrefix: string;
}) {
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = tabs.findIndex((item) => item.key === active);
    let next = -1;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    if (next < 0) return;
    event.preventDefault();
    const target = tabs[next];
    if (!target) return;
    onChange(target.key);
    tabRefs.current[next]?.focus();
  };

  return (
    <div className="bc-row" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {tabs.map((item, index) => (
        <button
          key={item.key}
          type="button"
          role="tab"
          id={`${idPrefix}-tab-${item.key}`}
          aria-selected={active === item.key}
          aria-controls={`${idPrefix}-panel-${item.key}`}
          tabIndex={active === item.key ? 0 : -1}
          ref={(element) => {
            tabRefs.current[index] = element;
          }}
          className={active === item.key ? 'bc-button' : 'bc-button bc-button-secondary'}
          onClick={() => onChange(item.key)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

export function TabPanel({
  idPrefix,
  tabKey,
  active,
  children,
}: {
  idPrefix: string;
  tabKey: string;
  active: string;
  children: ReactNode;
}) {
  return (
    <div
      role="tabpanel"
      id={`${idPrefix}-panel-${tabKey}`}
      aria-labelledby={`${idPrefix}-tab-${tabKey}`}
      hidden={active !== tabKey}
    >
      {children}
    </div>
  );
}
