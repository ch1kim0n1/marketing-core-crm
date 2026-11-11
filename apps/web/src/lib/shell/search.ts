'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { createApi, sessionHeaders } from '../api.ts';
import { fetchObjectTypes, objectData, type ObjectRecord, type ObjectTypeInfo } from '../crm.ts';
import { extractApiError } from '../wizard.ts';

// Record search for the header quick search (#9) and the command palette.
// Contacts match on name and email, companies on name and domain.

export type RecordGroup = {
  typeKey: string;
  label: string;
  rows: ObjectRecord[];
};

export type RecordSearchState = {
  status: 'idle' | 'loading' | 'ready' | 'empty' | 'error';
  groups: RecordGroup[];
  error: string | null;
  retry: () => void;
};

const SEARCH_FIELDS: Record<string, string[]> = {
  contact: ['name', 'email'],
  company: ['name', 'domain'],
  deal: ['title', 'name'],
  campaign: ['name', 'title'],
};
const SEARCH_TYPES = ['contact', 'company', 'deal', 'campaign'];
const SEARCH_TYPE_LABELS: Record<string, string> = {
  contact: 'Contacts',
  company: 'Companies',
  deal: 'Deals',
  campaign: 'Campaigns',
};
const SEARCH_LIMIT = 8;
const DEBOUNCE_MS = 250;

let typesPromise: Promise<ObjectTypeInfo[]> | null = null;

function objectTypes(): Promise<ObjectTypeInfo[]> {
  typesPromise ??= fetchObjectTypes().catch((error: unknown) => {
    typesPromise = null;
    throw error;
  });
  return typesPromise;
}

export async function searchRecords(query: string): Promise<RecordGroup[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const types = await objectTypes();
  const wanted = SEARCH_TYPES.map((key) => types.find((type) => type.key === key)).filter(
    (type): type is ObjectTypeInfo => type !== undefined,
  );
  const api = createApi();
  const groups = await Promise.all(
    wanted.map(async (type) => {
      const fields = SEARCH_FIELDS[type.key] ?? ['name'];
      const filter = {
        op: 'or',
        clauses: fields.map((field) => ({ field, cmp: 'contains', value: q })),
      };
      const result = await api.GET('/v1/objects', {
        params: {
          query: {
            type_id: type.id,
            limit: SEARCH_LIMIT,
            filter: JSON.stringify(filter),
          },
          header: await sessionHeaders(),
        },
      });
      if (result.error || !result.data) throw extractApiError(result.error);
      return {
        typeKey: type.key,
        label: SEARCH_TYPE_LABELS[type.key] ?? type.key,
        rows: result.data.data as ObjectRecord[],
      } satisfies RecordGroup;
    }),
  );
  return groups.filter((group) => group.rows.length > 0);
}

export function recordTitle(record: ObjectRecord): string {
  const data = objectData(record);
  for (const key of ['name', 'title', 'email', 'domain']) {
    const value = data[key];
    if (typeof value === 'string' && value) return value;
  }
  return record.id;
}

export function recordSubtitle(record: ObjectRecord, typeKey: string): string {
  const data = objectData(record);
  const parts: string[] = [];
  const email = data.email;
  const domain = data.domain;
  if (typeKey === 'contact' && typeof email === 'string' && email) parts.push(email);
  if (typeKey === 'company' && typeof domain === 'string' && domain) parts.push(domain);
  return parts.join(' · ');
}

// Debounced record search. Pass enabled=false to pause fetching (for example
// while the command palette is closed).
export function useRecordSearch(query: string, enabled = true): RecordSearchState {
  const [state, setState] = useState<{ status: RecordSearchState['status']; groups: RecordGroup[]; error: string | null }>({
    status: 'idle',
    groups: [],
    error: null,
  });
  const [attempt, setAttempt] = useState(0);
  const requestSeq = useRef(0);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);

  useEffect(() => {
    const q = query.trim();
    if (!enabled || q.length < 2) {
      setState({ status: 'idle', groups: [], error: null });
      return;
    }
    setState((prev) => ({ ...prev, status: 'loading', error: null }));
    const seq = ++requestSeq.current;
    const timer = setTimeout(() => {
      void searchRecords(q)
        .then((groups) => {
          if (requestSeq.current !== seq) return;
          setState({ status: groups.length === 0 ? 'empty' : 'ready', groups, error: null });
        })
        .catch((error: unknown) => {
          if (requestSeq.current !== seq) return;
          const info = extractApiError(error);
          setState({ status: 'error', groups: [], error: info.message });
        });
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, enabled, attempt]);

  return { ...state, retry };
}
