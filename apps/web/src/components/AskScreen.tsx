'use client';

import { useState } from 'react';
import type { FormEvent } from 'react';
import Link from 'next/link';

import { EmptyState, InfoTip, SectionLabel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { ProposePanel } from './agent/ProposePanel.tsx';
import { TabList, TabPanel } from './screens/TabList.tsx';

import {
  answerText,
  askAssistant,
  citationFieldsText,
  citationTitle,
  EXAMPLE_QUESTIONS,
  QUESTION_MAX_LENGTH,
  type AssistantAnswer,
  type AssistantCitation,
} from '../lib/ask.ts';
import { recordHref, recordTypeLabel } from '../lib/crm.ts';
import { HELP_TEXT } from '../lib/screens/helpText.ts';
import { extractApiError, type ApiErrorInfo } from '../lib/wizard.ts';

function CitationItem({ citation }: { citation: AssistantCitation }) {
  return (
    <li className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
      <div className="bc-row" style={{ gap: 'var(--t-spacing-2)' }}>
        <Text size="sm" color="secondary">
          {recordTypeLabel(citation.object_type)}
        </Text>
        <Link className="bc-button bc-button-secondary" href={recordHref(citation.object_type, citation.object_id)}>
          <Text size="sm" weight="medium">
            {citationTitle(citation)}
          </Text>
        </Link>
      </div>
      <Text size="sm" color="secondary">
        Fields: {citationFieldsText(citation)}
      </Text>
    </li>
  );
}

function AnswerCard({ answer }: { answer: AssistantAnswer }) {
  return (
    <section className="bc-card bc-enter bc-stack" aria-label="Assistant answer">
      <Text size="md">{answerText(answer)}</Text>
      {answer.citations.length > 0 ? (
        <div className="bc-stack" style={{ gap: 'var(--t-spacing-2)' }}>
          <span className="bc-row">
            <SectionLabel>Sources</SectionLabel>
            <InfoTip label="citation">{HELP_TEXT.citation}</InfoTip>
          </span>
          <ul
            className="bc-stack"
            aria-label="Sources"
            style={{ gap: 'var(--t-spacing-3)', listStyle: 'none', margin: 0, padding: 0 }}
          >
            {answer.citations.map((citation) => (
              <CitationItem key={`${citation.object_type}:${citation.object_id}`} citation={citation} />
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

const ASK_TABS = [
  { key: 'ask', label: 'Ask' },
  { key: 'propose', label: 'Propose changes' },
] as const;

export function AskScreen() {
  const [tab, setTab] = useState<'ask' | 'propose'>('ask');
  const [question, setQuestion] = useState('');
  const [pending, setPending] = useState(false);
  const [answer, setAnswer] = useState<AssistantAnswer | null>(null);
  const [error, setError] = useState<ApiErrorInfo | null>(null);
  const [lastQuestion, setLastQuestion] = useState('');

  const ask = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || pending) return;
    setPending(true);
    setError(null);
    setLastQuestion(trimmed);
    try {
      setAnswer(await askAssistant(trimmed));
    } catch (cause) {
      setError(extractApiError(cause));
    } finally {
      setPending(false);
    }
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void ask(question);
  };

  return (
    <div className="bc-stack">
      <TabList
        label="Assistant sections"
        tabs={ASK_TABS}
        active={tab}
        onChange={(key) => setTab(key as 'ask' | 'propose')}
        idPrefix="ask"
      />
      <TabPanel idPrefix="ask" tabKey="propose" active={tab}>
        <ProposePanel />
      </TabPanel>
      <TabPanel idPrefix="ask" tabKey="ask" active={tab}>
      <form className="bc-card bc-stack" aria-label="Ask the assistant" onSubmit={onSubmit}>
        <label className="bc-stack">
          <span className="bc-muted">
            <Text size="sm">Your question</Text>
          </span>
          <textarea
            className="bc-input"
            rows={3}
            maxLength={QUESTION_MAX_LENGTH}
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            placeholder="Ask about your contacts, companies, deals and more"
            aria-describedby="ask-counter"
          />
        </label>
        <div className="bc-row" style={{ justifyContent: 'space-between' }}>
          <Text size="sm" color="secondary" id="ask-counter">
            {question.length} of {QUESTION_MAX_LENGTH} characters
          </Text>
          <button type="submit" className="bc-button" disabled={pending || question.trim().length === 0}>
            {pending ? 'Asking…' : 'Ask'}
          </button>
        </div>
        <div className="bc-row">
          <Text size="sm" color="secondary">
            Try:
          </Text>
          {EXAMPLE_QUESTIONS.map((example) => (
            <button
              key={example}
              type="button"
              className="bc-button bc-button-secondary"
              disabled={pending}
              onClick={() => void ask(example)}
            >
              {example}
            </button>
          ))}
        </div>
      </form>

      <Text size="sm" color="secondary">
        Answers come only from records you can see. The assistant cannot change anything.
      </Text>

      <div aria-live="polite">
        {pending ? (
          <div className="bc-card bc-stack" role="status">
            <div className="bc-skeleton" style={{ blockSize: '1.25rem', inlineSize: '40%' }} />
            <div className="bc-skeleton" style={{ blockSize: '5rem' }} />
            <Text size="md" color="secondary">
              Looking through your records…
            </Text>
          </div>
        ) : error ? (
          <div className="bc-alert bc-alert-error" role="alert">
            <Text size="sm" weight="medium">
              We could not answer that.
            </Text>
            <Text size="sm">{error.message}</Text>
            <button
              type="button"
              className="bc-button bc-button-secondary"
              onClick={() => void ask(lastQuestion)}
            >
              Try again
            </button>
          </div>
        ) : answer ? (
          <AnswerCard answer={answer} />
        ) : (
          <div className="bc-card">
            <EmptyState
              title="Ask about your workspace"
              description="Type a question above or pick an example. The assistant reads your records and cites what it used."
            />
          </div>
        )}
      </div>
      </TabPanel>
    </div>
  );
}
