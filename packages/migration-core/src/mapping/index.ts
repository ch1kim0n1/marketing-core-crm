export { COMPILER_VERSION, compileMapping, compiledPlanSha256, sourceRowKey } from './compile.ts';
export type { CompileMappingInput, CompiledPlanWithSchema } from './compile.ts';
export { applyPlan } from './apply.ts';
export { proposeMapping } from './propose.ts';
export { validateMappingIr, transformArgsErrors } from './validate.ts';
export type { MappingIrValidation } from './validate.ts';
