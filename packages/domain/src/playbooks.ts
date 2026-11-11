// Starter playbooks (M11d): small, plain checklists a workspace can install and edit. Twelve of them, not a
// full library. Wording avoids promises about results. Keys are stable; installing twice changes nothing.

export type PlaybookAppliesTo = 'contact' | 'company' | 'deal' | 'campaign' | null;

export interface StarterPlaybook {
  key: string;
  title: string;
  description: string;
  applies_to: PlaybookAppliesTo;
  steps: ReadonlyArray<{ title: string; detail?: string }>;
}

export const STARTER_PLAYBOOKS: readonly StarterPlaybook[] = [
  {
    key: 'new-lead-first-response',
    title: 'Respond to a new lead',
    description: 'A first reply to a person who just got in touch.',
    applies_to: 'contact',
    steps: [
      { title: 'Read what they asked for', detail: 'Check the source and any notes on the record.' },
      { title: 'Check the record for duplicates', detail: 'Search the email address before writing.' },
      { title: 'Send a short personal reply', detail: 'Answer the question they asked and suggest one next step.' },
      { title: 'Set the lifecycle stage', detail: 'Mark the contact as lead if it is not already.' },
      { title: 'Note what you sent', detail: 'Add one line to the notes so the next person knows.' },
    ],
  },
  {
    key: 'discovery-call-prep',
    title: 'Prepare for a discovery call',
    description: 'Ten minutes of preparation before a first conversation.',
    applies_to: 'contact',
    steps: [
      { title: 'Read the record and its notes' },
      { title: 'Look at the linked company and any open deals' },
      { title: 'Write three questions you want answered' },
      { title: 'Decide what a good outcome of the call is' },
      { title: 'After the call, write down what you learned' },
    ],
  },
  {
    key: 'proposal-follow-up',
    title: 'Follow up on a proposal',
    description: 'A steady way to chase a proposal that has gone quiet.',
    applies_to: 'deal',
    steps: [
      { title: 'Confirm the proposal was received', detail: 'A short message is enough.' },
      { title: 'Offer to walk through it on a call' },
      { title: 'Wait three working days, then send one more note' },
      { title: 'Ask directly what is holding the decision up' },
      { title: 'Move the deal or record why it is stuck' },
    ],
  },
  {
    key: 'stale-deal-revive',
    title: 'Revive a stale deal',
    description: 'For an open deal nobody has touched for a month.',
    applies_to: 'deal',
    steps: [
      { title: 'Read the history of the deal' },
      { title: 'Check the amount and expected close date still make sense' },
      { title: 'Send a note that adds something new, not just a check-in' },
      { title: 'Update the stage or the expected close date' },
      { title: 'If there is still no answer after two weeks, move it to lost with a reason' },
    ],
  },
  {
    key: 'closed-won-handoff',
    title: 'Hand over a won deal',
    description: 'What to do the day a deal is won.',
    applies_to: 'deal',
    steps: [
      { title: 'Confirm the final amount and currency on the record' },
      { title: 'Link the deal to the right contact and company' },
      { title: 'Tell whoever delivers the work what was promised' },
      { title: 'Send the customer a short welcome with next steps' },
      { title: 'Put a check-in on the calendar for 30 days from now' },
    ],
  },
  {
    key: 'closed-lost-review',
    title: 'Review a lost deal',
    description: 'Write down why a deal was lost while it is fresh.',
    applies_to: 'deal',
    steps: [
      { title: 'Record the reason in the notes in one sentence' },
      { title: 'Thank the contact and leave the door open' },
      { title: 'Decide whether to follow up in three or six months' },
    ],
  },
  {
    key: 'duplicate-contact-cleanup',
    title: 'Clean up duplicate contacts',
    description: 'Two records that look like the same person.',
    applies_to: 'contact',
    steps: [
      { title: 'Open both records side by side' },
      { title: 'Decide which one to keep', detail: 'Usually the one with more history.' },
      { title: 'Copy anything useful from the other one' },
      { title: 'Move deals and links to the record you keep' },
      { title: 'Archive the other record', detail: 'It can be restored later from the archive.' },
    ],
  },
  {
    key: 'missing-contact-details',
    title: 'Fill in missing contact details',
    description: 'For contacts with no email or a broken one.',
    applies_to: 'contact',
    steps: [
      { title: 'Look for the email in earlier messages or the company website' },
      { title: 'Fix typos in the address you already have' },
      { title: 'Add a phone number if you have one' },
      { title: 'If you cannot find it, note that so nobody searches again' },
    ],
  },
  {
    key: 'link-contact-to-company',
    title: 'Link a contact to its company',
    description: 'Connect a person to the company they work for.',
    applies_to: 'contact',
    steps: [
      { title: 'Find the company record, or create it if it does not exist' },
      { title: 'Link the contact to the company' },
      { title: 'Check the company domain matches the contact email' },
    ],
  },
  {
    key: 'quarterly-client-check-in',
    title: 'Check in with a client',
    description: 'A regular, short conversation with a client company.',
    applies_to: 'company',
    steps: [
      { title: 'Read the last notes and any open deals' },
      { title: 'Send a short message asking how things are going' },
      { title: 'Ask if anything is changing on their side' },
      { title: 'Note what you heard and any new opportunity' },
    ],
  },
  {
    key: 'campaign-launch-checklist',
    title: 'Launch a campaign',
    description: 'A last look before a campaign goes out.',
    applies_to: 'campaign',
    steps: [
      { title: 'Check the audience segment and its size' },
      { title: 'Check the budget, dates and channel on the record' },
      { title: 'Read the message once more for mistakes' },
      { title: 'Decide how you will measure the result' },
      { title: 'Set a date to review the result' },
    ],
  },
  {
    key: 'data-import-review',
    title: 'Review a finished import',
    description: 'A quick check after data has been brought in.',
    applies_to: null,
    steps: [
      { title: 'Open the import summary and compare the counts with your file' },
      { title: 'Open five records and check they look right' },
      { title: 'Look at the rows that were set aside and fix what you can' },
      { title: 'Open the readiness page and note the biggest gap' },
    ],
  },
];
