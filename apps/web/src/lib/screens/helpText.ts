// Plain one-sentence explanations for jargon, shown through InfoTip.
// Keep each entry to a single short sentence a nontechnical reader understands.
export const HELP_TEXT = {
  segment:
    'A segment is a saved set of rules that picks the contacts that match, like everyone whose stage is qualified.',
  pipeline: 'A pipeline is the list of stages a deal moves through, from new to won.',
  stage: 'The stage is where a deal sits in the pipeline right now.',
  lifecycleStage:
    'The lifecycle stage describes where a contact is in your relationship with them, like lead, customer or subscriber.',
  metricDefinition: 'This sentence says exactly which records are counted for this number.',
  citation:
    'A citation is a record the assistant used to write its answer, so you can check where the answer came from.',
  exportManifest:
    'The manifest lists every file in the export with its checksum, so you can verify the download is intact.',
  capability: 'A capability is one thing a role is allowed to do, like seeing records or editing them.',
} as const;

export type HelpKey = keyof typeof HELP_TEXT;
