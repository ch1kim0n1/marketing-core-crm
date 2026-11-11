import type { CustomFieldEditor, WorkspaceAiSettingsRepository } from '@bc/contracts';

// M11a stubs: lane dbB replaces the bodies (CONTRACTS [M11a] sections 6 and 7).
const todo = (): never => {
  throw new Error('Not implemented yet');
};

export function createWorkspaceAiSettingsRepository(): WorkspaceAiSettingsRepository {
  return { getAi: todo, setAiEnabled: todo };
}

export function createCustomFieldEditor(): CustomFieldEditor {
  return { update: todo };
}
