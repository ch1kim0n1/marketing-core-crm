import { createHash } from 'node:crypto';

import type { ReadinessRaw } from '@bc/contracts';
import { describe, expect, it } from 'vitest';

import {
  connectorRedirectUrl,
  connectorStateSha256,
  newConnectorState,
  parseConnectorCallback,
  providerParam,
} from '../../src/connector-routes.ts';
import { scoreReadiness } from '../../src/diagnostics/score.ts';
import { emptyReadinessRaw } from '../fakes/memory-store.ts';
import type { ApiDeps } from '../../src/routes.ts';

// M11c unit tests (contract v15): readiness scoring boundaries and the pure
// connector helpers (state generation, hashing, callback parsing, provider
// param validation, redirect URL resolution).

function rawWith(patch: (raw: ReadinessRaw) => void): ReadinessRaw {
  const raw = emptyReadinessRaw();
  // One member keeps the count metrics scored; tests that want the empty
  // tenant pass members.total = 0 explicitly.
  raw.members.total = 1;
  raw.contacts.total = 1000;
  raw.deals.total = 1000;
  raw.deals.open = 1000;
  raw.records_total = 2000;
  patch(raw);
  return raw;
}

function metricLevel(raw: ReadinessRaw, areaKey: string, metricKey: string): number | null {
  const area = scoreReadiness(raw).areas.find((entry) => entry.key === areaKey);
  const metric = area?.metrics.find((entry) => entry.key === metricKey);
  return metric?.level ?? null;
}

function metricValue(raw: ReadinessRaw, areaKey: string, metricKey: string): number | null {
  const area = scoreReadiness(raw).areas.find((entry) => entry.key === areaKey);
  const metric = area?.metrics.find((entry) => entry.key === metricKey);
  return metric?.value ?? null;
}

describe('scoreReadiness percent thresholds', () => {
  // contacts_with_email: with_email / contacts.total on a 1000 base, so the
  // count is the percent times 10.
  const cases: Array<[number, number]> = [
    [490, 1], // 49.0%
    [499, 1], // 49.9%, just below 50
    [500, 2], // 50.0%
    [501, 2], // 50.1%
    [699, 2], // 69.9%, just below 70
    [700, 3], // 70.0%
    [849, 3], // 84.9%, just below 85
    [850, 4], // 85.0%
    [949, 4], // 94.9%, just below 95
    [950, 5], // 95.0%
    [1000, 5], // 100%
  ];
  it.each(cases)('contacts_with_email at %i of 1000 scores level %i', (withEmail, level) => {
    const raw = rawWith((r) => {
      r.contacts.with_email = withEmail;
      r.contacts.with_name = withEmail;
      r.contacts.valid_email = withEmail;
      r.contacts.with_company = withEmail;
      r.contacts.ready_for_questions = withEmail;
    });
    expect(metricLevel(raw, 'data_quality', 'contacts_with_email')).toBe(level);
  });
});

describe('scoreReadiness remaining percent metrics', () => {
  it('emails_valid uses with_email as the denominator and is null without emails', () => {
    const noEmails = rawWith((r) => {
      r.contacts.with_email = 0;
      r.contacts.valid_email = 0;
    });
    expect(metricLevel(noEmails, 'data_quality', 'emails_valid')).toBeNull();
    expect(metricValue(noEmails, 'data_quality', 'emails_valid')).toBeNull();

    const half = rawWith((r) => {
      r.contacts.with_email = 1000;
      r.contacts.valid_email = 500; // 50.0%
    });
    expect(metricLevel(half, 'data_quality', 'emails_valid')).toBe(2);
    expect(metricValue(half, 'data_quality', 'emails_valid')).toBe(50);
  });

  it('contacts_with_name and contacts_with_company share the standard table', () => {
    const raw = rawWith((r) => {
      r.contacts.with_name = 700; // 70.0% -> 3
      r.contacts.with_company = 850; // 85.0% -> 4
    });
    expect(metricLevel(raw, 'data_quality', 'contacts_with_name')).toBe(3);
    expect(metricLevel(raw, 'relationships', 'contacts_with_company')).toBe(4);
  });

  it('deals_with_contact uses deals.total as the denominator', () => {
    const raw = rawWith((r) => {
      r.deals.with_contact = 950; // 95.0% of 1000 -> 5
    });
    expect(metricLevel(raw, 'relationships', 'deals_with_contact')).toBe(5);
  });

  it('records_ready_for_questions combines contacts and deals', () => {
    const raw = rawWith((r) => {
      r.contacts.ready_for_questions = 500; // 50% of 1000
      r.deals.ready_for_questions = 500; // 50% of 1000 -> total 1000/2000 = 50% -> 2
    });
    expect(metricLevel(raw, 'ai_readiness', 'records_ready_for_questions')).toBe(2);
  });

  it('records_ready_for_questions is null when there are no contacts or deals', () => {
    const raw = rawWith((r) => {
      r.contacts.total = 0;
      r.deals.total = 0;
    });
    expect(metricLevel(raw, 'ai_readiness', 'records_ready_for_questions')).toBeNull();
  });
});

