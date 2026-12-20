import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useConvex, useMutation } from "convex/react";
import { ConvexError } from "convex/values";
import { Camera, Loader2, User } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { CurrentUserProfile } from "@/components/sidebar/profile-context";
import { useProfile } from "@/components/sidebar/profile-context";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { useIsMobile } from "@/hooks/use-mobile";
import { getRateLimitErrorMessage } from "@/lib/rate-limit";

type UserProfile = CurrentUserProfile;

type UserProfilePanelVariant = "dialog" | "sheet";

export function UserProfileDialog({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const isMobile = useIsMobile();
  const { profile, isPending } = useProfile();
  const variant: UserProfilePanelVariant = isMobile ? "sheet" : "dialog";

  const content = open ? (
    isPending ? (
      <UserProfilePanel variant={variant}>
        <div className="pt-4 text-sm text-muted-foreground">
          Loading profile...
        </div>
      </UserProfilePanel>
    ) : profile ? (
      <UserProfileForm
        key={profile._id}
        profile={profile}
        onOpenChange={setOpen}
        variant={variant}
      />
    ) : (
      <UserProfilePanel variant={variant}>
        <div className="pt-4 text-sm text-muted-foreground">
          Profile unavailable.
        </div>
      </UserProfilePanel>
    )
  ) : null;

  if (isMobile) {
    return (
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>{children}</SheetTrigger>
        {content}
      </Sheet>
    );
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      {content}
    </Dialog>
  );
}

function UserProfilePanel({
  variant,
  children,
}: {
  variant: UserProfilePanelVariant;
  children: React.ReactNode;
}) {
  const title = (
    <>
      <User className="h-5 w-5 text-primary" />
      Edit Profile
    </>
  );

  if (variant === "sheet") {
    return (
      <SheetContent
        side="bottom"
        overlayClassName="z-[590]"
        className="z-[600] max-h-[90vh] overflow-y-auto bg-background text-foreground p-0"
      >
        <SheetHeader className="border-b border-border/40">
          <SheetTitle className="flex items-center gap-2 text-lg font-black uppercase tracking-tighter">
            {title}
          </SheetTitle>
        </SheetHeader>
        <div className="px-6 pb-6">{children}</div>
      </SheetContent>
    );
  }

  return (
    <DialogContent
      overlayClassName="z-[590]"
      className="z-[600] sm:max-w-md bg-background text-foreground border-border"
    >
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">{title}</DialogTitle>
      </DialogHeader>
      {children}
    </DialogContent>
  );
}

function UserProfileForm({
  profile,
  onOpenChange,
  variant,
}: {
  profile: UserProfile;
  onOpenChange: (open: boolean) => void;
  variant: UserProfilePanelVariant;
}) {
  const { filesGateway } = api;
  const convex = useConvex();
  const updateProfile = useMutation(api.identity.profiles.updateMyProfile);
  const generateUploadUrl = useMutation(filesGateway.files.generateUploadUrl);
  const trackUpload = useMutation(filesGateway.files.trackUpload);

  const [name, setName] = useState(profile.name);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState<string | null>(
    null,
  );
  const [isSaving, setIsSaving] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
    };
  }, [pendingPreviewUrl]);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (fileInputRef.current) fileInputRef.current.value = "";
    if (!file) return;

    if (file.size > 1 * 1024 * 1024) {
      toast.error("Image must be less than 1 MB");
      return;
    }

    if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
    setPendingFile(file);
    setPendingPreviewUrl(URL.createObjectURL(file));
  };

  const handleSave = async () => {
    if (!name.trim()) {
      toast.error("Name cannot be empty");
      return;
    }

    setIsSaving(true);
    try {
      let profilePicFileId: Id<"fileRecords"> | undefined;

      if (pendingFile) {
        const uploadUrl = await generateUploadUrl({});
        const result = await fetch(uploadUrl, {
          method: "POST",
          headers: { "Content-Type": pendingFile.type },
          body: pendingFile,
        });
        if (!result.ok) throw new Error("Upload failed");
        const { storageId: sid } = (await result.json()) as {
          storageId: Id<"_storage">;
        };
        const tracked = await trackUpload({
          originalName: pendingFile.name,
          type: pendingFile.type,
          upload: sid,
        });
        profilePicFileId = tracked.fileId;
        for (let attempt = 0; attempt < 10; attempt++) {
          const statuses = await convex.query(
            filesGateway.files.getFileStatuses,
            {
              fileIds: [tracked.fileId],
            },
          );
          const status = statuses.find(
            (entry) => entry.fileId === tracked.fileId,
          );
          if (!status) break;
          if (
            status.status === "flagged" ||
            status.moderationStatus === "flagged"
          ) {
            throw new Error(
              "Profile photo was removed for violating content policies.",
            );
          }
          if (status.eligible) break;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }

      await updateProfile({
        name: name.trim(),
        ...(profilePicFileId ? { profilePicFileId } : {}),
      });

      toast.success("Profile updated");
      setIsSaving(false);
      onOpenChange(false);
    } catch (error) {
      const rateLimitMsg = getRateLimitErrorMessage(error);
      if (rateLimitMsg) {
        toast.error(rateLimitMsg);
        setIsSaving(false);
        return;
      }
      const message =
        error instanceof ConvexError
          ? String(error.data)
          : error instanceof Error
            ? error.message
            : "Failed to update profile";
      toast.error(message);
      setIsSaving(false);
    }
  };

  const previewSrc = pendingPreviewUrl ?? profile.profilePicUrl ?? null;
  const hasChanges = name !== profile.name || pendingFile !== null;

  return (
    <UserProfilePanel variant={variant}>
      <div className="flex flex-col gap-6 pt-4">
        <div className="flex items-center gap-4">
          <div className="relative shrink-0">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="h-16 w-16 rounded-full bg-muted/50 border border-border/40 flex items-center justify-center overflow-hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              {previewSrc ? (
                <img
                  src={previewSrc}
                  alt={name || profile.name}
                  className="w-full h-full object-cover"
                />
              ) : (
                <User className="h-7 w-7 text-muted-foreground/40" />
              )}
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="absolute -bottom-1 -right-1 p-1.5 bg-primary text-primary-foreground rounded-full shadow pointer-events-none"
              tabIndex={-1}
              aria-hidden
            >
              <Camera className="h-3 w-3" />
            </button>
            <input
              type="file"
              ref={fileInputRef}
              onChange={handleFileSelect}
              accept="image/*"
              className="sr-only"
              tabIndex={-1}
            />
          </div>

          <div className="flex flex-col gap-0.5">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Profile Photo
            </span>
            <span className="text-xs text-muted-foreground/60">
              JPG, PNG or GIF · max 1 MB
            </span>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="text-xs text-primary hover:underline text-left mt-0.5"
            >
              {pendingFile ? pendingFile.name : "Upload photo"}
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <Label
            htmlFor="profile-name"
            className="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
          >
            Display Name
          </Label>
          <Input
            id="profile-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) =>
              e.key === "Enter" && !isSaving && hasChanges && handleSave()
            }
            placeholder="Your name"
            className="h-9 bg-muted/40 shadow-none border-border/40"
          />
        </div>

        <div className="flex justify-end gap-2 pt-2 border-t border-border/40">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={isSaving}
            className="text-muted-foreground"
          >
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={handleSave}
            disabled={isSaving || !hasChanges}
            className="bg-primary text-primary-foreground hover:bg-primary/90"
          >
            {isSaving ? (
              <>
                <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                Saving…
              </>
            ) : (
              "Save Changes"
            )}
          </Button>
        </div>
      </div>
    </UserProfilePanel>
  );
}
