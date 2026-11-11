import type { MemberAdminRepository } from '@bc/contracts';

// M11a stub: lane dbA replaces the bodies (CONTRACTS [M11a] section 2).
export function createMemberAdminRepository(): MemberAdminRepository {
  const todo = (): never => {
    throw new Error('MemberAdminRepository is not implemented yet');
  };
  return { listRoles: todo, setRole: todo, remove: todo };
}
