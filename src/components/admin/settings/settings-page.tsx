import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AnnouncementsSection } from "./announcements-section";
import {
  MyNotificationPreferences,
  NotificationSettingsForm,
} from "./notifications-settings";
import { OrganizationSettings } from "./organization-settings";
import { TemplatesSection } from "./templates-section";
import { WebhooksSection } from "./webhooks-section";

export function SettingsPage() {
  return (
    <div className="mx-auto grid w-full min-w-0 max-w-6xl gap-6 py-8">
      <header className="grid gap-1">
        <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
          Admin · Settings
        </p>
        <h1 className="text-2xl font-medium tracking-tight">Settings</h1>
        <p className="text-sm text-muted-foreground">
          Organization profile, notifications, announcements, and webhooks.
        </p>
      </header>

      <Tabs defaultValue="organization" className="min-w-0 gap-4">
        <TabsList className="max-w-full justify-start overflow-x-auto">
          <TabsTrigger value="organization">Organization</TabsTrigger>
          <TabsTrigger value="notifications">Notifications</TabsTrigger>
          <TabsTrigger value="announcements">Announcements</TabsTrigger>
          <TabsTrigger value="webhooks">Webhooks</TabsTrigger>
        </TabsList>
        <TabsContent value="organization">
          <OrganizationSettings />
        </TabsContent>
        <TabsContent value="notifications" className="grid gap-6">
          <NotificationSettingsForm />
          <TemplatesSection />
          <MyNotificationPreferences />
        </TabsContent>
        <TabsContent value="announcements">
          <AnnouncementsSection />
        </TabsContent>
        <TabsContent value="webhooks">
          <WebhooksSection />
        </TabsContent>
      </Tabs>
    </div>
  );
}
