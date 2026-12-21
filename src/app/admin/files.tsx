import { createFileRoute } from "@tanstack/react-router";
import { FilesPage } from "@/components/admin/files/files-page";

export const Route = createFileRoute("/admin/files")({
  component: FilesPage,
});
