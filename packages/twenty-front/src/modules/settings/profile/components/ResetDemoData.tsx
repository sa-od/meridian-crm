import { useLingui } from '@lingui/react/macro';

import { resetDemoData } from '~/demo/persist';
import { ConfirmationDialog } from '@/ui/layout/dialog/components/ConfirmationDialog';
import { useDialog } from '@/ui/layout/dialog/hooks/useDialog';
import { IconRefresh } from 'twenty-ui/icon';
import { Button } from 'twenty-ui/primitives/input';

const RESET_DEMO_MODAL_ID = 'reset-demo-data-modal';

// Showcase only: puts the sample data back to how it was shipped.
export const ResetDemoData = () => {
  const { t } = useLingui();
  const { openDialog } = useDialog();

  return (
    <>
      <Button
        startIcon={<IconRefresh />}
        onClick={() => openDialog(RESET_DEMO_MODAL_ID)}
        variant="outline"
      >{t`Reset demo data`}</Button>

      <ConfirmationDialog
        dialogId={RESET_DEMO_MODAL_ID}
        title={t`Reset demo data`}
        subtitle={t`This removes everything you added or changed and restores the original sample data.`}
        onConfirmClick={resetDemoData}
        confirmButtonText={t`Reset`}
      />
    </>
  );
};
