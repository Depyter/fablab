import type { ComponentProps, ReactNode } from "react";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import {
  EnumSelect,
  type EnumSelectProps,
} from "@/components/admin/shared/form-controls";
import { EmptyState, ErrorState } from "@/components/admin/shared/states";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";

export function MicroLabel({ children }: { children: ReactNode }) {
  return (
    <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
      {children}
    </h3>
  );
}

export function LoadingRows({ rows = 4 }: { rows?: number }) {
  const rowKeys = Array.from({ length: rows }, (_, index) => `row-${index}`);
  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="grid gap-4 p-4 sm:p-5">
        {rowKeys.map((rowKey) => (
          <div key={rowKey} className="flex items-center gap-3">
            <Skeleton className="size-9 shrink-0 rounded-full" />
            <div className="grid flex-1 gap-2">
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="h-3 w-1/2" />
            </div>
            <Skeleton className="h-6 w-16 shrink-0 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function ListCard({
  title,
  children,
}: {
  title: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="border-b border-border px-4 pt-4 pb-3.5 sm:px-5">
        <h2 className="text-base font-semibold tracking-tight">{title}</h2>
      </div>
      {children}
    </div>
  );
}

export function ListToolbar({
  summary,
  action,
}: {
  summary: ReactNode;
  action: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <p className="min-w-0 text-sm text-muted-foreground">{summary}</p>
      {action}
    </div>
  );
}

export function ListState({
  isPending,
  error,
  onRetry,
  isEmpty,
  empty,
  children,
}: {
  isPending: boolean;
  error: unknown;
  onRetry: () => void;
  isEmpty: boolean;
  empty: { title: string; description: string };
  children: ReactNode;
}) {
  if (isPending) return <LoadingRows rows={4} />;
  if (error) {
    return (
      <ErrorState
        title="Couldn’t load this list"
        message={cleanErrorMessage(error)}
        onRetry={onRetry}
      />
    );
  }
  if (isEmpty) {
    return (
      <EmptyState framed title={empty.title} description={empty.description} />
    );
  }
  return <>{children}</>;
}

export function DetailSheet({
  open,
  onOpenChange,
  title,
  description,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description: ReactNode;
  children: ReactNode;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" wide className="flex flex-col">
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription>{description}</SheetDescription>
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="px-4 pb-4 sm:px-6 sm:pb-6">{children}</div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}

type InputProps = ComponentProps<typeof Input>;

export function TextField({
  id,
  label,
  value,
  onChange,
  description,
  ...inputProps
}: {
  id: string;
  label: ReactNode;
  value: string;
  onChange: (value: string) => void;
  description?: ReactNode;
} & Omit<InputProps, "id" | "value" | "onChange">) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        {...inputProps}
      />
      {description ? <FieldDescription>{description}</FieldDescription> : null}
    </Field>
  );
}

type TextareaProps = ComponentProps<typeof Textarea>;

export function TextAreaField({
  id,
  label,
  value,
  onChange,
  description,
  ...textareaProps
}: {
  id: string;
  label: ReactNode;
  value: string;
  onChange: (value: string) => void;
  description?: ReactNode;
} & Omit<TextareaProps, "id" | "value" | "onChange">) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Textarea
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        {...textareaProps}
      />
      {description ? <FieldDescription>{description}</FieldDescription> : null}
    </Field>
  );
}

export function SelectField<T extends string>({
  id,
  label,
  description,
  ...selectProps
}: {
  id: string;
  label: ReactNode;
  description?: ReactNode;
} & EnumSelectProps<T>) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <EnumSelect id={id} {...selectProps} />
      {description ? <FieldDescription>{description}</FieldDescription> : null}
    </Field>
  );
}
