// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { answerText, citationTitle, QUESTION_MAX_LENGTH, type AssistantAnswer } from '../src/lib/ask.ts';
import { AskScreen } from '../src/components/AskScreen.tsx';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => resetMockState());
afterEach(() => server.resetHandlers());

function answer(partial: Partial<AssistantAnswer>): AssistantAnswer {
  return {
    answer: '',
    abstained: false,
    citations: [],
    queried_at: '2026-11-10T00:00:00.000Z',
    ...partial,
  };
}

describe('answerText', () => {
  it('uses the fixed sentence for model_unavailable and rate_limited', () => {
    expect(answerText(answer({ abstained: true, abstain_reason: 'model_unavailable' }))).toBe(
      'The assistant is not available right now.',
    );
    expect(answerText(answer({ abstained: true, abstain_reason: 'rate_limited' }))).toBe(
      'You have asked a lot of questions. Try again in a minute.',
    );
  });

  it('shows the server sentence for no_evidence and a fallback when empty', () => {
    expect(
      answerText(answer({ abstained: true, abstain_reason: 'no_evidence', answer: 'No records match.' })),
    ).toBe('No records match.');
    expect(answerText(answer({ abstained: true, abstain_reason: 'no_evidence', answer: '  ' }))).toBe(
      'I could not find an answer in the records you can see.',
    );
  });

  it('returns the answer text for a normal answer', () => {
    expect(answerText(answer({ answer: 'Two deals are open.' }))).toBe('Two deals are open.');
  });
});

describe('citationTitle', () => {
  it('prefers name, then title, then the first field value', () => {
    expect(
      citationTitle({
        object_id: 'x',
        object_type: 'contact',
        fields: ['email'],
        snippet: '[x] contact email=a@b.c; name=Ada Lovelace',
      }),
    ).toBe('Ada Lovelace');
    expect(
      citationTitle({
        object_id: 'x',
        object_type: 'deal',
        fields: ['stage'],
        snippet: '[x] deal stage=new; title=Website redesign',
      }),
    ).toBe('Website redesign');
    expect(
      citationTitle({ object_id: 'x', object_type: 'deal', fields: [], snippet: '[x] deal stage=new' }),
    ).toBe('new');
    expect(citationTitle({ object_id: 'abc-123', object_type: 'deal', fields: [] })).toBe('abc-123');
  });
});

describe('AskScreen', () => {
  it('shows the answer with a sources list', async () => {
    render(<AskScreen />);
    fireEvent.click(screen.getByRole('button', { name: 'Which deals are open?' }));

    const card = await screen.findByRole('region', { name: 'Assistant answer' });
    expect(within(card).getByText(/I found \d+ records?/)).toBeInTheDocument();

    const sources = within(card).getByRole('list', { name: 'Sources' });
    const links = within(sources).getAllByRole('link');
    expect(links.length).toBeGreaterThanOrEqual(2);
    expect(within(sources).getAllByText('Deal').length).toBe(links.length);
    expect(within(sources).getAllByText(/^Fields:/).length).toBe(links.length);
    for (const link of links) {
      expect(link).toHaveAttribute('href', expect.stringContaining('/pipeline'));
    }
  });

  it('links a contact citation to the workspace detail panel', async () => {
    // Seed a contact through the API, then ask about it.
    const created = await fetch('http://localhost/v1/objects', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Workspace-ID': 'mock-workspace',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({
        type_id: '11111111-1111-4111-8111-111111111111',
        data: { name: 'Ada Lovelace', email: 'ada@example.com' },
      }),
    });
    const body = (await created.json()) as { data: { id: string } };
    const contactId = body.data.id;

    render(<AskScreen />);
    fireEvent.change(screen.getByLabelText('Your question'), {
      target: { value: 'Who is Ada Lovelace?' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    const card = await screen.findByRole('region', { name: 'Assistant answer' });
    const sources = within(card).getByRole('list', { name: 'Sources' });
    const link = within(sources).getByRole('link', { name: 'Ada Lovelace' });
    expect(link).toHaveAttribute('href', `/workspace?record=${contactId}`);
  });

  it('shows the no_evidence sentence for a question with no matches', async () => {
    render(<AskScreen />);
    fireEvent.change(screen.getByLabelText('Your question'), {
      target: { value: 'Is there anything about zeppelins?' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    const card = await screen.findByRole('region', { name: 'Assistant answer' });
    expect(
      within(card).getByText('I could not find an answer in the records you can see.'),
    ).toBeInTheDocument();
    expect(within(card).queryByRole('list', { name: 'Sources' })).not.toBeInTheDocument();
  });

  it('shows the fixed sentence when the question contains "nothing"', async () => {
    render(<AskScreen />);
    fireEvent.change(screen.getByLabelText('Your question'), {
      target: { value: 'Tell me nothing about the deals' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    const card = await screen.findByRole('region', { name: 'Assistant answer' });
    expect(
      within(card).getByText('I could not find an answer in the records you can see.'),
    ).toBeInTheDocument();
  });

  it('shows the unavailable message when the question contains "offline"', async () => {
    render(<AskScreen />);
    fireEvent.change(screen.getByLabelText('Your question'), {
      target: { value: 'Why is the assistant offline?' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    const card = await screen.findByRole('region', { name: 'Assistant answer' });
    expect(within(card).getByText('The assistant is not available right now.')).toBeInTheDocument();
  });

  it('shows an error with retry and recovers', async () => {
    let calls = 0;
    server.use(
      http.post(/\/v1\/assistant\/ask$/, () => {
        calls += 1;
        if (calls === 1) {
          return HttpResponse.json(
            { error: { code: 'INTERNAL', message: 'Ask is down.', request_id: 'r-ask' } },
            { status: 500 },
          );
        }
        return undefined;
      }),
    );
    render(<AskScreen />);
    fireEvent.change(screen.getByLabelText('Your question'), {
      target: { value: 'Which deals are open?' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    expect(await screen.findByText('Ask is down.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('region', { name: 'Assistant answer' })).toBeInTheDocument();
    expect(calls).toBe(2);
  });

  it('enforces the 1000 character limit in the counter', () => {
    render(<AskScreen />);
    const box = screen.getByLabelText('Your question');
    expect(box).toHaveAttribute('maxLength', String(QUESTION_MAX_LENGTH));
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled();

    fireEvent.change(box, { target: { value: 'x'.repeat(1000) } });
    expect(screen.getByText('1000 of 1000 characters')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ask' })).toBeEnabled();
  });
});
