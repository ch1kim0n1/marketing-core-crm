import type { Pool } from 'pg';

import type { InvitationAcceptor, InvitationDirectory, InvitationRepository } from '@bc/contracts';

// M11a stubs: lane dbA replaces the bodies (CONTRACTS [M11a] section 3).
const todo = (): never => {
  throw new Error('Invitations are not implemented yet');
};

export function createInvitationRepository(): InvitationRepository {
  return { create: todo, list: todo, revoke: todo };
}

/** Pool must connect as bc_resolver (auth_private.invitation_directory). */
export function createInvitationDirectory(pool: Pool): InvitationDirectory {
  void pool;
  return { find: todo };
}

/** Pool is the runtime pool; the acceptor opens its own transaction and sets the tenant itself. */
export function createInvitationAcceptor(pool: Pool): InvitationAcceptor {
  void pool;
  return { accept: todo };
}
