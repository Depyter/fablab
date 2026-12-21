import type * as React from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";
import { FieldGroup } from "@/components/ui/field";
import { cn } from "@/lib/utils";

interface FormSectionProps {
  title: string;
  titleAs?: "h2" | "h3";
  description?: string;
  children: React.ReactNode;
  className?: string;
}

export function FormSection({
  title,
  titleAs: Title = "h2",
  description,
  children,
  className,
}: FormSectionProps) {
  return (
    <Card>
      <CardHeader>
        <Title className="text-lg font-semibold tracking-tight">{title}</Title>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent>
        <FieldGroup className={cn("gap-5", className)}>{children}</FieldGroup>
      </CardContent>
    </Card>
  );
}
