import type { components } from '@bc/contracts';

export type Schema = components['schemas'];
export type MappingIR = Schema['MappingIR'];
export type MappingField = MappingIR['fields'][number];
export type MappingRelationship = MappingIR['relationships'][number];
export type ProfileColumn = Schema['ProfileColumn'];
export type ProfileTable = Omit<Schema['ProfileTable'], 'relation_candidates'> & {
  relation_candidates: RelationCandidate[];
};
export type ImportProfile = Omit<Schema['ImportProfile'], 'tables'> & {
  tables: ProfileTable[];
};
export type Validation = Schema['Validation'];
export type Reconciliation = Schema['Reconciliation'];

// CONTRACTS.md migration-core-api defines relation_candidates items; the
// generated OpenAPI type still lists them as Record<string, never>.
export type RelationCandidate = {
  source_column: string;
  target_table: string;
  target_column: string;
  overlap_ratio: number;
  confidence: number;
  evidence: string[];
};

export type SuggestedMapping = Omit<MappingIR, 'source'> & {
  source: { artifact_id: string; table: string };
};

export type ObjectSeed = {
  type_key: 'contact' | 'company' | 'deal';
  data: Record<string, unknown>;
};

export type RejectedRowSeed = {
  table_key: string;
  row_number: number;
  error_code: string;
  remediation: string;
};

export type MockFixture = {
  // Key used by handlers to pick profile data. Real uploads match on
  // filename; the demo entry uses a synthetic key.
  key: string;
  filename: string;
  displayName: string;
  description: string;
  sizeBytes: number;
  // Hidden fixtures are usable by tests but not listed on the choose screen.
  hidden?: boolean;
  // When set, GET profile fails with this error code instead of data.
  profileError?: { status: number; code: string; message: string };
  profile: ImportProfile;
  suggestedMappings: SuggestedMapping[];
  validation: Validation;
  reconciliation: Reconciliation;
  // Object records the mock creates when the import executes.
  objects?: ObjectSeed[];
  // Staging rows the mock reports as rejected or quarantined.
  rejectedRows?: RejectedRowSeed[];
};

const CONTACT_COLUMNS: ProfileColumn[] = [
  {
    name: 'contact_id',
    inferred_type: 'string',
    null_ratio: 0,
    unique_ratio: 1,
    evidence: ['All 2 values are unique non-empty strings.'],
  },
  {
    name: 'Full Name',
    inferred_type: 'string',
    null_ratio: 0,
    unique_ratio: 1,
    evidence: ['Values contain spaces and mixed case letters.'],
  },
  {
    name: 'Email',
    inferred_type: 'email',
    null_ratio: 0,
    unique_ratio: 1,
    evidence: ['All values match the email pattern.'],
  },
  {
    name: 'Stage',
    inferred_type: 'string',
    null_ratio: 0,
    unique_ratio: 0.5,
    evidence: ['Values repeat across rows (new, qualified).'],
  },
];

function contactTable(overrides: Partial<ProfileTable> = {}): ProfileTable {
  return {
    key: 'contacts',
    row_count: 2,
    columns: CONTACT_COLUMNS,
    key_candidates: ['Email', 'contact_id'],
    relation_candidates: [],
    ...overrides,
  };
}

function baseMapping(table: string, targetType: string): SuggestedMapping {
  return {
    version: '1',
    source: { artifact_id: '', table },
    target_type: targetType,
    target_type_version: 1,
    key: ['email'],
    fields: [],
    relationships: [],
    on_duplicate: 'review',
    unmatched_relation: 'quarantine',
  };
}

