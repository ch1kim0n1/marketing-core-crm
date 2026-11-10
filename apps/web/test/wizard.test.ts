import { describe, expect, it } from 'vitest';

import { fixtureByKey } from '../src/mocks/fixtures.ts';
import {
  draftToMappingIR,
  draftsFromProfile,
  stepForState,
  unresolvedFields,
  unmappableColumns,
  type ProfileResponse,
} from '../src/lib/wizard.ts';

function profileOf(key: string): ProfileResponse {
  const fixture = fixtureByKey(key);
  if (!fixture) throw new Error(`missing fixture ${key}`);
  return {
    ...fixture.profile,
    suggested_mappings: fixture.suggestedMappings,
  };
}

describe('stepForState', () => {
  it('maps v5 server states to wizard steps', () => {
    expect(stepForState('UPLOADING')).toBe('upload');
    expect(stepForState('UPLOADED')).toBe('upload');
    expect(stepForState('SCANNING')).toBe('upload');
    expect(stepForState('PROFILED')).toBe('inspect');
    expect(stepForState('MAPPING_PROPOSED')).toBe('inspect');
    expect(stepForState('REVIEW_REQUIRED')).toBe('map');
    expect(stepForState('VALIDATING')).toBe('validate');
    expect(stepForState('VALIDATED')).toBe('validate');
    expect(stepForState('AWAITING_APPROVAL')).toBe('approve');
    expect(stepForState('APPROVED')).toBe('progress');
    expect(stepForState('IMPORTING')).toBe('progress');
    expect(stepForState('RECONCILING')).toBe('progress');
    expect(stepForState('COMPLETE')).toBe('reconcile');
    expect(stepForState('NEEDS_REVIEW')).toBe('reconcile');
    expect(stepForState('FAILED')).toBe('failed');
    expect(stepForState('CANCELLED')).toBe('cancelled');
  });
});

describe('draftsFromProfile', () => {
  it('builds one draft per table for the F02 demo', () => {
    const drafts = draftsFromProfile(profileOf('f02-demo'));
    expect(drafts).toHaveLength(2);
    const companies = drafts.find((draft) => draft.tableKey === 'companies');
    const contacts = drafts.find((draft) => draft.tableKey === 'contacts');
    expect(companies?.targetType).toBe('company');
    expect(contacts?.targetType).toBe('contact');
    expect(companies?.fields.find((field) => field.source === 'company_id')?.target).toBe('external_id');
    expect(contacts?.fields.find((field) => field.source === 'Email')?.transform).toBe('trim_lower');
    expect(contacts?.relationships).toHaveLength(1);
    expect(contacts?.relationships[0]?.relation_type).toBe('contact_company');
    expect(contacts?.relationships[0]?.on_missing).toBe('quarantine');
  });

  it('marks array columns as skipped for F11', () => {
    const drafts = draftsFromProfile(profileOf('f11_contacts.json'));
    const tags = drafts[0]?.fields.find((field) => field.source === 'tags');
    expect(tags?.skipped).toBe(true);
    expect(tags?.target).toBe('');
    expect(unmappableColumns(profileOf('f11_contacts.json'), 'contacts')).toEqual(['tags']);
  });

  it('flags unsuggested columns as unresolved', () => {
    const profile = profileOf('f04_orphan_contacts.csv');
    const drafts = draftsFromProfile(profile);
    const base = drafts[0]!;
    const extra = { ...base, fields: [...base.fields, { source: 'mystery', target: '', transform: 'identity' as const, skipped: false }] };
    expect(unresolvedFields(extra).map((field) => field.source)).toEqual(['mystery']);
  });
});

describe('draftToMappingIR', () => {
  it('emits contract-shaped mapping IR', () => {
    const drafts = draftsFromProfile(profileOf('f02_contacts.csv'));
    const ir = draftToMappingIR(drafts[0]!, 'artifact-1');
    expect(ir.version).toBe('1');
    expect(ir.source).toEqual({ artifact_id: 'artifact-1', table: 'contacts' });
    expect(ir.target_type).toBe('contact');
    expect(ir.key).toEqual(['email']);
    const email = ir.fields.find((field) => field.source === 'Email');
    expect(email?.target).toBe('email');
    expect(email?.transform).toBe('trim_lower');
    expect(ir.relationships[0]?.source_field).toBe('CompanyID');
    expect(ir.on_duplicate).toBe('review');
    expect(ir.unmatched_relation).toBe('quarantine');
  });

  it('drops skipped and unmapped fields', () => {
    const drafts = draftsFromProfile(profileOf('f11_contacts.json'));
    const ir = draftToMappingIR(drafts[0]!, 'artifact-2');
    expect(ir.fields.some((field) => field.source === 'tags')).toBe(false);
    expect(ir.fields.map((field) => field.source)).not.toContain('company.name');
  });
});
