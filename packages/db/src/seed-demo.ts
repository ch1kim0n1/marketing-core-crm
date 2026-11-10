// Demo workspace (decision D-006): synthetic marketing agency data for showing the CRM.
// Invented names, reserved example domains, never customer data. Deterministic, so every
// run of a fresh database gives the same workspace. Safe to run twice: it stops when it
// finds objects tagged source_ref.demo.
//
//   node packages/db/src/seed-demo.ts            (needs DATABASE_URL, MIGRATION_DATABASE_URL)
//   DEMO_TENANT_SLUG=tenant-a to pick the tenant (default tenant-a)
import { Client } from 'pg';

import { createDb } from './db.ts';
import { envOr, isMainModule, loadDotEnv } from './env.ts';

// Small deterministic generator (mulberry32).
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIRST = ['Ava', 'Noah', 'Mia', 'Liam', 'Zoe', 'Ethan', 'Ivy', 'Lucas', 'Nora', 'Owen', 'Ruby', 'Theo', 'Elena', 'Marco', 'Priya', 'Jonas', 'Amara', 'Felix', 'Hana', 'Diego'];
const LAST = ['Brooks', 'Patel', 'Nguyen', 'Silva', 'Cohen', 'Okafor', 'Larsen', 'Moreau', 'Rossi', 'Tanaka', 'Walsh', 'Novak', 'Haddad', 'Fischer', 'Reyes', 'Lindqvist'];
const COMPANIES: Array<[string, string, string]> = [
  ['Harbor Coffee Roasters', 'harborcoffee.example.com', 'Food and drink'],
  ['Northwind Outfitters', 'northwind-outfit.example.com', 'Retail'],
  ['Brightside Dental', 'brightsidedental.example.com', 'Healthcare'],
  ['Copperleaf Studio', 'copperleaf.example.org', 'Design'],
  ['Summit Fitness Club', 'summitfit.example.com', 'Fitness'],
  ['Blue Fern Bakery', 'bluefern.example.com', 'Food and drink'],
  ['Lantern Legal', 'lanternlegal.example.org', 'Legal'],
  ['Orchard Realty', 'orchardrealty.example.com', 'Real estate'],
  ['Pixel Pioneers', 'pixelpioneers.example.com', 'Software'],
  ['Granite Home Services', 'granitehome.example.com', 'Home services'],
  ['Maple Street Books', 'maplestreetbooks.example.org', 'Retail'],
  ['Tidewater Travel', 'tidewatertravel.example.com', 'Travel'],
];
const STAGES = ['new', 'qualified', 'proposal', 'won', 'lost'];
const SOURCES = ['referral', 'webinar', 'ads', 'website', 'event'];
const LIFECYCLE = ['subscriber', 'lead', 'qualified', 'customer'];
const ACTIVITY = ['call', 'email', 'meeting', 'note'];

export interface DemoSummary {
  skipped: boolean;
  companies: number;
  contacts: number;
  deals: number;
  leads: number;
  segments: number;
  campaigns: number;
  activities: number;
}

