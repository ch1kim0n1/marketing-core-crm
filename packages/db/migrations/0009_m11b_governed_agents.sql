-- Business Core 0009: M11b governed AI workforce (typed plans, approval, execution record, delegation limits).
-- Requires 0001-0008. The agent tables from 0001 were never used; this tightens them and adds what the plan
-- lifecycle needs. Every table keeps tenant RLS from 0001.
BEGIN;

ALTER TABLE agent_plans ADD COLUMN title text NOT NULL DEFAULT '' CHECK (char_length(title) <= 120);
ALTER TABLE agent_plans ADD COLUMN source text NOT NULL DEFAULT 'api' CHECK (source IN ('api','assistant'));
ALTER TABLE agent_plans ADD COLUMN auto boolean NOT NULL DEFAULT false;
ALTER TABLE agent_plans ADD COLUMN decided_at timestamptz;
ALTER TABLE agent_plans ADD COLUMN decided_by uuid;
ALTER TABLE agent_plans ADD COLUMN reject_reason text CHECK (reject_reason IS NULL OR char_length(reject_reason) <= 200);
ALTER TABLE agent_plans ADD FOREIGN KEY (tenant_id, decided_by) REFERENCES principals(tenant_id, id);
ALTER TABLE agent_plans ADD CONSTRAINT agent_plans_state_check
 CHECK (state IN ('PROPOSED','DONE','FAILED','REJECTED','EXPIRED','UNDONE'));
ALTER TABLE agent_plans ADD CONSTRAINT agent_plans_hash_check CHECK (plan_hash ~ '^[a-f0-9]{64}$');
ALTER TABLE agent_plans ADD CONSTRAINT agent_plans_steps_len_check
 CHECK (jsonb_array_length(steps) BETWEEN 1 AND 25);
CREATE INDEX agent_plans_state_idx ON agent_plans (tenant_id, state, created_at DESC);

ALTER TABLE agent_executions ADD COLUMN error text CHECK (error IS NULL OR char_length(error) <= 200);
ALTER TABLE agent_executions ADD COLUMN undone_at timestamptz;
ALTER TABLE agent_executions ADD COLUMN undone_by uuid;
ALTER TABLE agent_executions ADD FOREIGN KEY (tenant_id, undone_by) REFERENCES principals(tenant_id, id);
ALTER TABLE agent_executions ADD CONSTRAINT agent_executions_state_check CHECK (state IN ('DONE','FAILED'));
ALTER TABLE agent_execution_steps ADD CONSTRAINT agent_execution_steps_state_check
 CHECK (state IN ('done','failed','undone','skipped'));

-- Delegation limits per step type: { "object.update": { "mode": "auto", "daily_limit": 20 }, ... }.
-- A missing key means mode approve. Validated by the API, shaped by a CHECK here.
ALTER TABLE workspace_settings ADD COLUMN agent_authority jsonb NOT NULL DEFAULT '{}'::jsonb
 CHECK (jsonb_typeof(agent_authority) = 'object');

COMMIT;
