import type { Pool, PoolClient } from 'pg';

import { DomainError } from '@bc/contracts';
import type {
  Capability,
  InvitationAcceptor,
  InvitationDirectory,
  InvitationRecord,
  InvitationRepository,
  TenantTx,
} from '@bc/contracts';

import { appendAudit, asScopedTx, pgErrorCode } from '../tx.ts';
import type { ScopedTenantTx } from '../tx.ts';

// Workspace invitations by link (M11a contract section 3). No email is sent:
// the creator copies accept_url and the invitee accepts while signed in. Only
// the sha256 of the token is stored. The private
// auth_private.invitation_directory copy is maintained by the 0008 trigger.

const MAX_PENDING_INVITATIONS = 20;
const INVITATION_LIST_LIMIT = 100;
const INVITABLE_ROLES: readonly string[] = ['admin', 'member', 'viewer'];
const TOKEN_SHA256_PATTERN = /^[a-f0-9]{64}$/;

function invitationConflict(message: string): DomainError {
  return new DomainError('CONFLICT', message);
}

const INVALID_LINK = 'Invitation link is not valid.';

interface RoleRow {
  id: string;
  name: string;
}

interface InvitationRow {
  id: string;
  email_normalized: string;
  role_id: string;
  role: string;
  created_by: string;
  created_at: Date | string;
  expires_at: Date | string;
  status: 'pending' | 'expired';
}

interface LockedInvitationRow {
  id: string;
  tenant_id: string;
  role_id: string;
  email_normalized: string;
  expired: boolean;
  accepted_at: Date | string | null;
  accepted_by: string | null;
  revoked_at: Date | string | null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toRecord(row: InvitationRow): InvitationRecord {
  return {
    id: row.id,
    email: row.email_normalized,
    role_id: row.role_id,
    role: row.role,
    status: row.status,
    created_by: row.created_by,
    created_at: iso(row.created_at),
    expires_at: iso(row.expires_at),
  };
}

const INVITATION_SELECT = `
  SELECT i.id, i.email_normalized, i.role_id, r.name AS role, i.created_by,
         i.created_at, i.expires_at,
         CASE WHEN i.expires_at <= now() THEN 'expired' ELSE 'pending' END AS status
  FROM public.workspace_invitations i
  JOIN public.roles r ON r.tenant_id = i.tenant_id AND r.id = i.role_id`;

export function createInvitationRepository(): InvitationRepository {
  return {
    async create(tx, input): Promise<{ id: string; expires_at: string }> {
      const scoped = asScopedTx(tx);
      const client = scoped.client;

      const { rows: roleRows } = await client.query<RoleRow>(
        'SELECT id, name FROM public.roles WHERE tenant_id = $1 AND id = $2',
        [scoped.tenantId, input.role_id],
      );
      const role = roleRows[0];
      if (role === undefined || !INVITABLE_ROLES.includes(role.name)) {
        throw new DomainError(
          'VALIDATION_ERROR',
          'An invitation role must be admin, member or viewer',
        );
      }
      if (!TOKEN_SHA256_PATTERN.test(input.token_sha256)) {
        throw new DomainError('VALIDATION_ERROR', 'Invitation token hash must be 64 lowercase hex characters');
      }
      if (Number.isNaN(Date.parse(input.expires_at))) {
        throw new DomainError('VALIDATION_ERROR', 'Invitation expiry must be a valid timestamp');
      }

      // The pending cap and the pending-email unique index are both enforced
      // here; the advisory lock keeps two concurrent creates from both passing
      // the count check.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `${scoped.tenantId}:invitations`,
      ]);
      const { rows: countRows } = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM public.workspace_invitations
         WHERE tenant_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
        [scoped.tenantId],
      );
      if (Number(countRows[0]?.n ?? 0) >= MAX_PENDING_INVITATIONS) {
        throw invitationConflict('At most 20 pending invitations can exist');
      }

