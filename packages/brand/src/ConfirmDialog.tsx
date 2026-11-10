import { Dialog } from './Dialog.tsx';
import buttons from './buttons.module.css';

export type ConfirmDialogProps = {
  open: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  title: string;
  /** One plain sentence that names exactly what will happen. */
  consequence: string;
  /** A verb phrase such as "Archive 3 contacts". Never "OK". */
  confirmLabel: string;
  cancelLabel?: string;
  tone?: 'normal' | 'danger';
  busy?: boolean;
};

export function ConfirmDialog({
  open,
  onConfirm,
  onCancel,
  title,
  consequence,
  confirmLabel,
  cancelLabel = 'Keep it',
  tone = 'normal',
  busy = false,
}: ConfirmDialogProps) {
  const danger = tone === 'danger';
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title={title}
      size="sm"
      footer={
        <>
          <button type="button" className={buttons.btn} onClick={onCancel} data-autofocus={danger ? '' : undefined}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`${buttons.btn} ${danger ? buttons.danger : buttons.primary}`}
            onClick={onConfirm}
            disabled={busy}
            aria-busy={busy}
            data-autofocus={danger ? undefined : ''}
          >
            {busy ? <span className={`${buttons.spinner} bc-spin`} aria-hidden="true" /> : null}
            {confirmLabel}
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>{consequence}</p>
    </Dialog>
  );
}
