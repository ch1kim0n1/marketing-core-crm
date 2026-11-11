// The invitation token travels in the URL fragment so it never reaches a
// server log. AuthGate captures it before any sign-in redirect can drop the
// fragment, and InviteScreen reads the stored value when it renders.

export const INVITE_TOKEN_KEY = 'bc.invite.token';

export function readHashToken(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash.startsWith('#')
    ? window.location.hash.slice(1)
    : window.location.hash;
  const token = new URLSearchParams(hash).get('token');
  return token !== null && token !== '' ? token : null;
}

// Moves a fragment token into sessionStorage and removes the fragment from
// the visible URL. Safe to call more than once: with no fragment it just
// returns the stored token.
export function captureInviteToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const hashToken = readHashToken();
    if (hashToken !== null) {
      window.sessionStorage.setItem(INVITE_TOKEN_KEY, hashToken);
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${window.location.search}`,
      );
      return hashToken;
    }
    return window.sessionStorage.getItem(INVITE_TOKEN_KEY);
  } catch {
    return readHashToken();
  }
}

export function forgetInviteToken(): void {
  try {
    window.sessionStorage.removeItem(INVITE_TOKEN_KEY);
  } catch {
    // Storage blocked; the stale value is ignored on the next visit anyway.
  }
}
