'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { formatDateTime } from '../../lib/settings.ts';
import { getAiSettings, updateAiSettings } from '../../lib/workspace.ts';
import { errorDetails, errorMessage, screenError, type ScreenErrorInfo } from '../../lib/screens/errors.ts';
import { ModelKeyPanel } from './ModelKeyPanel.tsx';
import { LoadError, LoadingCard, SectionHeader } from './shared.tsx';

export function AiPanel() {
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({ queryKey: ['ai-settings'], queryFn: getAiSettings, retry: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ScreenErrorInfo | null>(null);

  const settings = settingsQuery.data ?? null;

  const toggle = async (enabled: boolean) => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await updateAiSettings({ ai_enabled: enabled });
      await queryClient.invalidateQueries({ queryKey: ['ai-settings'] });
    } catch (cause) {
      setError(screenError(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="bc-stack">
      <section className="bc-card bc-stack" aria-label="Assistant setting">
        <SectionHeader
          title="Assistant"
          tipLabel="assistant"
          tip="The assistant answers questions from your records. Turning it off stops every answer."
        />
        {settingsQuery.isPending ? <LoadingCard label="Loading the assistant setting…" /> : null}
        {settingsQuery.isError ? (
          <LoadError
            error={settingsQuery.error}
            title="We could not load the assistant setting."
            onRetry={() => void settingsQuery.refetch()}
          />
        ) : null}
        {settings ? (
          <>
            <label className="bc-check">
              <input
                type="checkbox"
                checked={settings.ai_enabled}
                disabled={pending}
                onChange={(event) => void toggle(event.target.checked)}
              />
              <span>Let the assistant answer questions from this workspace&apos;s records</span>
            </label>
            <Text size="sm" color="secondary">
              Turning this off stops the assistant from answering. Your records, imports and files
              keep working as usual.
            </Text>
            {settings.terms_accepted_at ? (
              <Text size="sm" color="secondary">
                Provider terms accepted {formatDateTime(settings.terms_accepted_at)}
              </Text>
            ) : null}
            {error ? (
              <ErrorPanel
                title="The setting was not saved."
                message={errorMessage(error)}
                details={errorDetails(error)}
              />
            ) : null}
          </>
        ) : null}
      </section>
      <ModelKeyPanel />
    </div>
  );
}
