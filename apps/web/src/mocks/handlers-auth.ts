import type { RequestHandler } from 'msw';

// Mock handlers owned by the web-auth lane (M8): workspaces list and create.
export const authHandlers: RequestHandler[] = [];
