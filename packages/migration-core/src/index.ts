export const PACKAGE_NAME = '@bc/migration-core';

export { parseArtifact } from './parse.ts';
export type { ParseArtifactInput } from './parse.ts';
export { profileArtifact, classifyValue } from './profile.ts';
export {
  COMPILER_VERSION,
  applyPlan,
  compileMapping,
  compiledPlanSha256,
  proposeMapping,
  sourceRowKey,
  transformArgsErrors,
  validateMappingIr,
} from './mapping/index.ts';
export type {
  CompileMappingInput,
  CompiledPlanWithSchema,
  MappingIrValidation,
} from './mapping/index.ts';
export { detectSource, normalizeHeader } from './detect.ts';
export {
  ConnectorError,
  createHubSpotProvider,
  createPipedriveProvider,
  getProvider,
  HUBSPOT_SCOPES,
  pipedriveApiBase,
  providerConfigFromEnv,
  toExportCsv,
} from './connectors/index.ts';
export type {
  ApiRow,
  ConnectorEnvConfig,
  ConnectorErrorKind,
  ConnectorFetch,
  ConnectorTokens,
  ExportLookups,
  ProviderCallContext,
  ProviderDefinition,
  ProviderEndpoints,
  ProviderRuntime,
  ProviderTable,
} from './connectors/index.ts';
export {
  ImportError,
  PARSER_VERSION,
  consumeRow,
} from './types.ts';
export type {
  DetectedSource,
  ImportLimits,
  ParsedArtifact,
  ParsedTable,
  ProfileColumn,
  ProfileTable,
  ImportProfile,
  InferredType,
  RelationCandidate,
  RowBudget,
  SourceRow,
  ImportErrorCode,
} from './types.ts';
