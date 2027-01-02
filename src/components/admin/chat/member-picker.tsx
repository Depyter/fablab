// Shared member search, identity row, and form error pieces for the chat
// sheets and dialogs.
import { Search, X } from "lucide-react";
import { UserAvatar } from "@/components/admin/shared/user-avatar";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { formatOrgRole } from "./chat-utils";

type MemberLike = {
  name: string;
  profilePicUrl?: string | null;
  email?: string | null;
};

export function ChatSearchInput({
  value,
  onChange,
  disabled = false,
  placeholder,
  ariaLabel,
  clearLabel = "Clear search",
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder: string;
  ariaLabel: string;
  clearLabel?: string;
}) {
  return (
    <InputGroup>
      <InputGroupAddon>
        <Search />
      </InputGroupAddon>
      <InputGroupInput
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        disabled={disabled}
      />
      {value ? (
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            size="icon-xs"
            aria-label={clearLabel}
            onClick={() => onChange("")}
          >
            <X />
          </InputGroupButton>
        </InputGroupAddon>
      ) : null}
    </InputGroup>
  );
}

export function MemberIdentity({
  member,
  role,
}: {
  member: MemberLike;
  role: string;
}) {
  return (
    <>
      <UserAvatar name={member.name} src={member.profilePicUrl} size="sm" />
      <span className="grid min-w-0 flex-1">
        <span className="truncate text-sm font-medium">{member.name}</span>
        <span className="truncate text-xs text-muted-foreground">
          {member.email ?? formatOrgRole(role)}
        </span>
      </span>
    </>
  );
}

export function FormError({ message }: { message: string }) {
  return (
    <p
      role="alert"
      className="rounded-xl border border-destructive/20 bg-destructive/10 px-3 py-2 text-sm text-destructive"
    >
      {message}
    </p>
  );
}