describe('scoreReadiness lower-is-better metrics', () => {
  it('duplicate_emails: 0 -> 5, <= 1 -> 4, <= 3 -> 3, <= 8 -> 2, else 1', () => {
    const levelFor = (rows: number) =>
      metricLevel(
        rawWith((r) => {
          r.contacts.duplicate_email_rows = rows;
        }),
        'data_quality',
        'duplicate_emails',
      );
    expect(levelFor(0)).toBe(5); // 0.0%
    expect(levelFor(10)).toBe(4); // 1.0%
    expect(levelFor(11)).toBe(3); // 1.1%
    expect(levelFor(30)).toBe(3); // 3.0%
    expect(levelFor(31)).toBe(2); // 3.1%
    expect(levelFor(80)).toBe(2); // 8.0%
    expect(levelFor(81)).toBe(1); // 8.1%
  });

  it('stale_open_deals: 0 -> 5, <= 5 -> 4, <= 15 -> 3, <= 30 -> 2, else 1', () => {
    const levelFor = (rows: number) =>
      metricLevel(
        rawWith((r) => {
          r.deals.open_stale_30d = rows;
        }),
        'pipeline_hygiene',
        'stale_open_deals',
      );
    expect(levelFor(0)).toBe(5);
    expect(levelFor(50)).toBe(4); // 5.0%
    expect(levelFor(51)).toBe(3); // 5.1%
    expect(levelFor(150)).toBe(3); // 15.0%
    expect(levelFor(151)).toBe(2); // 15.1%
    expect(levelFor(300)).toBe(2); // 30.0%
    expect(levelFor(301)).toBe(1); // 30.1%
  });

  it('stale_open_deals is null when there are no open deals', () => {
    const raw = rawWith((r) => {
      r.deals.open = 0;
      r.deals.open_stale_30d = 0;
      r.deals.open_with_amount = 0;
      r.deals.open_with_close_date = 0;
    });
    expect(metricLevel(raw, 'pipeline_hygiene', 'stale_open_deals')).toBeNull();
    expect(metricLevel(raw, 'pipeline_hygiene', 'deals_have_amount')).toBeNull();
    expect(metricLevel(raw, 'pipeline_hygiene', 'deals_have_close_date')).toBeNull();
  });
});

describe('scoreReadiness freshness thresholds', () => {
  it('records_touched_90d uses the 70/50/30/15 table', () => {
    const levelFor = (touched: number) =>
      metricLevel(
        rawWith((r) => {
          r.records_total = 1000;
          r.records_touched_90d = touched;
        }),
        'freshness',
        'records_touched_90d',
      );
    expect(levelFor(100)).toBe(1); // 10.0%
    expect(levelFor(149)).toBe(1); // 14.9%, just below 15
    expect(levelFor(150)).toBe(2); // 15.0%
    expect(levelFor(299)).toBe(2); // 29.9%, just below 30
    expect(levelFor(300)).toBe(3); // 30.0%
    expect(levelFor(499)).toBe(3); // 49.9%, just below 50
    expect(levelFor(500)).toBe(4); // 50.0%
    expect(levelFor(699)).toBe(4); // 69.9%, just below 70
    expect(levelFor(700)).toBe(5); // 70.0%
    expect(levelFor(1000)).toBe(5); // 100%
  });

  it('records_touched_90d is null when there are no records', () => {
    const raw = rawWith((r) => {
      r.records_total = 0;
      r.records_touched_90d = 0;
    });
    expect(metricLevel(raw, 'freshness', 'records_touched_90d')).toBeNull();
  });
});

