-- Business Core 0006: workspace display name (M8)
-- Requires 0001-0005. A person names their workspace when they sign in for the first time.
-- Existing rows keep a null name and show their slug.
BEGIN;
ALTER TABLE tenants ADD COLUMN display_name text CHECK (display_name IS NULL OR char_length(display_name) BETWEEN 1 AND 80);
COMMIT;
