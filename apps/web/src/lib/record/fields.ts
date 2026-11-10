import { stableStringify } from '@bc/domain';

import type { CustomField } from './types.ts';

export type CustomFieldValue = string | boolean;
export type CustomFieldValues = Record<string, CustomFieldValue>;
export type FieldIssue = { property: string; reason: string };

function sameValue(left: unknown, right: unknown): boolean {
  if (left === undefined || left === null) return right === undefined || right === null;
  if (right === undefined || right === null) return false;
  if (typeof left === 'object' || typeof right === 'object') {
    return stableStringify(left) === stableStringify(right);
  }
  return Object.is(left, right);
}

function currentHasValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

export function initialCustomFieldValues(
  fields: readonly CustomField[],
  data: Record<string, unknown>,
): CustomFieldValues {
  const values: CustomFieldValues = {};
  for (const field of fields) {
    const current = data[field.property];
    if (field.kind === 'boolean') {
      values[field.property] = current === true;
      continue;
    }
    if (current === undefined || current === null) {
      values[field.property] = '';
      continue;
    }
    values[field.property] = String(current);
  }
  return values;
}

function numberFromText(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// The object schema for custom fields does not accept null, so an empty
// number, date or choice cannot clear a value that is already set.
function fieldPatch(
  field: CustomField,
  current: unknown,
  raw: CustomFieldValue,
): { dirty: boolean; ok: boolean; value?: unknown; reason?: string } {
  switch (field.kind) {
    case 'text': {
      const text = typeof raw === 'string' ? raw : '';
      if (!currentHasValue(current) && text === '') return { dirty: false, ok: true };
      return { dirty: !sameValue(current, text), ok: true, value: text };
    }
    case 'number': {
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (!text) {
        if (!currentHasValue(current)) return { dirty: false, ok: true };
        return { dirty: true, ok: false, reason: 'Enter a number. Clearing this field is not supported yet.' };
      }
      const value = numberFromText(text);
      if (value === null) return { dirty: true, ok: false, reason: 'Enter a number.' };
      return { dirty: !sameValue(current, value), ok: true, value };
    }
    case 'date': {
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (!text) {
        if (!currentHasValue(current)) return { dirty: false, ok: true };
        return { dirty: true, ok: false, reason: 'Enter a date. Clearing this field is not supported yet.' };
      }
      if (!DATE_PATTERN.test(text)) return { dirty: true, ok: false, reason: 'Enter a date as YYYY-MM-DD.' };
      return { dirty: !sameValue(current, text), ok: true, value: text };
    }
    case 'boolean': {
      const value = raw === true;
      if (!currentHasValue(current) && !value) return { dirty: false, ok: true };
      return { dirty: !sameValue(current, value), ok: true, value };
    }
    case 'select': {
      const text = typeof raw === 'string' ? raw : '';
      const options = field.options ?? [];
      if (!text) {
        if (!currentHasValue(current)) return { dirty: false, ok: true };
        return { dirty: true, ok: false, reason: 'Choose an option. Clearing this field is not supported yet.' };
      }
      if (!options.includes(text) && !sameValue(current, text)) {
        return { dirty: true, ok: false, reason: 'Choose one of the listed options.' };
      }
      return { dirty: !sameValue(current, text), ok: true, value: text };
    }
  }
}

export function buildCustomFieldPatch(
  fields: readonly CustomField[],
  data: Record<string, unknown>,
  values: CustomFieldValues,
): { patch: Record<string, unknown>; issues: FieldIssue[]; changed: boolean } {
  const patch: Record<string, unknown> = {};
  const issues: FieldIssue[] = [];
  let changed = false;
  for (const field of fields) {
    const result = fieldPatch(field, data[field.property], values[field.property] ?? (field.kind === 'boolean' ? false : ''));
    if (!result.ok) {
      issues.push({ property: field.property, reason: result.reason ?? 'Check this field.' });
      continue;
    }
    if (result.dirty && result.value !== undefined) {
      patch[field.property] = result.value;
      changed = true;
    }
  }
  return { patch, issues, changed };
}
