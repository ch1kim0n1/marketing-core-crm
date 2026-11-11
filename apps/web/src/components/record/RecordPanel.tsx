'use client';

import { Breadcrumbs } from '@bc/brand';
import { useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import type { ObjectRecord } from '../../lib/crm.ts';
import { useCurrentPrincipal } from '../../lib/record/queries.ts';
import styles from './record.module.css';
import { ConnectionsTab } from './ConnectionsTab.tsx';
import { DetailsTab } from './DetailsTab.tsx';
import { HistoryTab } from './HistoryTab.tsx';
import { PlaybooksTab } from './PlaybooksTab.tsx';
import { SourceTab } from './SourceTab.tsx';

export type RecordField = { key: string; label: string };
export type RecordArchiveTarget = { id: string; version: number; label: string };

const TABS = [
  { key: 'details', label: 'Details' },
  { key: 'history', label: 'History' },
  { key: 'source', label: 'Source' },
  { key: 'connections', label: 'Connections' },
  { key: 'playbooks', label: 'Playbooks' },
] as const;

type TabKey = (typeof TABS)[number]['key'];

export function RecordPanel({
  record,
  typeKey,
  typeLabel,
  title,
  fields,
  onClose,
  onArchive,
  onOpenRecord,
  onRecordUpdated,
  onRefreshRecord,
}: {
  record: ObjectRecord;
  typeKey: string;
  typeLabel: string;
  title: string;
  fields: readonly RecordField[];
  onClose: () => void;
  onArchive?: (target: RecordArchiveTarget) => void;
  onOpenRecord: (objectId: string, typeKey: string) => void;
  onRecordUpdated: (record: ObjectRecord) => void;
  onRefreshRecord: () => void | Promise<void>;
}) {
  const [activeTab, setActiveTab] = useState<TabKey>('details');
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const principal = useCurrentPrincipal();
  const currentPrincipalId = principal.data ?? null;

  const selectTab = (index: number) => {
    const tab = TABS[index];
    if (!tab) return;
    setActiveTab(tab.key);
    tabRefs.current[index]?.focus();
  };

  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = TABS.findIndex((tab) => tab.key === activeTab);
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      selectTab((index + 1) % TABS.length);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      selectTab((index - 1 + TABS.length) % TABS.length);
    } else if (event.key === 'Home') {
      event.preventDefault();
      selectTab(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      selectTab(TABS.length - 1);
    }
  };

  let panel: ReactNode;
  if (activeTab === 'details') {
    panel = (
      <DetailsTab
        record={record}
        typeKey={typeKey}
        fields={fields}
        onRecordUpdated={onRecordUpdated}
        onRefreshRecord={onRefreshRecord}
      />
    );
  } else if (activeTab === 'history') {
    panel = <HistoryTab objectId={record.id} currentPrincipalId={currentPrincipalId} />;
  } else if (activeTab === 'source') {
    panel = <SourceTab objectId={record.id} currentPrincipalId={currentPrincipalId} />;
  } else if (activeTab === 'connections') {
    panel = <ConnectionsTab objectId={record.id} onOpenRecord={onOpenRecord} />;
  } else {
    panel = <PlaybooksTab objectId={record.id} typeKey={typeKey} />;
  }

  return (
    <aside className="bc-detail-panel" aria-label="Record details">
      <div className={styles.stack}>
        <Breadcrumbs
          items={[
            { label: 'Workspace', href: '/workspace' },
            { label: typeLabel },
            { label: title },
          ]}
        />
        <div className="bc-row" style={{ justifyContent: 'space-between' }}>
          <span style={{ fontSize: 'var(--t-font-size-lg)', fontWeight: 'var(--t-font-weight-semibold)' }}>
            {title}
          </span>
          <span className="bc-row">
            <button type="button" className="bc-detail-back bc-button bc-button-secondary" onClick={onClose}>
              Back
            </button>
            <button type="button" className="bc-detail-close bc-button bc-button-secondary" onClick={onClose} aria-label="Close details">
              Close
            </button>
          </span>
        </div>
        <div className={styles.tabs} role="tablist" aria-label="Record sections" onKeyDown={onTabKeyDown}>
          {TABS.map((tab, index) => (
            <button
              key={tab.key}
              ref={(element) => {
                tabRefs.current[index] = element;
              }}
              type="button"
              role="tab"
              id={`record-tab-${tab.key}`}
              aria-selected={activeTab === tab.key}
              aria-controls={`record-panel-${tab.key}`}
              tabIndex={activeTab === tab.key ? 0 : -1}
              className={activeTab === tab.key ? 'bc-button' : 'bc-button bc-button-secondary'}
              onClick={() => setActiveTab(tab.key)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        {TABS.map((tab) => (
          <div
            key={tab.key}
            role="tabpanel"
            id={`record-panel-${tab.key}`}
            aria-labelledby={`record-tab-${tab.key}`}
            hidden={activeTab !== tab.key}
            className={styles.tabPanel}
          >
            {activeTab === tab.key ? panel : null}
          </div>
        ))}
        {onArchive ? (
          <div className="bc-row">
            <button
              type="button"
              className="bc-button bc-button-secondary"
              onClick={() => onArchive({ id: record.id, version: record.version, label: title })}
            >
              Archive record
            </button>
          </div>
        ) : null}
      </div>
    </aside>
  );
}
