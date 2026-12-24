import { T, useGT, useMessages } from "gt-react";
import type { ProviderAccountDriver } from "@t3tools/contracts/providerAccounts";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { stopTurnsCopy } from "./accounts.logic";

/** Codex restarts to switch; running turns stop only after this confirmation. */
export function StopTurnsDialog({
  driver,
  label,
  runningTurnCount,
  switching,
  onConfirm,
  onCancel,
}: {
  driver: ProviderAccountDriver;
  label: string;
  runningTurnCount: number;
  switching: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const messages = useMessages();
  const gt = useGT();
  const copy = stopTurnsCopy(label, runningTurnCount, driver, messages);
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !switching) onCancel();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          <AlertDialogDescription>{copy.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button variant="outline" disabled={switching} onClick={onCancel}>
            <T>Cancel</T>
          </Button>
          <Button variant="destructive" disabled={switching} onClick={onConfirm}>
            {switching ? <Spinner /> : null}
            {switching ? gt`Switching…` : gt`Stop and switch`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
