// Full-page navigation helper. Isolated so unit tests can mock the one place
// that touches window.location.
export function goTo(path: string): void {
  if (typeof window === 'undefined') return;
  window.location.assign(path);
}