      let inserted: { id: string; expires_at: Date | string };
      try {
        const { rows } = await client.query<{ id: string; expires_at: Date | string }>(
          `INSERT INTO public.workspace_invitations
             (tenant_id, role_id, email_normalized, token_sha256, created_by, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
           RETURNING id, expires_at`,
          [
            scoped.tenantId,
            input.role_id,
            input.email_normalized,
            input.token_sha256,
            scoped.principalId,
            input.expires_at,
          ],
        );
        const row = rows[0];
        if (row === undefined) throw new Error('Invitation insert returned no row');
        inserted = row;
      } catch (error) {
        if (pgErrorCode(error) === '23505') {
          throw invitationConflict('An invitation for this email is already pending');
        }
        throw error;
      }

      await appendAudit(scoped, {
        capability: 'workspace:admin',
        targetType: 'invitation',
        targetId: inserted.id,
        after: { email: input.email_normalized, role: role.name },
      });

      return { id: inserted.id, expires_at: iso(inserted.expires_at) };
    },

    async list(tx: TenantTx): Promise<InvitationRecord[]> {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<InvitationRow>(
        `${INVITATION_SELECT}
         WHERE i.tenant_id = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL
         ORDER BY i.created_at DESC, i.id DESC
         LIMIT ${INVITATION_LIST_LIMIT}`,
        [scoped.tenantId],
      );
      return rows.map(toRecord);
    },

    async revoke(tx, id): Promise<void> {
      const scoped = asScopedTx(tx);
      const client = scoped.client;
      const { rows: revoked } = await client.query<{ id: string }>(
        `UPDATE public.workspace_invitations SET revoked_at = now()
         WHERE tenant_id = $1 AND id = $2 AND accepted_at IS NULL AND revoked_at IS NULL
         RETURNING id`,
        [scoped.tenantId, id],
      );
      if (revoked.length > 0) return;

      // Idempotent: an already revoked invitation succeeds; an accepted one is
      // CONFLICT; anything else is invisible under RLS and reads as NOT_FOUND.
      const { rows } = await client.query<{ accepted_at: Date | string | null; revoked_at: Date | string | null }>(
        `SELECT accepted_at, revoked_at FROM public.workspace_invitations
         WHERE tenant_id = $1 AND id = $2`,
        [scoped.tenantId, id],
      );
      const row = rows[0];
      if (row === undefined) {
        throw new DomainError('NOT_FOUND', 'Invitation not found');
      }
      if (row.accepted_at !== null) {
        throw invitationConflict('An accepted invitation cannot be revoked');
      }
      // revoked_at is set: the first UPDATE skipped it only when accepted_at
      // was already set, which the branch above covers, so reaching here means
      // a concurrent revoke won the race. Success either way.
    },
  };
}

interface DirectoryRow {
  tenant_id: string;
  invitation_id: string;
}

// Cross-tenant token lookup for the accept endpoint (contract section 3). The
// pool must connect as bc_resolver, the only role that can read
// auth_private.invitation_directory. Closed (accepted or revoked) and expired
// entries read as null so the API answers one NOT_FOUND for every bad token.
export function createInvitationDirectory(pool: Pool): InvitationDirectory {
  return {
    async find(tokenSha256) {
      const { rows } = await pool.query<DirectoryRow>(
        `SELECT tenant_id, invitation_id
         FROM auth_private.invitation_directory
         WHERE token_sha256 = $1 AND NOT closed AND expires_at > now()
         LIMIT 1`,
        [tokenSha256],
      );
      const row = rows[0];
      if (row === undefined) return null;
      return { tenant_id: row.tenant_id, invitation_id: row.invitation_id };
    },
  };
}

function auditTx(client: PoolClient, tenantId: string, principalId: string): ScopedTenantTx {
  return {
    tenantId,
    principalId,
    requestId: 'invitation-accept',
    capabilities: new Set<Capability>(),
    client,
  };
}

