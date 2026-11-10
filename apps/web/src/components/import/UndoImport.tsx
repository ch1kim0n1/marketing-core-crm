'use client';

import { useEffect, useRef, useState } from 'react';

import { ConfirmDialog, ErrorPanel, ToastProvider, useToast } from '@bc/brand';

import {
  rollbackMessage,
  rolledBackOn,
  useImportRollback,
  type RollbackOutcome,
  type RollbackState,
} from '../../lib/import/rollback.ts';
import { errorDetailsText } from '../../lib/wizard.ts';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

const FINISHED_TOASTS = new Set<string>();

function pluralRecords(count: number): string {
  return `${count} record${count === 1 ? '' : 's'}`;
}

type RollbackRun = () => Promise<RollbackOutcome>;

// Shows the "Imported N records" toast once per import per page load, with a
// 10 second Undo that shares the rollback state of the permanent button.
export function ImportFinishedToast({
  importId,
  importedCount,
  rollback,
}: {
  importId: string;
  importedCount: number;
  rollback: { state: RollbackState; run: RollbackRun };
}) {
  const toast = useToast();
  const rollbackRef = useRef(rollback);
  rollbackRef.current = rollback;

  useEffect(() => {
    if (FINISHED_TOASTS.has(importId)) return;
    FINISHED_TOASTS.add(importId);
    toast.show({
      message: `Imported ${pluralRecords(importedCount)}.`,
      tone: 'success',
      durationMs: 10_000,
      undo: async () => {
        const outcome = await rollbackRef.current.run();
        if (outcome.ok) {
          toast.show({ message: rollbackMessage(outcome.result), tone: 'success' });
        } else {
          toast.show({
            message: outcome.conflict ? 'This import can no longer be undone.' : 'Undo did not work. Use the button on this page to try again.',
            tone: 'error',
          });
        }
      },
    });
    // Show once when the reconciliation screen first renders for this import.
  }, [importId]);

  return null;
}

export function UndoImportButton({
  importedCount,
  rollback,
}: {
  importedCount: number;
  rollback: { state: RollbackState; run: RollbackRun };
}) {
  const [confirming, setConfirming] = useState(false);
  const { state, run } = rollback;

  if (state.phase === 'done') {
    return (
      <div className="bc-stack" aria-live="polite">
        <Text size="sm" color="primary">
          {rollbackMessage(state.result)}
        </Text>
        <Text size="sm" color="secondary">
          Rolled back on {rolledBackOn(state.result.rolled_back_at)}
        </Text>
      </div>
    );
  }

  if (state.phase === 'error' && state.conflict) {
    return (
      <Text size="sm" color="secondary">
        This import can no longer be undone.
      </Text>
    );
  }

  const confirm = async () => {
    await run();
    setConfirming(false);
  };

  return (
    <div className="bc-stack">
      {state.phase === 'error' ? (
        <ErrorPanel
          title="Undo did not work"
          message={state.error.message}
          details={errorDetailsText(state.error)}
          onRetry={() => void run()}
        />
      ) : null}
      <div className="bc-row">
        <button
          type="button"
          className="bc-button bc-button-secondary"
          disabled={state.phase === 'busy'}
          onClick={() => setConfirming(true)}
        >
          Undo this import
        </button>
      </div>
      <ConfirmDialog
        open={confirming}
        onConfirm={() => void confirm()}
        onCancel={() => setConfirming(false)}
        title="Undo this import?"
        consequence={`This archives the ${pluralRecords(importedCount)} this import created. Records you edited since stay. You can restore archived records one by one from the workspace.`}
        confirmLabel="Undo import"
        cancelLabel="Keep the records"
        tone="danger"
        busy={state.phase === 'busy'}
      />
    </div>
  );
}

// One import undo surface for the reconciliation screen: the finish toast
// plus the permanent button, sharing one rollback state.
export function ImportUndo({ importId, importedCount }: { importId: string; importedCount: number }) {
  const rollback = useImportRollback(importId);
  const shared = { state: rollback.state, run: rollback.run };
  return (
    <ToastProvider>
      <ImportFinishedToast importId={importId} importedCount={importedCount} rollback={shared} />
      <UndoImportButton importedCount={importedCount} rollback={shared} />
    </ToastProvider>
  );
}