describe('scoreReadiness count metrics and the empty tenant', () => {
  it('managers: >= 2 -> 5, 1 -> 2, 0 -> 1 when members exist', () => {
    const levelFor = (managers: number) =>
      metricLevel(
        rawWith((r) => {
          r.members.managers = managers;
        }),
        'access',
        'managers',
      );
    expect(levelFor(0)).toBe(1);
    expect(levelFor(1)).toBe(2);
    expect(levelFor(2)).toBe(5);
    expect(levelFor(5)).toBe(5);
  });

  it('expired_invitations and idle_api_keys tables', () => {
    const expired = (count: number) =>
      metricLevel(
        rawWith((r) => {
          r.invitations_expired = count;
        }),
        'access',
        'expired_invitations',
      );
    expect(expired(0)).toBe(5);
    expect(expired(1)).toBe(4);
    expect(expired(2)).toBe(4);
    expect(expired(3)).toBe(3);
    expect(expired(50)).toBe(3);

    const idle = (count: number) =>
      metricLevel(
        rawWith((r) => {
          r.api_keys_idle = count;
        }),
        'access',
        'idle_api_keys',
      );
    expect(idle(0)).toBe(5);
    expect(idle(1)).toBe(4);
    expect(idle(3)).toBe(3);
    expect(idle(4)).toBe(2);
    expect(idle(50)).toBe(2);
  });

  it('plans_waiting table', () => {
    const levelFor = (count: number) =>
      metricLevel(
        rawWith((r) => {
          r.agent_plans_waiting_3d = count;
        }),
        'ai_readiness',
        'plans_waiting',
      );
    expect(levelFor(0)).toBe(5);
    expect(levelFor(2)).toBe(4);
    expect(levelFor(3)).toBe(3);
    expect(levelFor(5)).toBe(3);
    expect(levelFor(6)).toBe(2);
  });

  it('count metrics are null when the workspace has no members', () => {
    const raw = rawWith((r) => {
      r.members.total = 0;
      r.members.managers = 0;
      r.invitations_expired = 0;
      r.api_keys_idle = 0;
      r.agent_plans_waiting_3d = 0;
    });
    expect(metricLevel(raw, 'access', 'managers')).toBeNull();
    expect(metricLevel(raw, 'access', 'expired_invitations')).toBeNull();
    expect(metricLevel(raw, 'access', 'idle_api_keys')).toBeNull();
    expect(metricLevel(raw, 'ai_readiness', 'plans_waiting')).toBeNull();
  });
});

describe('scoreReadiness aggregation', () => {
  it('empty raw gives all no_data, overall null and the empty label', () => {
    const scored = scoreReadiness(emptyReadinessRaw());
    expect(scored.overall_level).toBeNull();
    expect(scored.overall_label).toBe('Not enough data yet');
    for (const area of scored.areas) {
      expect(area.level).toBeNull();
      expect(area.recommendation).toBe('no_data');
      if (area.key === 'ai_readiness') {
        expect(area.summary).toBe('Not enough data yet. AI is turned on for this workspace.');
      } else {
        expect(area.summary).toBe('Not enough data yet.');
      }
    }
  });

  it('area level is the floor of the mean of non-null metric levels', () => {
    // data_quality: contacts_with_email 5 (100%), contacts_with_name 5,
    // emails_valid null (no emails), duplicate_emails 4 (1.0%)
    // -> mean (5+5+4)/3 = 4.67 -> 4
    const raw = rawWith((r) => {
      r.contacts.with_email = 1000;
      r.contacts.valid_email = 0; // denominator with_email... keep valid = with_email
      r.contacts.valid_email = 1000;
      r.contacts.with_name = 1000;
      r.contacts.with_company = 1000;
      r.contacts.ready_for_questions = 1000;
      r.contacts.duplicate_email_rows = 10; // 1.0% -> 4
      r.deals.open_with_amount = 1000;
      r.deals.open_with_close_date = 1000;
      r.deals.with_contact = 1000;
      r.deals.ready_for_questions = 1000;
      r.records_touched_90d = 2000;
      r.members.managers = 2;
      r.members.owners = 1;
    });
    const scored = scoreReadiness(raw);
    const dataQuality = scored.areas.find((a) => a.key === 'data_quality');
    expect(dataQuality?.level).toBe(4);
    expect(dataQuality?.recommendation).toBe('leave');
    const pipeline = scored.areas.find((a) => a.key === 'pipeline_hygiene');
    expect(pipeline?.level).toBe(5);
    // (4 + 5 + 5 + 5 + 5 + 5) / 6 = 4.83 -> floor 4
    expect(scored.overall_level).toBe(4);
    expect(scored.overall_label).toBe('Solid');
  });

  it('overall is the floor of the mean of non-null area levels', () => {
    // access area: managers 1 (0 managers of 1 member), expired 5, idle 5
    // -> floor(11/3) = 3 -> 'next'
    const raw = rawWith((r) => {
      r.contacts.with_email = 1000;
      r.contacts.valid_email = 1000;
      r.contacts.with_name = 1000;
      r.contacts.with_company = 1000;
      r.contacts.ready_for_questions = 1000;
      r.deals.open_with_amount = 1000;
      r.deals.open_with_close_date = 1000;
      r.deals.with_contact = 1000;
      r.deals.ready_for_questions = 1000;
      r.records_touched_90d = 2000;
      r.members.managers = 0;
    });
    const scored = scoreReadiness(raw);
    const access = scored.areas.find((a) => a.key === 'access');
    expect(access?.level).toBe(3);
    expect(access?.recommendation).toBe('next');
    // Other five areas are all 5; overall = floor((5*5 + 3)/6) = floor(28/6) = 4
    expect(scored.overall_level).toBe(4);
    expect(scored.overall_label).toBe('Solid');
  });

  it('recommendation mapping: 1-2 fix_now, 3 next, 4-5 leave, null no_data', () => {
    // access metrics: managers 0 -> 1, expired 99 -> 3, idle 99 -> 2
    // mean (1+3+2)/3 = 2 -> fix_now
    const raw = rawWith((r) => {
      r.members.managers = 0;
      r.invitations_expired = 99;
      r.api_keys_idle = 99;
    });
    const access = scoreReadiness(raw).areas.find((a) => a.key === 'access');
    expect(access?.level).toBe(2);
    expect(access?.recommendation).toBe('fix_now');
  });

  it('summary picks the lowest metric and uses its counts', () => {
    const raw = rawWith((r) => {
      // deals_have_amount lowest in pipeline_hygiene: 12 of 40? use 300/1000 = 30%
      r.deals.open_with_amount = 300;
      r.deals.open_with_close_date = 1000;
      // make it the lowest metric overall in its area
    });
    const pipeline = scoreReadiness(raw).areas.find((a) => a.key === 'pipeline_hygiene');
    expect(pipeline?.summary).toBe(
      'Most deals have no amount: 300 of 1000 open deals have one.',
    );
  });

  it('lowest-metric tie keeps the first metric in area order', () => {
    const raw = rawWith((r) => {
      r.contacts.with_email = 0; // level 1
      r.contacts.with_name = 0; // level 1
      r.contacts.valid_email = 0; // null (denominator 0)
      r.contacts.with_company = 0;
    });
    const dataQuality = scoreReadiness(raw).areas.find((a) => a.key === 'data_quality');
    expect(dataQuality?.summary).toBe('Most contacts have no email: 0 of 1000 contacts have one.');
  });
});

