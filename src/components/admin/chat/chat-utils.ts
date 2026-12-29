// Display helpers for the admin chat workspace: locale formatting for
// message timestamps/day dividers and role/kind labels matching backend
// DTO values.
import { relativeLabel } from "@/components/admin/shared/format";

export function formatMessageTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatDayDivider(ts: number): string {
  return new Date(ts).toLocaleDateString([], {
    weekday: "long",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function formatMessageDateTime(ts: number): string {
  return new Date(ts).toLocaleString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatThreadActivity(lastMessageAt: number | null): string {
  if (lastMessageAt === null) return "No messages";
  return relativeLabel(lastMessageAt);
}

export function kindLabel(kind: string): string {
  switch (kind) {
    case "channel":
      return "Channel";
    case "direct":
      return "Direct";
    case "linked":
      return "Linked";
    default:
      return kind;
  }
}

export function visibilityLabel(visibility: string): string {
  return visibility === "org" ? "Organization" : "Private";
}

export function formatOrgRole(role: string): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

export function formatLegacyRole(role: string | null): string {
  if (role === null) return "Member";
  switch (role) {
    case "admin":
      return "Admin";
    case "maker":
      return "Maker";
    case "client":
      return "Client";
    default:
      return "Member";
  }
}

export function roleBadgeVariant(
  role: string,
): "default" | "outline" | "secondary" {
  switch (role) {
    case "owner":
    case "admin":
      return "default";
    case "staff":
      return "outline";
    case "maker":
      return "outline";
    default:
      return "secondary";
  }
}

export function legacyRoleBadgeVariant(
  role: string | null,
): "default" | "outline" | "secondary" {
  if (role === null) return "secondary";
  switch (role) {
    case "admin":
      return "default";
    case "maker":
      return "outline";
    default:
      return "secondary";
  }
}

export function threadStatusLabel(status: string): string {
  switch (status) {
    case "cancelled":
      return "Cancelled";
    case "rejected":
      return "Rejected";
    case "claimed":
      return "Claimed";
    default:
      return status.charAt(0).toUpperCase() + status.slice(1);
  }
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
  if (parts.length < 2) return "";
  return (parts.pop() ?? "").toLowerCase();
}

// Resolve a MIME type for uploads: explicit map first (some Linux browsers
// report an empty file.type), then browser value, then octet-stream.
const EXT_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  tiff: "image/tiff",
  tif: "image/tiff",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  avi: "video/x-msvideo",
  mkv: "video/x-matroska",
  stl: "model/stl",
  obj: "model/obj",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  "3mf": "application/vnd.ms-3mfdocument",
  step: "application/step",
  stp: "application/step",
  pdf: "application/pdf",
  dxf: "image/vnd.dxf",
  dwg: "image/vnd.dwg",
  ai: "application/postscript",
  eps: "application/postscript",
  psd: "image/vnd.adobe.photoshop",
};

export function resolveUploadType(file: File): string {
  return (
    EXT_MIME[fileExtension(file.name)] ??
    (file.type || "application/octet-stream")
  );
}
