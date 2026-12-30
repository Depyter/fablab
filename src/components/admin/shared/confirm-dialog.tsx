import type { QueryKey } from "@tanstack/react-query";
import { type ReactElement, type ReactNode, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { useAdminAction } from "./use-admin-action";

export interface ConfirmActionDialogProps {
  /** Controlled open state; omit to manage internally (trigger-driven). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger?: ReactElement;
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  confirmLabel?: string;
  pendingLabel?: string;
  cancelLabel?: string;
  variant?: "destructive" | "default";
  onConfirm: () => unknown;
  successMessage?: string;
  successDescription?: string;
  onSuccess?: () => unknown;
  invalidate?: boolean | ReadonlyArray<QueryKey>;
  disabled?: boolean;
}

/**
 * Confirmation dialog for destructive/async admin actions. Composes the
 * stock AlertDialog primitives with `useAdminAction` so confirm stays open
 * while pending, closes after success, and reports failures via toast.
 */
export function ConfirmActionDialog({
  open,
  onOpenChange,
  trigger,
  title,
  description,
  icon,
  confirmLabel = "Confirm",
  pendingLabel = "Working…",
  cancelLabel = "Cancel",
  variant = "destructive",
  onConfirm,
  successMessage,
  successDescription,
  onSuccess,
  invalidate,
  disabled = false,
}: ConfirmActionDialogProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const { pending, run } = useAdminAction();
  const controlled = open !== undefined;
  const isOpen = controlled ? open : internalOpen;
  const actionLabel = pending ? pendingLabel : confirmLabel;

  function handleOpenChange(next: boolean) {
    if (pending && !next) return;
    if (!controlled) setInternalOpen(next);
    onOpenChange?.(next);
  }

  function handleConfirm() {
    void run(
      async () => {
        await onConfirm();
      },
      {
        successMessage,
        successDescription,
        invalidate,
        onSuccess: async () => {
          handleOpenChange(false);
          await onSuccess?.();
        },
      },
    );
  }

  return (
    <AlertDialog open={isOpen} onOpenChange={handleOpenChange}>
      {trigger ? (
        <AlertDialogTrigger asChild>{trigger}</AlertDialogTrigger>
      ) : null}
      <AlertDialogContent>
        <AlertDialogHeader>
          {icon ? <AlertDialogMedia>{icon}</AlertDialogMedia> : null}
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description ? (
            <AlertDialogDescription>{description}</AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>
            {cancelLabel}
          </AlertDialogCancel>
          <AlertDialogAction
            variant={variant}
            disabled={pending || disabled}
            onClick={(event) => {
              event.preventDefault();
              handleConfirm();
            }}
          >
            {actionLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