const F01: MockFixture = {
  key: 'f01_contacts.csv',
  filename: 'f01_contacts.csv',
  displayName: 'F01 sample: clean contacts CSV',
  description: 'One CSV file with two contacts. Emails need lowercasing.',
  sizeBytes: 96,
  profile: {
    artifact_sha256: 'f01'.padEnd(64, '0'),
    parser_version: 'mock-parser-0.1',
    tables: [contactTable()],
    warnings: [],
  },
  suggestedMappings: [
    {
      ...baseMapping('contacts', 'contact'),
      fields: [
        { source: 'contact_id', target: 'external_id', transform: 'identity' },
        { source: 'Full Name', target: 'name', transform: 'trim' },
        { source: 'Email', target: 'email', transform: 'trim_lower' },
        { source: 'Stage', target: 'lifecycle_stage', transform: 'map_enum' },
      ],
    },
  ],
  validation: {
    id: '00000000-0000-4000-8000-0000000000a1',
    validation_hash: 'f01-validation',
    status: 'VALID',
    parsed: 2,
    valid: 2,
    quarantined: 0,
    skipped: 0,
    unresolved_relations: 0,
    warnings: [],
    errors: [],
  },
  reconciliation: {
    import_id: '',
    parsed: 2,
    imported: 2,
    quarantined: 0,
    explicitly_skipped: 0,
    relations_created: 0,
    unresolved_relations: 0,
    complete: true,
  },
  objects: [
    {
      type_key: 'contact',
      data: { external_id: 'ct-001', name: 'Alice Chen', email: 'alice@acme.example', lifecycle_stage: 'new' },
    },
    {
      type_key: 'contact',
      data: { external_id: 'ct-002', name: 'Bob Jones', email: 'bob@acme.example', lifecycle_stage: 'qualified' },
    },
  ],
};

