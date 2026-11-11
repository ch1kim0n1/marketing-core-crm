'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';

import { getWorkspaceId } from '../../lib/api.ts';

import { ConfirmDialog, CopyButton, EmptyState, ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { getTokenClaims } from '../../lib/auth/session.ts';
import { formatDate } from '../../lib/crm.ts';
import { currentPrincipalId } from '../../lib/record/api.ts';
import {
  capabilitiesText,
  listWorkspaceMembers,
  roleDescription,
  roleLabel,
  type WorkspaceMember,
} from '../../lib/settings.ts';
import {
  createWorkspaceInvitation,
  listWorkspaceInvitations,
  listWorkspaceRoles,
  removeWorkspaceMember,
  revokeWorkspaceInvitation,
  updateMemberRole,
  type Role,
  type WorkspaceInvitation,
} from '../../lib/workspace.ts';
import { errorDetails, errorMessage, screenError, type ScreenErrorInfo } from '../../lib/screens/errors.ts';
import { FieldError, LoadError, LoadingCard, SectionHeader } from './shared.tsx';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function memberLabel(member: WorkspaceMember): string {
  return member.email ?? `member ${member.principal_id.slice(0, 8)}`;
}

function hasCapability(member: WorkspaceMember | undefined, capability: string): boolean {
  if (!member) return false;
  return member.capabilities.includes('*') || member.capabilities.includes(capability);
}

// The signed-in person's own row, matched by principal id claim first and by
// the sign-in email second. Null when neither matches (for example a workspace
// creator whose member row has no email).
function useOwnMember(members: WorkspaceMember[] | undefined): WorkspaceMember | undefined {
  const [own, setOwn] = useState<WorkspaceMember | undefined>(undefined);
  useEffect(() => {
    if (!members) return;
    let cancelled = false;
    void (async () => {
      const principalId = await currentPrincipalId();
      const email = getTokenClaims().email?.toLowerCase() ?? null;
      const match =
        members.find((member) => member.principal_id === principalId) ??
        (email !== null
          ? members.find((member) => member.email?.toLowerCase() === email)
          : undefined);
      if (!cancelled) setOwn(match);
    })();
    return () => {
      cancelled = true;
    };
  }, [members]);
  return own;
}

function RoleSelect({
  member,
  roles,
  disabled,
  onChange,
}: {
  member: WorkspaceMember;
  roles: Role[];
  disabled: boolean;
  onChange: (roleId: string) => void;
}) {
  const description = roleDescription(member.role);
  return (
    <label className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
      <select
        className="bc-input"
        value={member.role_id}
        disabled={disabled}
        aria-label={`Role for ${memberLabel(member)}`}
        onChange={(event) => onChange(event.target.value)}
      >
        {roles.map((role) => (
          <option key={role.id} value={role.id}>
            {roleLabel(role.name)}
          </option>
        ))}
      </select>
      {description !== '' ? (
        <Text size="sm" color="secondary">
          {description}
        </Text>
      ) : null}
    </label>
  );
}

function InviteForm({ roles, onCreated }: { roles: Role[]; onCreated: (invite: CreatedLink) => void }) {
  const [email, setEmail] = useState('');
  const [roleId, setRoleId] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ScreenErrorInfo | null>(null);
  const inviteRoles = useMemo(() => roles.filter((role) => role.name !== 'owner'), [roles]);

  useEffect(() => {
    if (roleId === '' && inviteRoles.length > 0) {
      const member = inviteRoles.find((role) => role.name === 'member') ?? inviteRoles[0];
      if (member) setRoleId(member.id);
    }
  }, [inviteRoles, roleId]);

  const emailProblem =
    email !== '' && (email.length > 254 || !EMAIL_PATTERN.test(email.trim()))
      ? 'Enter a valid email address.'
      : null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const trimmed = email.trim().toLowerCase();
    if (trimmed === '' || !EMAIL_PATTERN.test(trimmed)) {
      setError({ code: 'VALIDATION_ERROR', message: 'Enter the email address to invite.' });
      return;
    }
    if (roleId === '') {
      setError({ code: 'VALIDATION_ERROR', message: 'Choose a role for the invitation.' });
      return;
    }
    setPending(true);
    setError(null);
    try {
      const created = await createWorkspaceInvitation(await getWorkspaceId(), {
        email: trimmed,
        role_id: roleId,
      });
      onCreated({ id: created.id, acceptUrl: created.accept_url, email: trimmed });
      setEmail('');
    } catch (cause) {
      setError(screenError(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <form className="bc-stack" aria-label="Invite someone" onSubmit={(event) => void submit(event)}>
      <div className="bc-row" style={{ flexWrap: 'wrap' }}>
        <label className="bc-stack" style={{ flex: '1 1 16rem', gap: 'var(--t-spacing-1)' }}>
          <span className="bc-muted">
            <Text size="sm">Email address</Text>
          </span>
          <input
            className="bc-input"
            type="email"
            value={email}
            maxLength={254}
            autoComplete="off"
            placeholder="name@example.com"
            onChange={(event) => setEmail(event.target.value)}
          />
          <FieldError id="invite-email-error" message={emailProblem} />
        </label>
        <label className="bc-stack" style={{ flex: '0 1 12rem', gap: 'var(--t-spacing-1)' }}>
          <span className="bc-muted">
            <Text size="sm">Role</Text>
          </span>
          <select
            className="bc-input"
            aria-label="Invitation role"
            value={roleId}
            onChange={(event) => setRoleId(event.target.value)}
          >
            {inviteRoles.map((role) => (
              <option key={role.id} value={role.id}>
                {roleLabel(role.name)}
              </option>
            ))}
          </select>
          {roleId !== '' ? (
            <Text size="sm" color="secondary">
              {roleDescription(roles.find((role) => role.id === roleId)?.name ?? '')}
            </Text>
          ) : null}
        </label>
      </div>
      {error ? (
        <ErrorPanel
          title="The invitation was not created."
          message={errorMessage(error)}
          details={errorDetails(error)}
        />
      ) : null}
      <div className="bc-row">
        <button type="submit" className="bc-button" disabled={pending || roleId === ''}>
          {pending ? 'Creating…' : 'Create invite link'}
        </button>
      </div>
    </form>
  );
}

type CreatedLink = { id: string; acceptUrl: string; email: string };

function InviteLinkBox({ invite, onDismiss }: { invite: CreatedLink; onDismiss: () => void }) {
  return (
    <section className="bc-card bc-stack" aria-label="Invitation link">
      <Text size="md" weight="semibold">
        Invite link for {invite.email}
      </Text>
      <Text size="sm">
        We do not send email. Copy this link and send it yourself. It works once and expires in 7 days.
      </Text>
      <div className="bc-row">
        <input className="bc-input" readOnly value={invite.acceptUrl} aria-label="Invitation link" />
        <CopyButton value={invite.acceptUrl} label="Copy invitation link" display="text" />
      </div>
      <div className="bc-row">
        <button type="button" className="bc-button bc-button-secondary" onClick={onDismiss}>
          Done
        </button>
      </div>
    </section>
  );
}

function PendingInvitations({
  invites,
  roles,
  onChanged,
}: {
  invites: WorkspaceInvitation[];
  roles: Role[];
  onChanged: () => void;
}) {
  const [revoking, setRevoking] = useState<WorkspaceInvitation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ScreenErrorInfo | null>(null);

  const roleName = (invite: WorkspaceInvitation) =>
    roleLabel(roles.find((role) => role.id === invite.role_id)?.name ?? invite.role);

  const confirmRevoke = async () => {
    if (!revoking || busy) return;
    setBusy(true);
    setError(null);
    try {
      await revokeWorkspaceInvitation(revoking.id);
      setRevoking(null);
      onChanged();
    } catch (cause) {
      setError(screenError(cause));
      setRevoking(null);
    } finally {
      setBusy(false);
    }
  };

  if (invites.length === 0) return null;
  return (
    <section className="bc-card bc-stack" aria-label="Pending invitations">
      <SectionHeader
        title="Pending invitations"
        tipLabel="pending invitations"
        tip="Links that were created but not used yet. Each works once."
      />
      <div className="bc-table-scroll">
        <table className="bc-data-table">
          <caption className="bc-muted">Invitation links waiting to be used.</caption>
          <thead>
            <tr>
              <th scope="col">Email</th>
              <th scope="col">Role</th>
              <th scope="col">Expires</th>
              <th scope="col">
                <span className="bc-sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {invites.map((invite) => (
              <tr key={invite.id}>
                <td>{invite.email}</td>
                <td>{roleName(invite)}</td>
                <td>{formatDate(invite.expires_at)}</td>
                <td>
                  <button
                    type="button"
                    className="bc-button bc-button-secondary"
                    onClick={() => setRevoking(invite)}
                  >
                    Revoke
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {error ? (
        <ErrorPanel
          title="The invitation was not revoked."
          message={errorMessage(error)}
          details={errorDetails(error)}
        />
      ) : null}
      <ConfirmDialog
        open={revoking !== null}
        onConfirm={() => void confirmRevoke()}
        onCancel={() => setRevoking(null)}
        title="Revoke this invitation?"
        consequence={
          revoking
            ? `The link for ${revoking.email} stops working right away. You can create a new one later.`
            : ''
        }
        confirmLabel="Revoke link"
        cancelLabel="Keep it"
        tone="danger"
        busy={busy}
      />
    </section>
  );
}

export function MembersPanel() {
  const queryClient = useQueryClient();
  const membersQuery = useQuery({ queryKey: ['workspace-members'], queryFn: listWorkspaceMembers, retry: false });
  const rolesQuery = useQuery({ queryKey: ['workspace-roles'], queryFn: listWorkspaceRoles, retry: false });
  const invitesQuery = useQuery({
    queryKey: ['workspace-invitations'],
    queryFn: listWorkspaceInvitations,
    retry: false,
  });

  const [roleError, setRoleError] = useState<ScreenErrorInfo | null>(null);
  const [rolePending, setRolePending] = useState<string | null>(null);
  const [removing, setRemoving] = useState<WorkspaceMember | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<ScreenErrorInfo | null>(null);
  const [removedNote, setRemovedNote] = useState<string | null>(null);
  const [inviteLink, setInviteLink] = useState<CreatedLink | null>(null);

  const members = membersQuery.data;
  const ownMember = useOwnMember(members);
  const isOwner = ownMember?.role === 'owner' || hasCapability(ownMember, 'workspace:owner');
  // When the caller cannot be identified we still show the controls; the API
  // answers 403 with its own message for people without workspace:admin.
  const canAdmin = ownMember === undefined || hasCapability(ownMember, 'workspace:admin') || isOwner;

  const refreshMembers = () => queryClient.invalidateQueries({ queryKey: ['workspace-members'] });
  const refreshInvites = () => queryClient.invalidateQueries({ queryKey: ['workspace-invitations'] });

  const changeRole = async (member: WorkspaceMember, roleId: string) => {
    if (roleId === member.role_id || rolePending !== null) return;
    setRolePending(member.principal_id);
    setRoleError(null);
    try {
      await updateMemberRole(member.principal_id, roleId);
      await refreshMembers();
    } catch (cause) {
      setRoleError(screenError(cause));
    } finally {
      setRolePending(null);
    }
  };

  const confirmRemove = async () => {
    if (!removing || removeBusy) return;
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      const result = await removeWorkspaceMember(removing.principal_id);
      const label = memberLabel(removing);
      const keys = result.api_keys_revoked;
      const hooks = result.webhooks_deactivated;
      setRemovedNote(
        `Removed ${label}. ${keys} API ${keys === 1 ? 'key' : 'keys'} and ${hooks} ${hooks === 1 ? 'webhook' : 'webhooks'} were turned off.`,
      );
      setRemoving(null);
      await refreshMembers();
    } catch (cause) {
      setRemoveError(screenError(cause));
      setRemoving(null);
    } finally {
      setRemoveBusy(false);
    }
  };

  if (membersQuery.isPending) {
    return <LoadingCard label="Loading members…" />;
  }
  if (membersQuery.isError) {
    return (
      <LoadError
        error={membersQuery.error}
        title="We could not load the members."
        onRetry={() => void membersQuery.refetch()}
      />
    );
  }
  const memberRows = members ?? [];
  const roles = rolesQuery.data ?? [];
  const visibleRoles = roles.filter((role) => isOwner || role.name !== 'owner');
  const pendingInvites = (invitesQuery.data ?? []).filter((invite) => invite.status === 'pending');

  return (
    <div className="bc-stack">
      <section className="bc-card bc-stack" aria-label="Workspace members">
        <SectionHeader
          title="Members"
          tipLabel="members"
          tip="People who can sign in to this workspace and what each of them can do."
        />
        {memberRows.length === 0 ? (
          <EmptyState title="No members found" description="This workspace does not list any members yet." />
        ) : (
          <div className="bc-table-scroll">
            <table className="bc-data-table">
              <caption className="bc-muted">People with access to this workspace.</caption>
              <thead>
                <tr>
                  <th scope="col">Person</th>
                  <th scope="col">Role</th>
                  <th scope="col">What they can do</th>
                  <th scope="col">Joined</th>
                  <th scope="col">
                    <span className="bc-sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {memberRows.map((member) => {
                  const memberRole = roles.find((role) => role.id === member.role_id);
                  // Only an owner can hand out or take away the owner role, so
                  // everyone else sees the owner row as plain text.
                  const canChange =
                    canAdmin &&
                    visibleRoles.length > 0 &&
                    (isOwner || memberRole?.name !== 'owner');
                  return (
                  <tr key={member.principal_id}>
                    <td>{memberLabel(member)}</td>
                    <td>
                      {canChange ? (
                        <RoleSelect
                          member={member}
                          roles={visibleRoles}
                          disabled={rolePending !== null}
                          onChange={(roleId) => void changeRole(member, roleId)}
                        />
                      ) : (
                        <>
                          <Text size="sm">{roleLabel(member.role)}</Text>
                          {roleDescription(member.role) !== '' ? (
                            <Text size="sm" color="secondary">
                              {roleDescription(member.role)}
                            </Text>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td>{capabilitiesText(member.capabilities)}</td>
                    <td>{formatDate(member.created_at)}</td>
                    <td>
                      {canAdmin && (isOwner || memberRole?.name !== 'owner') ? (
                        <button
                          type="button"
                          className="bc-button bc-button-secondary"
                          onClick={() => setRemoving(member)}
                        >
                          Remove
                        </button>
                      ) : null}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {roleError ? (
          <ErrorPanel
            title="The role was not changed."
            message={errorMessage(roleError)}
            details={errorDetails(roleError)}
          />
        ) : null}
        {removedNote ? (
          <Text size="sm" color="secondary" role="status">
            {removedNote}
          </Text>
        ) : null}
        {rolesQuery.isError ? (
          <LoadError
            error={rolesQuery.error}
            title="We could not load the roles."
            onRetry={() => void rolesQuery.refetch()}
          />
        ) : null}
      </section>

      {canAdmin && roles.length > 0 ? (
        <section className="bc-card bc-stack" aria-label="Invite someone">
          <SectionHeader
            title="Invite someone"
            tipLabel="invite"
            tip="Create a link you can send yourself. The person picks their own role when you create the link."
          />
          <InviteForm
            roles={roles}
            onCreated={(invite) => {
              setInviteLink(invite);
              void refreshInvites();
            }}
          />
        </section>
      ) : null}

      {inviteLink ? <InviteLinkBox invite={inviteLink} onDismiss={() => setInviteLink(null)} /> : null}

      {invitesQuery.isError ? (
        <LoadError
          error={invitesQuery.error}
          title="We could not load the invitations."
          onRetry={() => void invitesQuery.refetch()}
        />
      ) : null}
      {!invitesQuery.isPending && !invitesQuery.isError ? (
        <PendingInvitations invites={pendingInvites} roles={roles} onChanged={() => void refreshInvites()} />
      ) : null}

      <ConfirmDialog
        open={removing !== null}
        onConfirm={() => void confirmRemove()}
        onCancel={() => setRemoving(null)}
        title="Remove this member?"
        consequence={
          removing
            ? `Remove ${memberLabel(removing)} from this workspace? Their API keys and webhooks stop working right away.`
            : ''
        }
        confirmLabel={removing ? `Remove ${memberLabel(removing)}` : 'Remove'}
        cancelLabel="Keep them"
        tone="danger"
        busy={removeBusy}
      />
      {removeError ? (
        <ErrorPanel
          title="The member was not removed."
          message={errorMessage(removeError)}
          details={errorDetails(removeError)}
        />
      ) : null}
    </div>
  );
}
