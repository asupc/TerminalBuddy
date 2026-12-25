import { useState } from 'react';
import { useSyncExternalStore } from 'react';
import { ConfirmDialog, Dialog } from './Dialog';
import { getActiveDialog, settleDialog, subscribeDialogs } from '../../services/dialog';

type ConfirmRequest = Extract<NonNullable<ReturnType<typeof getActiveDialog>>, { kind: 'confirm' }>;

function ConfirmWithCheckboxDialog({ request }: { request: ConfirmRequest }) {
  const [checked, setChecked] = useState(request.checkbox?.defaultChecked ?? true);
  return (
    <ConfirmDialog
      key={request.id}
      title={request.title}
      message={(
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>{request.message}</div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 13 }}>
            <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} />
            <span>{request.checkbox?.label}</span>
          </label>
        </div>
      )}
      onClose={() => settleDialog(request.id, false, checked)}
      onConfirm={() => settleDialog(request.id, true, checked)}
      confirmText={request.confirmText}
      cancelText={request.cancelText}
      confirmVariant={request.danger ? 'danger' : 'primary'}
    />
  );
}

export function GlobalDialogHost() {
  const request = useSyncExternalStore(subscribeDialogs, getActiveDialog);
  if (!request) return null;

  if (request.kind === 'confirm') {
    if (request.checkbox) return <ConfirmWithCheckboxDialog request={request} />;
    return (
      <ConfirmDialog
        key={request.id}
        title={request.title}
        message={request.message}
        onClose={() => settleDialog(request.id, false)}
        onConfirm={() => settleDialog(request.id, true)}
        confirmText={request.confirmText}
        cancelText={request.cancelText}
        confirmVariant={request.danger ? 'danger' : 'primary'}
      />
    );
  }

  return (
    <Dialog
      key={request.id}
      title={request.title}
      role="alertdialog"
      className="tb-confirm-dialog"
      onClose={() => settleDialog(request.id)}
      footer={(
        <button type="button" className="btn-primary" onClick={() => settleDialog(request.id)}>
          知道了
        </button>
      )}
    >
      <div className="tb-confirm-message">{request.message}</div>
    </Dialog>
  );
}
