-- Business Core 0005: per-person interface preferences (M9)
-- Requires 0001-0004. One row per principal per workspace: whether the first-run tour
-- was seen, and the chosen theme and text size. UI settings only, no business data.
BEGIN;

CREATE TABLE principal_preferences (
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 principal_id uuid NOT NULL,
 tour_seen_at timestamptz,
 theme text CHECK (theme IN ('light','dark')),
 text_size text CHECK (text_size IN ('normal','large','xlarge')),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (tenant_id, principal_id),
 FOREIGN KEY (tenant_id, principal_id) REFERENCES principals(tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE principal_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE principal_preferences FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON principal_preferences
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

COMMIT;
