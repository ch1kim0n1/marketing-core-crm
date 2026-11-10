import type { RequestHandler } from 'msw';

// Mock handlers owned by lane webA (M10 record history, lineage, graph, custom field values).
// Add handlers here, not in handlers.ts. Read shared mock records through
// mockFindObject and mockRelationsFor from handlers.ts.
export const recordHandlers: RequestHandler[] = [];
