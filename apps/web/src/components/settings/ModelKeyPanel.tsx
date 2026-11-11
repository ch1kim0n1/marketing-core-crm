'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { ConfirmDialog, Dialog, ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { getModelKey, removeModelKey, setModelKey, type ModelKeyStatus } from '../../lib/integrations/api.ts';
import { formatDayTime, modelKeyDetailText, modelKeyStatusText } from '../../lib/integrations/words.ts';
import { errorDetails, errorMessage, screenError, type ScreenErrorInfo } from '../../lib/screens/errors.ts';
import { FieldError, LoadError, LoadingCard, SectionHeader } from './shared.tsx';

const MODEL_KEY_MIN = 20;
const MODEL_KEY_MAX = 300;
const MODEL_NAME_PATTERN = /^[A-Za-z0-9._:-]+$/;

function SetKeyForm({
  onDone,
  onCancel,
}: {
  onDone: () => void;
  onCancel: () => void;
}) {
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ScreenErrorInfo | null>(null);

  const keyProblem =
    apiKey === ''
      ? null
      : apiKey.length < MODEL_KEY_MIN || apiKey.length > MODEL_KEY_MAX || /\s/.test(apiKey)
        ? 'Paste the key from your AI provider. It should be 20 to 300 characters with no spaces.'
        : null;
  const modelProblem =
    model.trim() !== '' && (model.trim().length > 100 || !MODEL_NAME_PATTERN.test(model.trim()))
      ? 'Use letters, numbers, dots, dashes, colons or underscores, up to 100 characters.'
      : null;

  const submit = async () => {
    if (pending) return;
    if (apiKey === '') {
      setError({ code: 'VALIDATION_ERROR', message: 'Paste your AI provider key.' });
      return;
    }
    if (keyProblem || modelProblem) return;
    if (!acceptTerms) {
      setError({ code: 'VALIDATION_ERROR', message: 'Confirm your provider terms before saving the key.' });
      return;
    }
    setPending(true);
    setError(null);
    try {
      await setModelKey({
        provider: 'openai',
        api_key: apiKey,
        accept_terms: true,
        ...(model.trim() !== '' ? { model: model.trim() } : {}),
      });
      onDone();
    } catch (cause) {
      setError(screenError(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      className="bc-stack"
      aria-label="Set an AI provider key"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="bc-stack">
        <span className="bc-muted">
          <Text size="sm">Provider</Text>
        </span>
        <input className="bc-input" value="OpenAI" disabled readOnly />
      </label>
      <label className="bc-stack">
        <span className="bc-muted">
          <Text size="sm">API key</Text>
        </span>
        <input
          className="bc-input"
          type="password"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          autoComplete="off"
          data-autofocus
        />
        <FieldError id="model-key-error" message={keyProblem} />
      </label>
      <label className="bc-stack">
        <span className="bc-muted">
          <Text size="sm">Model (optional)</Text>
        </span>
        <input
          className="bc-input"
          value={model}
          onChange={(event) => setModel(event.target.value)}
          placeholder="Leave empty for the default"
        />
        <FieldError id="model-name-error" message={modelProblem} />
      </label>
      <label className="bc-check">
        <input
          type="checkbox"
          checked={acceptTerms}
          onChange={(event) => setAcceptTerms(event.target.checked)}
        />
        <span>I confirm my own provider&apos;s terms apply to data sent with this key</span>
      </label>
      {error ? (
        <ErrorPanel
          title="The key was not saved."
          message={errorMessage(error)}
          details={errorDetails(error)}
        />
      ) : null}
      <div className="bc-row">
        <button type="submit" className="bc-button" disabled={pending}>
          {pending ? 'Saving…' : 'Save key'}
        </button>
        <button type="button" className="bc-button bc-button-secondary" onClick={onCancel} disabled={pending}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function ModelKeyPanel() {
  const queryClient = useQueryClient();
  const statusQuery = useQuery({
    queryKey: ['model-key'],
    queryFn: getModelKey,
    retry: false,
  });
  const [setting, setSetting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<ScreenErrorInfo | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['model-key'] });

  const confirmRemove = async () => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await removeModelKey();
      setRemoving(false);
      await refresh();
    } catch (cause) {
      setActionError(screenError(cause));
    } finally {
      setBusy(false);
    }
  };

  const status: ModelKeyStatus | null = statusQuery.data ?? null;
  const hasWorkspaceKey = status?.source === 'workspace';

  return (
    <div className="bc-stack">
      <SectionHeader
        title="AI provider key"
        tipLabel="AI provider key"
        tip="The key the assistant uses when it answers questions from your records."
      />
      <div className="bc-card bc-stack">
        {statusQuery.isPending ? <LoadingCard label="Checking the AI key…" /> : null}
        {statusQuery.isError ? (
          <LoadError
            error={statusQuery.error}
            title="We could not check the AI key."
            onRetry={() => void statusQuery.refetch()}
          />
        ) : null}
        {status ? (
          <>
            <Text size="md" weight="semibold">
              {modelKeyStatusText(status)}
            </Text>
            {modelKeyDetailText(status) !== '' ? (
              <Text size="sm" color="secondary">
                {modelKeyDetailText(status)}
              </Text>
            ) : null}
            {status.terms_accepted_at ? (
              <Text size="sm" color="secondary">
                Provider terms accepted {formatDayTime(status.terms_accepted_at)}
              </Text>
            ) : null}
            <Text size="sm" color="secondary">
              Record text from your questions is sent to the AI provider under the key that is set.
            </Text>
            <div className="bc-row">
              <button type="button" className="bc-button" onClick={() => setSetting(true)}>
                {hasWorkspaceKey ? 'Replace key' : 'Set a key'}
              </button>
              {hasWorkspaceKey ? (
                <button
                  type="button"
                  className="bc-button bc-button-secondary"
                  onClick={() => setRemoving(true)}
                >
                  Remove key
                </button>
              ) : null}
            </div>
          </>
        ) : null}
        {actionError ? (
          <ErrorPanel
            title="That did not work."
            message={errorMessage(actionError)}
            details={errorDetails(actionError)}
          />
        ) : null}
      </div>

      <Dialog
        open={setting}
        onClose={() => setSetting(false)}
        title={hasWorkspaceKey ? 'Replace the AI key' : 'Set an AI provider key'}
        description="The key is stored sealed and only its last four characters are kept."
        size="md"
      >
        {setting ? (
          <SetKeyForm
            onDone={() => {
              setSetting(false);
              void refresh();
            }}
            onCancel={() => setSetting(false)}
          />
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={removing}
        onConfirm={() => void confirmRemove()}
        onCancel={() => setRemoving(false)}
        title="Remove the AI key?"
        consequence="Questions will use the default AI setup until you set a new key."
        confirmLabel="Remove key"
        cancelLabel="Keep the key"
        tone="danger"
        busy={busy}
      />
    </div>
  );
}