const F02_COMPANIES: MockFixture = {
  key: 'f02_companies.csv',
  filename: 'f02_companies.csv',
  displayName: 'F02 sample: companies CSV',
  description: 'Company records with id, name and domain.',
  sizeBytes: 90,
  profile: {
    artifact_sha256: 'f02c'.padEnd(64, '0'),
    parser_version: 'mock-parser-0.1',
    tables: [
      {
        key: 'companies',
        row_count: 2,
        columns: [
          { name: 'company_id', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['All values are unique ids like co-001.'] },
          { name: 'name', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Company names, all unique.'] },
          { name: 'domain', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Values look like hostnames.'] },
        ],
        key_candidates: ['company_id'],
        relation_candidates: [],
      },
    ],
    warnings: [],
  },
  suggestedMappings: [
    {
      ...baseMapping('companies', 'company'),
      key: ['external_id'],
      fields: [
        { source: 'company_id', target: 'external_id', transform: 'identity' },
        { source: 'name', target: 'name', transform: 'trim' },
        { source: 'domain', target: 'domain', transform: 'trim_lower' },
      ],
    },
  ],
  validation: {
    id: '00000000-0000-4000-8000-0000000000a2',
    validation_hash: 'f02c-validation',
    status: 'VALID',
    parsed: 2,
    valid: 2,
    quarantined: 0,
    skipped: 0,
    unresolved_relations: 0,
    warnings: [],
    errors: [],
  },
  reconciliation: {
    import_id: '',
    parsed: 2,
    imported: 2,
    quarantined: 0,
    explicitly_skipped: 0,
    relations_created: 0,
    unresolved_relations: 0,
    complete: true,
  },
  objects: [
    { type_key: 'company', data: { external_id: 'co-001', name: 'Acme Growth', domain: 'acme.example' } },
    { type_key: 'company', data: { external_id: 'co-002', name: 'Beacon Labs', domain: 'beacon.example' } },
  ],
};

const F02_CONTACTS: MockFixture = {
  key: 'f02_contacts.csv',
  filename: 'f02_contacts.csv',
  displayName: 'F02 sample: contacts CSV',
  description: 'Contact records with a company id column.',
  sizeBytes: 180,
  profile: {
    artifact_sha256: 'f02b'.padEnd(64, '0'),
    parser_version: 'mock-parser-0.1',
    tables: [
      {
        key: 'contacts',
        row_count: 4,
        columns: [
          ...CONTACT_COLUMNS,
          {
            name: 'CompanyID',
            inferred_type: 'string',
            null_ratio: 0.25,
            unique_ratio: 0.5,
            evidence: ['One row has an empty value. Values match company ids like co-001.'],
          },
        ],
        key_candidates: ['Email', 'contact_id'],
        relation_candidates: [
          {
            source_column: 'CompanyID',
            target_table: 'companies',
            target_column: 'external_id',
            overlap_ratio: 0.75,
            confidence: 0.86,
            evidence: ['3 of 4 values match company_id values in the companies table.', 'Header name contains ID.'],
          },
        ],
      },
    ],
    warnings: [],
  },
  suggestedMappings: [
    {
      ...baseMapping('contacts', 'contact'),
      key: ['email'],
      fields: [
        { source: 'contact_id', target: 'external_id', transform: 'identity' },
        { source: 'Full Name', target: 'name', transform: 'trim' },
        { source: 'Email', target: 'email', transform: 'trim_lower' },
        { source: 'Stage', target: 'lifecycle_stage', transform: 'map_enum' },
      ],
      relationships: [
        {
          source_field: 'CompanyID',
          target_type: 'company',
          lookup_field: 'external_id',
          relation_type: 'contact_company',
          on_missing: 'quarantine',
        },
      ],
    },
  ],
  validation: {
    id: '00000000-0000-4000-8000-0000000000a3',
    validation_hash: 'f02t-validation',
    status: 'VALID',
    parsed: 4,
    valid: 4,
    quarantined: 0,
    skipped: 0,
    unresolved_relations: 0,
    warnings: [],
    errors: [],
  },
  reconciliation: {
    import_id: '',
    parsed: 4,
    imported: 4,
    quarantined: 0,
    explicitly_skipped: 0,
    relations_created: 3,
    unresolved_relations: 0,
    complete: true,
  },
  objects: [
    { type_key: 'contact', data: { external_id: 'ct-001', name: 'Alice Chen', email: 'alice@acme.example', lifecycle_stage: 'new', company_external_id: 'co-001' } },
    { type_key: 'contact', data: { external_id: 'ct-002', name: 'Bob Jones', email: 'bob@acme.example', lifecycle_stage: 'qualified', company_external_id: 'co-001' } },
    { type_key: 'contact', data: { external_id: 'ct-003', name: 'Cara West', email: 'cara@beacon.example', lifecycle_stage: 'new', company_external_id: 'co-002' } },
    { type_key: 'contact', data: { external_id: 'ct-004', name: 'Daniel Moss', email: 'daniel@solo.example', lifecycle_stage: 'new' } },
  ],
};

// F02 as one two-table artifact, offered as a demo so the wizard can show
// multi-table inspect and per-table mapping.
const F02_DEMO: MockFixture = {
  key: 'f02-demo',
  filename: 'f02-demo.csv',
  displayName: 'F02 sample: companies and contacts',
  description: 'Two tables in one file: companies and contacts with links.',
  sizeBytes: 320,
  profile: {
    artifact_sha256: 'f02d'.padEnd(64, '0'),
    parser_version: 'mock-parser-0.1',
    tables: [
      {
        key: 'companies',
        row_count: 2,
        columns: [
          { name: 'company_id', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['All values are unique ids like co-001.'] },
          { name: 'name', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Company names, all unique.'] },
          { name: 'domain', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Values look like hostnames.'] },
        ],
        key_candidates: ['company_id'],
        relation_candidates: [],
      },
      {
        key: 'contacts',
        row_count: 4,
        columns: [
          ...CONTACT_COLUMNS,
          {
            name: 'CompanyID',
            inferred_type: 'string',
            null_ratio: 0.25,
            unique_ratio: 0.5,
            evidence: ['One row has an empty value. Values match company ids like co-001.'],
          },
        ],
        key_candidates: ['Email', 'contact_id'],
        relation_candidates: [
          {
            source_column: 'CompanyID',
            target_table: 'companies',
            target_column: 'company_id',
            overlap_ratio: 0.75,
            confidence: 0.86,
            evidence: ['3 of 4 values match company_id values in the companies table.', 'Header name contains ID.'],
          },
        ],
      },
    ],
    warnings: [],
  },
  suggestedMappings: [
    {
      ...baseMapping('companies', 'company'),
      key: ['external_id'],
      fields: [
        { source: 'company_id', target: 'external_id', transform: 'identity' },
        { source: 'name', target: 'name', transform: 'trim' },
        { source: 'domain', target: 'domain', transform: 'trim_lower' },
      ],
    },
    {
      ...baseMapping('contacts', 'contact'),
      key: ['email'],
      fields: [
        { source: 'contact_id', target: 'external_id', transform: 'identity' },
        { source: 'Full Name', target: 'name', transform: 'trim' },
        { source: 'Email', target: 'email', transform: 'trim_lower' },
        { source: 'Stage', target: 'lifecycle_stage', transform: 'map_enum' },
      ],
      relationships: [
        {
          source_field: 'CompanyID',
          target_type: 'company',
          lookup_field: 'external_id',
          relation_type: 'contact_company',
          on_missing: 'quarantine',
        },
      ],
    },
  ],
  validation: {
    id: '00000000-0000-4000-8000-0000000000a4',
    validation_hash: 'f02d-validation',
    status: 'VALID',
    parsed: 6,
    valid: 6,
    quarantined: 0,
    skipped: 0,
    unresolved_relations: 0,
    warnings: [],
    errors: [],
  },
  reconciliation: {
    import_id: '',
    parsed: 6,
    imported: 6,
    quarantined: 0,
    explicitly_skipped: 0,
    relations_created: 3,
    unresolved_relations: 0,
    complete: true,
  },
  objects: [
    { type_key: 'company', data: { external_id: 'co-001', name: 'Acme Growth', domain: 'acme.example' } },
    { type_key: 'company', data: { external_id: 'co-002', name: 'Beacon Labs', domain: 'beacon.example' } },
    { type_key: 'contact', data: { external_id: 'ct-001', name: 'Alice Chen', email: 'alice@acme.example', lifecycle_stage: 'new', company_external_id: 'co-001' } },
    { type_key: 'contact', data: { external_id: 'ct-002', name: 'Bob Jones', email: 'bob@acme.example', lifecycle_stage: 'qualified', company_external_id: 'co-001' } },
    { type_key: 'contact', data: { external_id: 'ct-003', name: 'Cara West', email: 'cara@beacon.example', lifecycle_stage: 'new', company_external_id: 'co-002' } },
    { type_key: 'contact', data: { external_id: 'ct-004', name: 'Daniel Moss', email: 'daniel@solo.example', lifecycle_stage: 'new' } },
  ],
};

const F04: MockFixture = {
  key: 'f04_orphan_contacts.csv',
  filename: 'f04_orphan_contacts.csv',
  displayName: 'F04 sample: contact with missing company',
  description: 'One contact points to a company id that does not exist.',
  sizeBytes: 74,
  profile: {
    artifact_sha256: 'f04'.padEnd(64, '0'),
    parser_version: 'mock-parser-0.1',
    tables: [
      {
        key: 'contacts',
        row_count: 1,
        columns: [
          { name: 'contact_id', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Single unique id.'] },
          { name: 'Full Name', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Single value.'] },
          { name: 'Email', inferred_type: 'email', null_ratio: 0, unique_ratio: 1, evidence: ['Matches the email pattern.'] },
          { name: 'CompanyID', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Value co-999 has no match in known companies.'] },
        ],
        key_candidates: ['Email', 'contact_id'],
        relation_candidates: [
          {
            source_column: 'CompanyID',
            target_table: 'companies',
            target_column: 'external_id',
            overlap_ratio: 0,
            confidence: 0.4,
            evidence: ['Header looks like a company reference but no company values were found in this file.'],
          },
        ],
      },
    ],
    warnings: [],
  },
  suggestedMappings: [
    {
      ...baseMapping('contacts', 'contact'),
      key: ['email'],
      fields: [
        { source: 'contact_id', target: 'external_id', transform: 'identity' },
        { source: 'Full Name', target: 'name', transform: 'trim' },
        { source: 'Email', target: 'email', transform: 'trim_lower' },
      ],
      relationships: [
        {
          source_field: 'CompanyID',
          target_type: 'company',
          lookup_field: 'external_id',
          relation_type: 'contact_company',
          on_missing: 'quarantine',
        },
      ],
    },
  ],
  validation: {
    id: '00000000-0000-4000-8000-0000000000a5',
    validation_hash: 'f04-validation',
    status: 'WARNINGS',
    parsed: 1,
    valid: 1,
    quarantined: 0,
    skipped: 0,
    unresolved_relations: 1,
    warnings: ['MISSING_RELATION_TARGET'],
    warning_counts: { MISSING_RELATION_TARGET: 1 },
    errors: [],
  },
  reconciliation: {
    import_id: '',
    parsed: 1,
    imported: 1,
    quarantined: 0,
    explicitly_skipped: 0,
    relations_created: 0,
    unresolved_relations: 1,
    complete: true,
  },
  objects: [
    { type_key: 'contact', data: { external_id: 'ct-005', name: 'Evan Park', email: 'evan@sample.example' } },
  ],
};

const F05_LATIN1: MockFixture = {
  key: 'f05_latin1_contacts.csv',
  filename: 'f05_latin1_contacts.csv',
  displayName: 'F05 sample: Latin-1 encoded contacts',
  description: 'Contacts CSV saved in Latin-1. Needs an encoding acknowledgement.',
  sizeBytes: 110,
  profile: {
    artifact_sha256: 'f05'.padEnd(64, '0'),
    parser_version: 'mock-parser-0.1',
    tables: [contactTable({ row_count: 2 })],
    warnings: ['ENCODING_NOT_UTF8'],
  },
  suggestedMappings: [
    {
      ...baseMapping('contacts', 'contact'),
      fields: [
        { source: 'contact_id', target: 'external_id', transform: 'identity' },
        { source: 'Full Name', target: 'name', transform: 'trim' },
        { source: 'Email', target: 'email', transform: 'trim_lower' },
        { source: 'Stage', target: 'lifecycle_stage', transform: 'map_enum' },
      ],
    },
  ],
  validation: {
    id: '00000000-0000-4000-8000-0000000000a6',
    validation_hash: 'f05-validation',
    status: 'WARNINGS',
    parsed: 2,
    valid: 2,
    quarantined: 0,
    skipped: 0,
    unresolved_relations: 0,
    warnings: ['ENCODING_NOT_UTF8'],
    warning_counts: { ENCODING_NOT_UTF8: 1 },
    errors: [],
  },
  reconciliation: {
    import_id: '',
    parsed: 2,
    imported: 2,
    quarantined: 0,
    explicitly_skipped: 0,
    relations_created: 0,
    unresolved_relations: 0,
    complete: true,
  },
  objects: [
    { type_key: 'contact', data: { external_id: 'ct-101', name: 'José Müller', email: 'jose@umlaut.example' } },
    { type_key: 'contact', data: { external_id: 'ct-102', name: 'Zoë Ångström', email: 'zoe@umlaut.example' } },
  ],
};

const F11: MockFixture = {
  key: 'f11_contacts.json',
  filename: 'f11_contacts.json',
  displayName: 'F11 sample: nested contacts JSON',
  description: 'Nested JSON. Array columns cannot be mapped.',
  sizeBytes: 640,
  profile: {
    artifact_sha256: 'f11'.padEnd(64, '0'),
    parser_version: 'mock-parser-0.1',
    tables: [
      {
        key: 'contacts',
        row_count: 3,
        columns: [
          { name: 'id', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Unique ids like ct-401.'] },
          { name: 'name', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Person names.'] },
          { name: 'email', inferred_type: 'email', null_ratio: 0, unique_ratio: 1, evidence: ['All values match the email pattern.'] },
          { name: 'company.id', inferred_type: 'string', null_ratio: 0.33, unique_ratio: 0.67, evidence: ['Flattened from nested company objects. One row has company null.'] },
          { name: 'company.name', inferred_type: 'string', null_ratio: 0.33, unique_ratio: 0.67, evidence: ['Flattened from nested company objects.'] },
          { name: 'address.city', inferred_type: 'string', null_ratio: 0.33, unique_ratio: 0.67, evidence: ['Flattened from nested address objects.'] },
          {
            name: 'tags',
            inferred_type: 'array',
            null_ratio: 0,
            unique_ratio: 0.33,
            evidence: ['Values are JSON arrays. Arrays are reported as array and cannot be mapped to a scalar field (ARRAY_NOT_SCALAR).'],
          },
        ],
        key_candidates: ['id', 'email'],
        relation_candidates: [
          {
            source_column: 'company.id',
            target_table: 'companies',
            target_column: 'external_id',
            overlap_ratio: 0.67,
            confidence: 0.72,
            evidence: ['Values look like company ids from nested objects.'],
          },
        ],
      },
    ],
    warnings: ['ARRAY_NOT_SCALAR'],
  },
  suggestedMappings: [
    {
      ...baseMapping('contacts', 'contact'),
      key: ['email'],
      fields: [
        { source: 'id', target: 'external_id', transform: 'identity' },
        { source: 'name', target: 'name', transform: 'trim' },
        { source: 'email', target: 'email', transform: 'trim_lower' },
      ],
      relationships: [
        {
          source_field: 'company.id',
          target_type: 'company',
          lookup_field: 'external_id',
          relation_type: 'contact_company',
          on_missing: 'quarantine',
        },
      ],
    },
  ],
  validation: {
    id: '00000000-0000-4000-8000-0000000000a7',
    validation_hash: 'f11-validation',
    status: 'WARNINGS',
    parsed: 3,
    valid: 3,
    quarantined: 0,
    skipped: 0,
    unresolved_relations: 0,
    warnings: ['ARRAY_NOT_SCALAR'],
    warning_counts: { ARRAY_NOT_SCALAR: 1 },
    unmapped_columns: ['company.name', 'address.city', 'tags'],
    errors: [],
  },
  reconciliation: {
    import_id: '',
    parsed: 3,
    imported: 3,
    quarantined: 0,
    explicitly_skipped: 0,
    relations_created: 2,
    unresolved_relations: 0,
    complete: true,
  },
  objects: [
    { type_key: 'contact', data: { external_id: 'ct-401', name: 'Nadia Field', email: 'nadia@nested.example', company_external_id: 'co-401' } },
    { type_key: 'contact', data: { external_id: 'ct-402', name: 'Omar Grant', email: 'omar@nested.example', company_external_id: 'co-401' } },
    { type_key: 'contact', data: { external_id: 'ct-403', name: 'Pia Holt', email: 'pia@nested.example' } },
  ],
};

const F11_MALFORMED: MockFixture = {
  key: 'f11_malformed.json',
  filename: 'f11_malformed.json',
  displayName: 'F11 error sample: malformed JSON',
  description: 'Broken JSON file. The import fails with INVALID_JSON.',
  sizeBytes: 40,
  profileError: {
    status: 422,
    code: 'INVALID_JSON',
    message: 'The file is not valid JSON. Check the file and try again.',
  },
  profile: {
    artifact_sha256: 'f11e'.padEnd(64, '0'),
    parser_version: 'mock-parser-0.1',
    tables: [],
    warnings: [],
  },
  suggestedMappings: [],
  validation: {
    id: '00000000-0000-4000-8000-0000000000a8',
    validation_hash: 'f11m-validation',
    status: 'FAILED',
    parsed: 0,
    valid: 0,
    quarantined: 0,
    skipped: 0,
    unresolved_relations: 0,
    warnings: [],
    errors: [],
  },
  reconciliation: {
    import_id: '',
    parsed: 0,
    imported: 0,
    quarantined: 0,
    explicitly_skipped: 0,
    relations_created: 0,
    unresolved_relations: 0,
    complete: false,
  },
};


const F03: MockFixture = {
  key: 'f03_duplicates.csv',
  filename: 'f03_duplicates.csv',
  displayName: 'F03 sample: duplicate emails',
  description: 'Two contacts share one email. The second row is set aside.',
  sizeBytes: 88,
  profile: {
    artifact_sha256: 'f03'.padEnd(64, '0'),
    parser_version: 'mock-parser-0.1',
    tables: [
      contactTable({
        row_count: 2,
        columns: [
          { name: 'contact_id', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['All values are unique ids.'] },
          { name: 'Full Name', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Names differ between the two rows.'] },
          {
            name: 'Email',
            inferred_type: 'email',
            null_ratio: 0,
            unique_ratio: 0.5,
            evidence: ['Both values normalize to the same email address.'],
          },
        ],
        key_candidates: ['contact_id'],
      }),
    ],
    warnings: [],
  },
  suggestedMappings: [
    {
      ...baseMapping('contacts', 'contact'),
      key: ['email'],
      fields: [
        { source: 'contact_id', target: 'external_id', transform: 'identity' },
        { source: 'Full Name', target: 'name', transform: 'trim' },
        { source: 'Email', target: 'email', transform: 'trim_lower' },
      ],
    },
  ],
  validation: {
    id: '00000000-0000-4000-8000-0000000000a9',
    validation_hash: 'f03-validation',
    status: 'WARNINGS',
    parsed: 2,
    valid: 1,
    quarantined: 1,
    skipped: 0,
    unresolved_relations: 0,
    warnings: [],
    warning_counts: {},
    errors: [
      {
        table_key: 'contacts',
        row_number: 2,
        error_code: 'DUPLICATE_KEY',
        field: 'email',
        remediation: 'Two rows share the same email. Keep one row or change the email address.',
      } as unknown as Record<string, never>,
    ],
  },
  reconciliation: {
    import_id: '',
    parsed: 2,
    imported: 1,
    quarantined: 1,
    explicitly_skipped: 0,
    relations_created: 0,
    unresolved_relations: 0,
    complete: true,
  },
  objects: [
    { type_key: 'contact', data: { external_id: 'ct-001', name: 'Alice Chen', email: 'alice@acme.example' } },
  ],
  rejectedRows: [
    {
      table_key: 'contacts',
      row_number: 2,
      error_code: 'DUPLICATE_KEY',
      remediation: 'Two rows share the same email. Keep one row or change the email address.',
    },
  ],
};

const F06: MockFixture = {
  key: 'f06_formula_contacts.csv',
  filename: 'f06_formula_contacts.csv',
  displayName: 'F06 sample: formula-like values',
  description: 'Cells start with = + - @. They are stored as text, never run.',
  sizeBytes: 180,
  profile: {
    artifact_sha256: 'f06'.padEnd(64, '0'),
    parser_version: 'mock-parser-0.1',
    tables: [
      {
        key: 'contacts',
        row_count: 3,
        columns: [
          { name: 'contact_id', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['All values are unique ids.'] },
          { name: 'Full Name', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Some values start with = + or -.'] },
          { name: 'Email', inferred_type: 'email', null_ratio: 0, unique_ratio: 1, evidence: ['All values match the email pattern.'] },
          { name: 'Notes', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Free text notes.'] },
          {
            name: '=1+1',
            inferred_type: 'string',
            null_ratio: 0,
            unique_ratio: 0,
            evidence: ['The header itself looks like a formula. It stays unmapped.'],
          },
        ],
        key_candidates: ['Email', 'contact_id'],
        relation_candidates: [],
      },
    ],
    warnings: ['FORMULA_LIKE_VALUE'],
  },
  suggestedMappings: [
    {
      ...baseMapping('contacts', 'contact'),
      key: ['email'],
      fields: [
        { source: 'contact_id', target: 'external_id', transform: 'identity' },
        { source: 'Full Name', target: 'name', transform: 'trim' },
        { source: 'Email', target: 'email', transform: 'trim_lower' },
        { source: 'Notes', target: 'notes', transform: 'identity' },
      ],
    },
  ],
  validation: {
    id: '00000000-0000-4000-8000-0000000000b0',
    validation_hash: 'f06-validation',
    status: 'WARNINGS',
    parsed: 3,
    valid: 3,
    quarantined: 0,
    skipped: 0,
    unresolved_relations: 0,
    warnings: ['FORMULA_LIKE_VALUE'],
    warning_counts: { FORMULA_LIKE_VALUE: 4 },
    unmapped_columns: ['=1+1'],
    errors: [],
  },
  reconciliation: {
    import_id: '',
    parsed: 3,
    imported: 3,
    quarantined: 0,
    explicitly_skipped: 0,
    relations_created: 0,
    unresolved_relations: 0,
    complete: true,
  },
  objects: [
    { type_key: 'contact', data: { external_id: 'ct-201', name: '=HYPERLINK("http://evil.example","click")', email: 'hyper@inject.example', notes: 'plain note' } },
    { type_key: 'contact', data: { external_id: 'ct-202', name: '+Plus Person', email: 'plus@inject.example', notes: '@SUM(A1:A9)' } },
    { type_key: 'contact', data: { external_id: 'ct-203', name: 'Minus Person', email: 'minus@inject.example', notes: '-2+3' } },
  ],
};

const BULK_CONTACTS: MockFixture = {
  key: 'bulk_contacts.csv',
  filename: 'bulk_contacts.csv',
  displayName: 'Bulk sample: 45 contacts',
  description: 'A larger synthetic file for paging through the contacts list.',
  sizeBytes: 2400,
  profile: {
    artifact_sha256: 'b01'.padEnd(64, '0'),
    parser_version: 'mock-parser-0.1',
    tables: [
      {
        key: 'contacts',
        row_count: 45,
        columns: [
          { name: 'contact_id', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['All values are unique ids.'] },
          { name: 'Full Name', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Generated names, all unique.'] },
          { name: 'Email', inferred_type: 'email', null_ratio: 0, unique_ratio: 1, evidence: ['All values match the email pattern.'] },
        ],
        key_candidates: ['Email', 'contact_id'],
        relation_candidates: [],
      },
    ],
    warnings: [],
  },
  suggestedMappings: [
    {
      ...baseMapping('contacts', 'contact'),
      key: ['email'],
      fields: [
        { source: 'contact_id', target: 'external_id', transform: 'identity' },
        { source: 'Full Name', target: 'name', transform: 'trim' },
        { source: 'Email', target: 'email', transform: 'trim_lower' },
      ],
    },
  ],
  validation: {
    id: '00000000-0000-4000-8000-0000000000b1',
    validation_hash: 'bulk-validation',
    status: 'VALID',
    parsed: 45,
    valid: 45,
    quarantined: 0,
    skipped: 0,
    unresolved_relations: 0,
    warnings: [],
    errors: [],
  },
  reconciliation: {
    import_id: '',
    parsed: 45,
    imported: 45,
    quarantined: 0,
    explicitly_skipped: 0,
    relations_created: 0,
    unresolved_relations: 0,
    complete: true,
  },
  objects: Array.from({ length: 45 }, (_, index) => {
    const n = index + 1;
    const padded = String(n).padStart(3, '0');
    return {
      type_key: 'contact' as const,
      data: {
        external_id: `bulk-${padded}`,
        name: `Bulk Contact ${padded}`,
        email: `bulk${padded}@example.com`,
      },
    };
  }),
};


const BULK_ERRORS: MockFixture = {
  key: 'bulk_errors.csv',
  filename: 'bulk_errors.csv',
  displayName: 'Bulk sample: rows with problems',
  description: 'Hidden fixture with many rejected rows for paging tests.',
  sizeBytes: 1200,
  hidden: true,
  profile: {
    artifact_sha256: 'e01'.padEnd(64, '0'),
    parser_version: 'mock-parser-0.1',
    tables: [
      contactTable({
        row_count: 35,
        columns: [
          { name: 'contact_id', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['All values are unique ids.'] },
          { name: 'Full Name', inferred_type: 'string', null_ratio: 0, unique_ratio: 1, evidence: ['Names differ between rows.'] },
          { name: 'Email', inferred_type: 'email', null_ratio: 0, unique_ratio: 0.8, evidence: ['Some values repeat.'] },
        ],
        key_candidates: ['Email', 'contact_id'],
      }),
    ],
    warnings: [],
  },
  suggestedMappings: [
    {
      ...baseMapping('contacts', 'contact'),
      key: ['email'],
      fields: [
        { source: 'contact_id', target: 'external_id', transform: 'identity' },
        { source: 'Full Name', target: 'name', transform: 'trim' },
        { source: 'Email', target: 'email', transform: 'trim_lower' },
      ],
    },
  ],
  validation: {
    id: '00000000-0000-4000-8000-0000000000b2',
    validation_hash: 'bulkerr-validation',
    status: 'WARNINGS',
    parsed: 35,
    valid: 5,
    quarantined: 30,
    skipped: 0,
    unresolved_relations: 0,
    warnings: [],
    warning_counts: {},
    errors: Array.from({ length: 30 }, (_, index) => ({
      table_key: 'contacts',
      row_number: index + 2,
      error_code: 'DUPLICATE_KEY',
      field: 'email',
      remediation: 'Two rows share the same email. Keep one row or change the email address.',
    })) as unknown as Record<string, never>[],
  },
  reconciliation: {
    import_id: '',
    parsed: 35,
    imported: 5,
    quarantined: 30,
    explicitly_skipped: 0,
    relations_created: 0,
    unresolved_relations: 0,
    complete: true,
  },
  objects: Array.from({ length: 5 }, (_, index) => {
    const n = index + 1;
    return {
      type_key: 'contact' as const,
      data: {
        external_id: `err-${n}`,
        name: `Kept Contact ${n}`,
        email: `kept${n}@example.com`,
      },
    };
  }),
  rejectedRows: Array.from({ length: 30 }, (_, index) => ({
    table_key: 'contacts',
    row_number: index + 6,
    error_code: 'DUPLICATE_KEY',
    remediation: 'Two rows share the same email. Keep one row or change the email address.',
  })),
};

export const FIXTURES: MockFixture[] = [
  F01,
  F02_COMPANIES,
  F02_CONTACTS,
  F02_DEMO,
  F03,
  F04,
  F05_LATIN1,
  F06,
  F11,
  F11_MALFORMED,
  BULK_CONTACTS,
  BULK_ERRORS,
];

export function fixtureByKey(key: string): MockFixture | undefined {
  return FIXTURES.find((fixture) => fixture.key === key);
}

export function fixtureByFilename(filename: string): MockFixture | undefined {
  return FIXTURES.find((fixture) => fixture.filename === filename);
}