// Accepts an invitation link outside any tenant unit of work: the person is
// not a member yet, so this opens its own transaction on the runtime pool and
// sets the tenant context itself (contract section 3). Every token problem
// answers the same NOT_FOUND; only a wrong-email claim gets FORBIDDEN.
export function createInvitationAcceptor(pool: Pool): InvitationAcceptor {
  return {
    async accept(input) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [input.tenant_id]);

        const { rows } = await client.query<LockedInvitationRow>(
          `SELECT id, tenant_id, role_id, email_normalized,
                  expires_at <= now() AS expired,
                  accepted_at, accepted_by, revoked_at
           FROM public.workspace_invitations
           WHERE token_sha256 = $1
           FOR UPDATE`,
          [input.token_sha256],
        );
        const invitation = rows[0];
        if (
          invitation === undefined ||
          invitation.accepted_at !== null ||
          invitation.revoked_at !== null ||
          invitation.expired
        ) {
          throw new DomainError('NOT_FOUND', INVALID_LINK);
        }

        if (
          input.email !== null &&
          input.email.toLowerCase() !== invitation.email_normalized.toLowerCase()
        ) {
          throw new DomainError(
            'FORBIDDEN',
            'This invitation was sent to a different email address',
          );
        }

        const { rows: roleRows } = await client.query<{ name: string }>(
          'SELECT name FROM public.roles WHERE tenant_id = $1 AND id = $2',
          [input.tenant_id, invitation.role_id],
        );
        const roleName = roleRows[0]?.name;
        if (roleName === undefined) {
          throw new DomainError('NOT_FOUND', INVALID_LINK);
        }

        let principalId: string;
        const { rows: principalRows } = await client.query<{ id: string }>(
          'SELECT id FROM public.principals WHERE tenant_id = $1 AND subject = $2',
          [input.tenant_id, input.subject],
        );
        const existing = principalRows[0];
        if (existing !== undefined) {
          principalId = existing.id;
        } else {
          const { rows: inserted } = await client.query<{ id: string }>(
            `INSERT INTO public.principals (tenant_id, subject, kind)
             VALUES ($1, $2, 'user')
             ON CONFLICT (tenant_id, subject) DO NOTHING
             RETURNING id`,
            [input.tenant_id, input.subject],
          );
          const created = inserted[0];
          if (created !== undefined) {
            principalId = created.id;
          } else {
            // Lost a create race with a concurrent accept; read the winner.
            const { rows: raced } = await client.query<{ id: string }>(
              'SELECT id FROM public.principals WHERE tenant_id = $1 AND subject = $2',
              [input.tenant_id, input.subject],
            );
            const racedRow = raced[0];
            if (racedRow === undefined) throw new Error('Principal insert returned no row');
            principalId = racedRow.id;
          }
        }

        const { rows: membershipRows } = await client.query<{ role_id: string }>(
          'SELECT role_id FROM public.memberships WHERE tenant_id = $1 AND principal_id = $2',
          [input.tenant_id, principalId],
        );
        if (membershipRows.length > 0) {
          if (membershipRows.some((row) => row.role_id === invitation.role_id)) {
            // Already a member in this role: success without changes.
            await client.query('COMMIT');
            return { workspace_id: input.tenant_id, role: roleName };
          }
          throw invitationConflict(
            'This person already belongs to the workspace with a different role',
          );
        }

        await client.query(
          `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
           VALUES ($1, $2, $3)`,
          [input.tenant_id, principalId, invitation.role_id],
        );
        await client.query(
          `UPDATE public.workspace_invitations
           SET accepted_at = now(), accepted_by = $3
           WHERE tenant_id = $1 AND id = $2`,
          [input.tenant_id, invitation.id, principalId],
        );
        await appendAudit(auditTx(client, input.tenant_id, principalId), {
          capability: 'workspace:join',
          targetType: 'invitation',
          targetId: invitation.id,
          after: { role: roleName },
        });

        await client.query('COMMIT');
        return { workspace_id: input.tenant_id, role: roleName };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
