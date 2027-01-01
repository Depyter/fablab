// Display helpers for the admin chat workspace: locale formatting for
// message timestamps/day dividers and role/kind labels matching backend
// DTO values.
import { relativeLabel } from "@/components/admin/shared/format";

const TIME_FMT: Intl.DateTimeFormatOptions = {
  hour: "numeric",
  minute: "2-digit",
};
const DAY_FMT: Intl.DateTimeFormatOptions = {
  weekday: "long",
  month: "short",
  day: "numeric",
  year: "numeric",
};

export function formatMessageTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], TIME_FMT);
}

export function formatDayDivider(ts: number): string {
  return new Date(ts).toLocaleDateString([], DAY_FMT);
}

export function formatThreadActivity(
  lastMessageAt: number | null,
  now: number,
): string {
  return lastMessageAt === null
    ? "No messages"
    : relativeLabel(lastMessageAt, now);
}

const KIND_LABELS: Record<string, string> = {
  channel: "Channel",
  direct: "Direct",
  linked: "Linked",
};
const LEGACY_ROLE_LABELS: Record<string, string> = {
  admin: "Admin",
  maker: "Maker",
  client: "Client",
};
const THREAD_STATUS_LABELS: Record<string, string> = {
  cancelled: "Cancelled",
  rejected: "Rejected",
  claimed: "Claimed",
};

export function kindLabel(kind: string): string {
  return Object.hasOwn(KIND_LABELS, kind) ? (KIND_LABELS[kind] ?? kind) : kind;
}

export function visibilityLabel(visibility: string): string {
  return visibility === "org" ? "Organization" : "Private";
}

export function formatOrgRole(role: string): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

export function formatLegacyRole(role: string | null): string {
  return role !== null && Object.hasOwn(LEGACY_ROLE_LABELS, role)
    ? (LEGACY_ROLE_LABELS[role] ?? "Member")
    : "Member";
}

export function roleBadgeVariant(
  role: string,
): "default" | "outline" | "secondary" {
  if (role === "owner" || role === "admin") return "default";
  return role === "staff" || role === "maker" ? "outline" : "secondary";
}

export function legacyRoleBadgeVariant(
  role: string | null,
): "default" | "outline" | "secondary" {
  if (role === "admin") return "default";
  return role === "maker" ? "outline" : "secondary";
}

export function threadStatusLabel(status: string): string {
  return Object.hasOwn(THREAD_STATUS_LABELS, status)
    ? (THREAD_STATUS_LABELS[status] ??
        status.charAt(0).toUpperCase() + status.slice(1))
    : status.charAt(0).toUpperCase() + status.slice(1);
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const exponent = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  const value = bytes / 1024 ** exponent;
  return `${value >= 10 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${units[exponent]}`;
}

export function fileExtension(name: string): string {
  const parts = name.split(".");
  return parts.length < 2 ? "" : (parts.pop() ?? "").toLowerCase();
}

// Resolve a MIME type for uploads: explicit map first (some Linux browsers
// report an empty file.type), then browser value, then octet-stream.
const EXT_MIME: Record<string, string> = Object.fromEntries(
  `jpg:image/jpeg jpeg:image/jpeg png:image/png gif:image/gif webp:image/webp
   bmp:image/bmp tiff:image/tiff tif:image/tiff avif:image/avif svg:image/svg+xml
   ico:image/x-icon mp4:video/mp4 webm:video/webm mov:video/quicktime
   avi:video/x-msvideo mkv:video/x-matroska stl:model/stl obj:model/obj
   glb:model/gltf-binary gltf:model/gltf+json 3mf:application/vnd.ms-3mfdocument
   step:application/step stp:application/step pdf:application/pdf dxf:image/vnd.dxf
   dwg:image/vnd.dwg ai:application/postscript eps:application/postscript
   psd:image/vnd.adobe.photoshop`
    .split(/\s+/)
    .map((entry) => entry.split(":") as [string, string]),
);

export function resolveUploadType(file: File): string {
  const extension = fileExtension(file.name);
  return (
    (Object.hasOwn(EXT_MIME, extension) ? EXT_MIME[extension] : undefined) ??
    (file.type || "application/octet-stream")
  );
}

export function matchesMemberSearch(
  member: { name: string; email?: string | null },
  search: string,
): boolean {
  const query = search.trim().toLowerCase();
  if (!query) return true;
  return (
    member.name.toLowerCase().includes(query) ||
    (member.email?.toLowerCase().includes(query) ?? false)
  );
}

export function toggleInSet<T>(set: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}
