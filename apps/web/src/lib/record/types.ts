import type { components } from '@bc/contracts';

export type Schema = components['schemas'];
export type ObjectHistory = Schema['ObjectHistory'];
export type ObjectHistoryEntry = Schema['ObjectHistoryEntry'];
export type FieldChange = Schema['FieldChange'];
export type ObjectLineage = Schema['ObjectLineage'];
export type LineageSource = Schema['LineageSource'];
export type LineageField = Schema['LineageField'];
export type ObjectGraph = Schema['ObjectGraph'];
export type GraphNode = Schema['GraphNode'];
export type GraphEdge = Schema['GraphEdge'];
export type CustomField = Schema['CustomField'];
export type CustomFieldType = Schema['CustomFieldCreate']['type'];

// Used by the mock PATCH handler so edits show as made by the signed-in user.
export const MOCK_CURRENT_PRINCIPAL_ID = '00000000-0000-4000-8000-00000000a001';

export const CUSTOM_FIELD_TYPES: readonly CustomFieldType[] = [
  'contact',
  'company',
  'deal',
  'lead',
  'campaign',
];

export function isCustomFieldType(typeKey: string): typeKey is CustomFieldType {
  return (CUSTOM_FIELD_TYPES as readonly string[]).includes(typeKey);
}