describe('connector route helpers', () => {
  it('newConnectorState is random and base64url', () => {
    const a = newConnectorState();
    const b = newConnectorState();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('connectorStateSha256 matches sha256 hex of the state', () => {
    const state = 'a'.repeat(43);
    expect(connectorStateSha256(state)).toBe(
      createHash('sha256').update(state, 'utf8').digest('hex'),
    );
  });

  it('parseConnectorCallback accepts state and code only', () => {
    const state = 's'.repeat(43);
    expect(parseConnectorCallback({ state, code: 'c' })).toEqual({
      state,
      code: 'c',
    });
    expect(() => parseConnectorCallback({ state, code: undefined })).toThrow();
    expect(() => parseConnectorCallback({ state, code: 'c', extra: 1 })).toThrow();
    expect(() => parseConnectorCallback('nope')).toThrow();
    expect(() => parseConnectorCallback({ state: 'short', code: 'c' })).toThrow();
    expect(() => parseConnectorCallback({ state: '', code: 'c' })).toThrow();
  });

  it('providerParam validates against the provider list', () => {
    expect(providerParam({ provider: 'hubspot' })).toBe('hubspot');
    expect(providerParam({ provider: 'pipedrive' })).toBe('pipedrive');
    expect(() => providerParam({ provider: 'salesforce' })).toThrow();
    expect(() => providerParam({})).toThrow();
  });

  it('connectorRedirectUrl prefers connectorConfig then webPublicUrl', () => {
    const deps = {
      connectorConfig: { redirectUrl: 'https://app.test/custom/callback' },
      webPublicUrl: 'https://app.test',
    } as unknown as ApiDeps;
    expect(connectorRedirectUrl(deps)).toBe('https://app.test/custom/callback');
    const deps2 = { webPublicUrl: 'https://app.test/' } as unknown as ApiDeps;
    expect(connectorRedirectUrl(deps2)).toBe('https://app.test/connect/callback');
    const deps3 = {} as unknown as ApiDeps;
    expect(connectorRedirectUrl(deps3)).toBe('http://localhost:3000/connect/callback');
  });
});
