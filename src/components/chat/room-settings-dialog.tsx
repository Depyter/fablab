import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { UserRole } from "@convex/constants";
import { useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import { Search, Settings, UserMinus, UserPlus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getRateLimitErrorMessage } from "@/lib/rate-limit";
import { cn } from "@/lib/utils";

interface RoomSettingsDialogProps {
  roomId: Id<"commsConversations">;
  roomName: string;
  trigger?: React.ReactNode;
}

export function RoomSettingsDialog({
  roomId,
  roomName,
  trigger,
}: RoomSettingsDialogProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [newRoomName, setNewRoomName] = useState(roomName);
  const { profile } = useProfile();
  const canManageMembers =
    profile?.role === UserRole.ADMIN || profile?.role === UserRole.MAKER;

  const members = useQuery(api.comms.chat.listConversationMembers, {
    conversationId: roomId,
  });
  const addableUsers = useQuery(api.comms.chat.listAddableMembers, {
    conversationId: roomId,
  });

  const addMember = useMutation(api.comms.chat.addConversationMember);
  const removeMember = useMutation(api.comms.chat.removeConversationMember);
  const updateRoomName = useMutation(api.comms.chat.updateConversationTitle);

  const handleAdd = async (userProfileId: Id<"userProfile">) => {
    try {
      await addMember({ conversationId: roomId, userProfileId });
      toast.success("Member added to workspace");
    } catch (error) {
      const rateLimitMsg = getRateLimitErrorMessage(error);
      if (rateLimitMsg) {
        toast.error(rateLimitMsg);
        return;
      }
      const message =
        error instanceof ConvexError
          ? String(error.data)
          : error instanceof Error
            ? error.message
            : "Failed to add member";
      toast.error(message);
    }
  };

  const handleRemove = async (userProfileId: Id<"userProfile">) => {
    try {
      await removeMember({ conversationId: roomId, userProfileId });
      toast.success("Member removed from workspace");
    } catch (error) {
      const rateLimitMsg = getRateLimitErrorMessage(error);
      if (rateLimitMsg) {
        toast.error(rateLimitMsg);
        return;
      }
      const message =
        error instanceof ConvexError
          ? String(error.data)
          : error instanceof Error
            ? error.message
            : "Failed to remove member";
      toast.error(message);
    }
  };

  const handleSaveName = async () => {
    if (newRoomName.trim() === "" || newRoomName === roomName) return;
    try {
      await updateRoomName({ conversationId: roomId, title: newRoomName });
      toast.success("Workspace name updated");
      setIsOpen(false);
    } catch (error) {
      const rateLimitMsg = getRateLimitErrorMessage(error);
      if (rateLimitMsg) {
        toast.error(rateLimitMsg);
        return;
      }
      const message =
        error instanceof ConvexError
          ? String(error.data)
          : error instanceof Error
            ? error.message
            : "Failed to update workspace name";
      toast.error(message);
    }
  };

  const filteredAddable = addableUsers?.filter((user) =>
    user.name.toLowerCase().includes(searchQuery.toLowerCase()),
  );

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <DialogTrigger asChild>
        {trigger ? (
          trigger
        ) : (
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity hover:bg-sidebar-accent/50 text-sidebar-foreground/50 hover:text-sidebar-foreground z-10"
            onClick={(e) => e.stopPropagation()}
          >
            <Settings className="h-3.5 w-3.5" />
            <span className="sr-only">Manage Members</span>
          </Button>
        )}
      </DialogTrigger>

      <DialogContent
        className="sm:max-w-md bg-background text-foreground border-border"
        onClick={(e) => e.stopPropagation()}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Settings className="h-5 w-5 text-primary" />
            Workspace Settings
          </DialogTitle>
        </DialogHeader>

        <Tabs defaultValue="settings" className="w-full mt-2">
          <TabsList
            className={cn(
              "grid w-full mb-4",
              canManageMembers ? "grid-cols-2" : "grid-cols-1",
            )}
          >
            <TabsTrigger value="settings">Settings</TabsTrigger>
            {canManageMembers && (
              <TabsTrigger value="members">Members</TabsTrigger>
            )}
          </TabsList>

          <TabsContent value="members" className="mt-0">
            <div className="flex flex-col gap-6">
              {/* Current Members Section */}
              <div className="flex flex-col gap-3">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Current Members ({members?.length || 0})
                </h4>
                <div className="flex flex-col gap-2 max-h-50 overflow-y-auto pr-2">
                  {members === undefined ? (
                    <div className="text-xs text-muted-foreground/50">
                      Loading members...
                    </div>
                  ) : members.length === 0 ? (
                    <div className="text-xs text-muted-foreground/50">
                      No members found.
                    </div>
                  ) : (
                    members.map((member) => (
                      <div
                        key={member._id}
                        className="flex items-center justify-between p-2 rounded-md bg-muted/30 border border-border/40"
                      >
                        <div className="flex flex-col">
                          <span className="text-sm font-medium">
                            {member.name}
                          </span>
                          <span className="text-[10px] text-muted-foreground uppercase tracking-widest">
                            {member.role}
                          </span>
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleRemove(member.userProfileId)}
                          className="h-7 px-2 text-destructive hover:bg-destructive/10 hover:text-destructive transition-colors"
                        >
                          <UserMinus className="h-3.5 w-3.5 mr-1" />
                          Remove
                        </Button>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* Add Members Section */}
              <div className="flex flex-col gap-3">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Add Members
                </h4>
                <div className="relative">
                  <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground/50" />
                  <Input
                    placeholder="Search users..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="pl-8 h-9 bg-muted/40 shadow-none border-border/40"
                  />
                </div>
                <div className="flex flex-col gap-2 max-h-50 overflow-y-auto pr-2">
                  {addableUsers === undefined ? (
                    <div className="text-xs text-muted-foreground/50">
                      Loading available users...
                    </div>
                  ) : filteredAddable?.length === 0 ? (
                    <div className="text-xs text-muted-foreground/50 text-center py-4">
                      No available users to add.
                    </div>
                  ) : (
                    filteredAddable?.map((user) => (
                      <div
                        key={user._id}
                        className="flex items-center justify-between p-2 rounded-md hover:bg-muted/40 border border-transparent hover:border-border/40 transition-colors"
                      >
                        <div className="flex flex-col">
                          <span className="text-sm font-medium">
                            {user.name}
                          </span>
                          <span className="text-[10px] text-muted-foreground uppercase tracking-widest">
                            {user.role}
                          </span>
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleAdd(user.userProfileId)}
                          className="h-7 px-2 text-primary hover:bg-primary/10 hover:text-primary transition-colors"
                        >
                          <UserPlus className="h-3.5 w-3.5 mr-1" />
                          Add
                        </Button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </TabsContent>

          <TabsContent value="settings" className="grid gap-4 py-4 mt-0">
            <div className="grid gap-2">
              <Label htmlFor="room-name">Workspace Name</Label>
              <Input
                id="room-name"
                value={newRoomName}
                onChange={(e) => setNewRoomName(e.target.value)}
                placeholder="Enter workspace name"
              />
            </div>
            <Button
              disabled={newRoomName.trim() === "" || newRoomName === roomName}
              onClick={handleSaveName}
            >
              Save Changes
            </Button>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
