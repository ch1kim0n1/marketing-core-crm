import type { AssistantModel, AssistantModelOutput } from './model.ts';

// Deterministic provider for tests and local dev. It cites the first 3 record
// ids shown inside the data block and reports the number of records it saw.
// No network calls.

const RECORD_LINE = /^\[([0-9a-fA-F-]{36})\]/;

export function createStubAssistantModel(): AssistantModel {
  return {
    async complete(input: { system: string; user: string }): Promise<AssistantModelOutput> {
      const ids: string[] = [];
      let count = 0;
      for (const line of input.user.split('\n')) {
        const match = RECORD_LINE.exec(line);
        if (match === null) continue;
        count += 1;
        if (ids.length < 3 && match[1] !== undefined) ids.push(match[1]);
      }
      return {
        answer: `Found ${count} matching records.`,
        cited_ids: ids,
        insufficient: false,
      };
    },
  };
}
