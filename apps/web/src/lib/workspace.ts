import type { components } from '@bc/contracts';

import { createApi, mutationHeaders, newIdempotencyKey, sessionHeaders } from './api.ts';
import { apiError } from './screens/errors.ts';

// Workspace administration endpoints (contract v13, M11a). Every call is
// tenant scoped through X-Workspace-ID; the invitation accept call is the
// one exception because the person is not a member yet.

export type Schema = components['schemas'];
export type Role = Schema['Role'];
export type WorkspaceMember = Schema['WorkspaceMember'];
export type WorkspaceInvitation = Schema['WorkspaceInvitation'];
export type CreatedInvitation = Schema['Invitation'];
export type InvitationAccepted = Schema['InvitationAccepted'];
export type MemberRemoved = Schema['MemberRemoved'];
export type AiSettings = Schema['AiSettings'];
export type AiSettingsPatch = Schema['AiSettingsPatch'];
export type RetentionPolicy = Schema['RetentionPolicy'];
export type WorkspaceDeleted = Schema['WorkspaceDeleted'];

export async function listWorkspaceRoles(): Promise<Role[]> {
  const api = createApi();
  const result = await api.GET('/v1/workspace/roles', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function listWorkspaceMembersFull(): Promise<WorkspaceMember[]> {
  const api = createApi();
  const result = await api.GET('/v1/workspace/members', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function updateMemberRole(
  principalId: string,
  roleId: string,
): Promise<WorkspaceMember> {
  const api = createApi();
  const result = await api.PATCH('/v1/workspace/members/{principal_id}', {
    params: {
      path: { principal_id: principalId },
      header: await mutationHeaders(newIdempotencyKey()),
    },
    body: { role_id: roleId },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function removeWorkspaceMember(principalId: string): Promise<MemberRemoved> {
  const api = createApi();
  const result = await api.DELETE('/v1/workspace/members/{principal_id}', {
    params: {
      path: { principal_id: principalId },
      header: await mutationHeaders(newIdempotencyKey()),
    },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function createWorkspaceInvitation(
  workspaceId: string,
  input: { email: string; role_id: string },
): Promise<CreatedInvitation> {
  const api = createApi();
  const result = await api.POST('/v1/workspaces/{id}/invitations', {
    params: {
      path: { id: workspaceId },
      header: await mutationHeaders(newIdempotencyKey()),
    },
    body: input,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function listWorkspaceInvitations(): Promise<WorkspaceInvitation[]> {
  const api = createApi();
  const result = await api.GET('/v1/workspace/invitations', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function revokeWorkspaceInvitation(id: string): Promise<void> {
  const api = createApi();
  const result = await api.DELETE('/v1/workspace/invitations/{id}', {
    params: { path: { id }, header: await mutationHeaders(newIdempotencyKey()) },
  });
  if (result.error) throw apiError(result.error, result.response?.status);
}

// Accept runs outside a workspace: the invitee has no membership yet, so no
// X-Workspace-ID header is sent (contract section 3).
export async function acceptInvitation(token: string): Promise<InvitationAccepted> {
  const api = createApi();
  const result = await api.POST('/v1/invitations/accept', { body: { token } });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function getAiSettings(): Promise<AiSettings> {
  const api = createApi();
  const result = await api.GET('/v1/workspace/ai-settings', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function updateAiSettings(input: AiSettingsPatch): Promise<AiSettings> {
  const api = createApi();
  const result = await api.PATCH('/v1/workspace/ai-settings', {
    params: { header: await mutationHeaders(newIdempotencyKey()) },
    body: input,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function getRetentionPolicy(): Promise<RetentionPolicy> {
  const api = createApi();
  const result = await api.GET('/v1/workspace/retention', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function deleteWorkspace(
  workspaceId: string,
  confirmName: string,
): Promise<WorkspaceDeleted> {
  const api = createApi();
  const result = await api.POST('/v1/workspaces/{id}/delete', {
    params: {
      path: { id: workspaceId },
      header: await mutationHeaders(newIdempotencyKey()),
    },
    body: { confirm_name: confirmName },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}
