import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { parseSelectValue } from "./select-utils";

export { parseSelectValue };

export type EnumSelectOption<T extends string = string> = {
  value: T;
  label: ReactNode;
  disabled?: boolean;
};

export type EnumSelectChoice<T extends string> = T | EnumSelectOption<T>;

export interface EnumSelectProps<T extends string> {
  id?: string;
  value: T;
  onValueChange: (value: T) => void;
  options: ReadonlyArray<EnumSelectChoice<T>>;
  /** Explicit literal allowlist; defaults to the option values. */
  allowedValues?: readonly T[];
  fallback?: T;
  placeholder?: string;
  disabled?: boolean;
  size?: "sm" | "default";
  className?: string;
  contentClassName?: string;
  "aria-label"?: string;
  "aria-invalid"?: boolean;
}

/** Stock Select preset that parses callback values back to a literal union. */
export function EnumSelect<T extends string>({
  id,
  value,
  onValueChange,
  options,
  allowedValues,
  fallback,
  placeholder,
  disabled,
  size = "default",
  className,
  contentClassName,
  "aria-label": ariaLabel,
  "aria-invalid": ariaInvalid,
}: EnumSelectProps<T>) {
  const normalized = options.map((option) =>
    typeof option === "string"
      ? { value: option, label: option, disabled: undefined }
      : option,
  );
  const allowed = allowedValues ?? normalized.map((option) => option.value);
  const fallbackValue = fallback ?? value;

  return (
    <Select
      value={value}
      onValueChange={(next) => {
        onValueChange(parseSelectValue(next, allowed, fallbackValue));
      }}
      disabled={disabled}
    >
      <SelectTrigger
        id={id}
        size={size}
        className={className}
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent className={contentClassName}>
        {normalized.map((option) => (
          <SelectItem
            key={option.value}
            value={option.value}
            disabled={option.disabled}
          >
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export interface FormActionsProps {
  pending?: boolean;
  submitLabel?: string;
  pendingLabel?: string;
  cancelLabel?: string;
  onCancel?: () => void;
  disabled?: boolean;
  className?: string;
}

/** Standard Cancel + Submit footer row for admin forms and sheets. */
export function FormActions({
  pending = false,
  submitLabel = "Save changes",
  pendingLabel = "Saving…",
  cancelLabel = "Cancel",
  onCancel,
  disabled = false,
  className,
}: FormActionsProps) {
  const submitText = pending ? pendingLabel : submitLabel;
  return (
    <div className={cn("flex flex-wrap justify-end gap-2", className)}>
      {onCancel ? (
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={pending}
        >
          {cancelLabel}
        </Button>
      ) : null}
      <Button type="submit" disabled={pending || disabled}>
        {submitText}
      </Button>
    </div>
  );
}
