import { initialsOf } from "@/components/admin/shared/format";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";

/** Canonical user avatar with initials fallback. */
export function UserAvatar({
  name,
  src,
  size = "sm",
  className,
}: {
  name: string | null | undefined;
  src?: string | null;
  size?: "default" | "sm" | "lg";
  className?: string;
}) {
  return (
    <Avatar size={size} className={className}>
      {src ? <AvatarImage src={src} alt={name ?? ""} /> : null}
      <AvatarFallback>{initialsOf(name)}</AvatarFallback>
    </Avatar>
  );
}