export async function runSeedDemo(
  options: { databaseUrl?: string; migrationUrl?: string; tenantSlug?: string } = {},
): Promise<DemoSummary> {
  const slug = options.tenantSlug ?? process.env['DEMO_TENANT_SLUG'] ?? 'tenant-a';
  const admin = new Client({ connectionString: options.migrationUrl ?? envOr('MIGRATION_DATABASE_URL') });
  await admin.connect();
  let tenantId: string;
  let principalId: string;
  try {
    const t = await admin.query<{ id: string }>('SELECT id FROM public.tenants WHERE slug = $1', [slug]);
    if (t.rows[0] === undefined) throw new Error(`Tenant ${slug} not found. Run db:seed:synthetic first.`);
    tenantId = t.rows[0].id;
    await admin.query(`SELECT set_config('app.tenant_id', $1, false)`, [tenantId]);
    const p = await admin.query<{ id: string }>(
      'SELECT id FROM public.principals WHERE tenant_id = $1 ORDER BY created_at LIMIT 1',
      [tenantId],
    );
    if (p.rows[0] === undefined) throw new Error(`Tenant ${slug} has no principal. Run db:seed:synthetic first.`);
    principalId = p.rows[0].id;
  } finally {
    await admin.end();
  }

  const db = createDb({ databaseUrl: options.databaseUrl ?? envOr('DATABASE_URL') });
  const ctx = { tenantId, principalId, requestId: 'seed-demo', capabilities: new Set<never>() };
  const rand = rng(20261110);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)] as T;
  const demoRef = (n: number) => ({ demo: true, seed: 'seed-demo.v1', n });

  try {
    return await db.uow.withTenant(ctx, async (tx) => {
      const types = new Map<string, string>();
      for (const type of await db.objectTypes.listPublished(tx)) {
        const have = types.get(type.key);
        if (have === undefined) types.set(type.key, type.id);
      }
      const need = (key: string): string => {
        const id = types.get(key);
        if (id === undefined) throw new Error(`Object type ${key} is not published. Run db:seed:synthetic first.`);
        return id;
      };
      const relTypes = new Map<string, string>();
      for (const key of ['contact_company', 'deal_company', 'deal_contact', 'lead_contact', 'campaign_segment', 'activity_contact']) {
        const rt = await db.imports.getRelationTypeByKey(tx, key);
        if (rt === null) throw new Error(`Relation type ${key} is missing. Run db:seed:synthetic first.`);
        relTypes.set(key, rt.id);
      }

      const already = await db.objects.list(tx, { type_id: need('company'), limit: 100 });
      if (already.items.some((o) => (o.source_ref as { demo?: boolean } | null)?.demo === true)) {
        return { skipped: true, companies: 0, contacts: 0, deals: 0, leads: 0, segments: 0, campaigns: 0, activities: 0 };
      }

      let n = 0;
      const create = (typeKey: string, data: Record<string, unknown>) =>
        db.objects.create(tx, { type_id: need(typeKey), data, source_ref: demoRef(++n) });
      const link = (key: string, source: string, target: string) =>
        db.relations.create(tx, { relation_type_id: relTypes.get(key) as string, source_id: source, target_id: target });

      const companies = [];
      for (const [name, domain, industry] of COMPANIES) {
        companies.push(await create('company', { name, domain, industry }));
      }

      const contacts = [];
      for (let i = 0; i < 120; i += 1) {
        const first = pick(FIRST);
        const last = pick(LAST);
        const company = companies[i % companies.length]!;
        const domain = (company.data as { domain: string }).domain;
        const contact = await create('contact', {
          name: `${first} ${last}`,
          email: `${first}.${last}.${i}@${domain}`.toLowerCase(),
          lifecycle_stage: pick(LIFECYCLE),
          source: pick(SOURCES),
        });
        contacts.push(contact);
        if (rand() < 0.85) await link('contact_company', contact.id, company.id);
      }

      await create('pipeline', {
        name: 'Sales',
        stages: STAGES.map((key, position) => ({ key, name: key[0]!.toUpperCase() + key.slice(1), position })),
      });

      let deals = 0;
      for (let i = 0; i < 40; i += 1) {
        const company = companies[i % companies.length]!;
        const contact = contacts[(i * 3) % contacts.length]!;
        const stage = STAGES[Math.min(STAGES.length - 1, Math.floor(rand() * rand() * 5 + (i % 5 === 0 ? 1 : 0)))]!;
        const month = String(1 + Math.floor(rand() * 12)).padStart(2, '0');
        const deal = await create('deal', {
          title: `${(company.data as { name: string }).name} retainer`,
          amount_minor: (50 + Math.floor(rand() * 2450)) * 1000,
          currency: 'USD',
          stage,
          expected_close: `2027-${month}-${String(1 + Math.floor(rand() * 27)).padStart(2, '0')}`,
        });
        await link('deal_company', deal.id, company.id);
        await link('deal_contact', deal.id, contact.id);
        deals += 1;
      }

      let leads = 0;
      for (let i = 0; i < 25; i += 1) {
        const lead = await create('lead', {
          status: pick(['new', 'working', 'working', 'won', 'closed']),
          source: pick(SOURCES),
          score: Math.floor(rand() * 100),
        });
        await link('lead_contact', lead.id, contacts[(i * 4 + 1) % contacts.length]!.id);
        leads += 1;
      }

      const segmentFilters: Array<[string, Record<string, unknown>]> = [
        ['Qualified contacts', { op: 'and', clauses: [{ field: 'lifecycle_stage', cmp: 'eq', value: 'qualified' }] }],
        ['Webinar sign-ups', { op: 'and', clauses: [{ field: 'source', cmp: 'eq', value: 'webinar' }] }],
        [
          'Customers with an email',
          { op: 'and', clauses: [{ field: 'lifecycle_stage', cmp: 'eq', value: 'customer' }, { field: 'email', cmp: 'not_null' }] },
        ],
      ];
      const segments = [];
      for (const [name, filter_ast] of segmentFilters) {
        segments.push(await create('segment', { name, filter_ast, target_type: 'contact' }));
      }

      const campaignRows: Array<[string, string, string, number, number]> = [
        ['Spring webinar series', 'webinar', 'active', 1_500_00, 1],
        ['Customer thank-you emails', 'email', 'draft', 400_00, 2],
        ['Local ads test', 'ads', 'completed', 2_000_00, 0],
      ];
      for (const [name, channel, status, budget, segIndex] of campaignRows) {
        const campaign = await create('campaign', {
          name,
          channel,
          status,
          budget_minor: budget,
          currency: 'USD',
          starts_on: '2026-09-01',
          ends_on: '2026-12-15',
        });
        await link('campaign_segment', campaign.id, segments[segIndex]!.id);
      }

      let activities = 0;
      for (let i = 0; i < 30; i += 1) {
        const activity = await create('activity', {
          type: pick(ACTIVITY),
          occurred_at: new Date(Date.UTC(2026, 9, 1 + Math.floor(rand() * 40), 9 + Math.floor(rand() * 8))).toISOString(),
          actor: 'Demo user',
          notes: 'Synthetic demo activity.',
        });
        await link('activity_contact', activity.id, contacts[(i * 5) % contacts.length]!.id);
        activities += 1;
      }

      return {
        skipped: false,
        companies: companies.length,
        contacts: contacts.length,
        deals,
        leads,
        segments: segments.length,
        campaigns: campaignRows.length,
        activities,
      };
    });
  } finally {
    await db.close();
  }
}

if (isMainModule(import.meta.url)) {
  loadDotEnv();
  runSeedDemo()
    .then((summary) => {
      console.log(`db:seed:demo ${JSON.stringify(summary)}`);
    })
    .catch((error: unknown) => {
      console.error(`db:seed:demo failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
