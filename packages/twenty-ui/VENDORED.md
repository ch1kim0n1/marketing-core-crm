# Vendored copy of twenty-ui

Source: https://github.com/twentyhq/twenty, path packages/twenty-ui, commit c105d203dbd6dd1fea3c4558e6e8fec297eefc32 (2026-11-10).
License: MIT (see LICENSE in this folder). Copyright belongs to the Twenty authors.

Stories, tests and test utilities were left out. Nothing else was changed. Do not edit files here: build our own components in packages/ui on top of these.
Only this MIT package was copied. The rest of the Twenty repository is AGPL and must not be copied into Business Core.

Local change: `package.json` was replaced with a minimal one (runtime dependencies only, no build or storybook tooling) so it installs inside our pnpm workspace. The original is kept as `package.upstream.json`.
