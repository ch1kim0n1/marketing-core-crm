'use client';

import { useQuery } from '@tanstack/react-query';

import {
  currentPrincipalId,
  fetchCustomFields,
  fetchObjectGraph,
  fetchObjectHistory,
  fetchObjectLineage,
} from './api.ts';
import { isCustomFieldType, type CustomFieldType } from './types.ts';

export function useObjectHistory(objectId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['object-history', objectId],
    queryFn: () => fetchObjectHistory(objectId),
    enabled,
    retry: false,
  });
}

export function useObjectLineage(objectId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['object-lineage', objectId],
    queryFn: () => fetchObjectLineage(objectId),
    enabled,
    retry: false,
  });
}

export function useObjectGraph(objectId: string, depth: 1 | 2, enabled: boolean) {
  return useQuery({
    queryKey: ['object-graph', objectId, depth],
    queryFn: () => fetchObjectGraph(objectId, depth),
    enabled,
    retry: false,
  });
}

export function useCustomFields(typeKey: string, enabled: boolean) {
  const type: CustomFieldType | null = isCustomFieldType(typeKey) ? typeKey : null;
  return useQuery({
    queryKey: ['custom-fields', type ?? ''],
    queryFn: () => fetchCustomFields(type as CustomFieldType),
    enabled: enabled && type !== null,
    retry: false,
  });
}

export function useCurrentPrincipal() {
  return useQuery({
    queryKey: ['current-principal-id'],
    queryFn: currentPrincipalId,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
}
