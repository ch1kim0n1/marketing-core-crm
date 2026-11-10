import type {
  FilterAst,
  ObjectRecord,
  ObjectTypeRepository,
  Page,
  TenantTx,
} from '@bc/contracts';

// Read-only surface the assistant is allowed to touch. ObjectRepository has
// create, update and archive; this facade exposes only the three read methods
// so the module cannot write even by accident.
export interface AssistantObjectReader {
  get(tx: TenantTx, id: string): Promise<ObjectRecord | null>;
  list(
    tx: TenantTx,
    query: { type_id?: string; filter?: FilterAst; cursor?: string; limit?: number },
  ): Promise<Page<ObjectRecord>>;
  count(tx: TenantTx, query: { type_id: string; filter?: FilterAst }): Promise<number>;
}

export interface AssistantStore {
  readonly objects: AssistantObjectReader;
  readonly objectTypes: Pick<ObjectTypeRepository, 'listPublished'>;
}

// One text-generation call per ask. Implementations: provider-openai.ts for
// production, provider-stub.ts for tests and local dev.
export interface AssistantModel {
  complete(input: { system: string; user: string }): Promise<AssistantModelOutput>;
}

export interface AssistantModelOutput {
  readonly answer: string;
  readonly cited_ids: string[];
  readonly insufficient: boolean;
  /** Optional token counters for logging; providers may omit them. */
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
  };
}

// Route-level assistant configuration. An absent model answers every ask with
// abstain_reason model_unavailable; dailyCap defaults to 200 per UTC day.
// modelName is the server MODEL_NAME used for BYOK requests and status.
export interface AssistantConfig {
  readonly model?: AssistantModel;
  readonly dailyCap?: number;
  readonly modelName?: string;
}
