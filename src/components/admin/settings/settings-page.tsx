import { PageHeader } from "@/components/admin/shared/page-header";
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
    <div className="mx-auto grid w-full min-w-0 max-w-6xl grid-cols-1 gap-4 py-2 sm:py-4">
      <PageHeader
        title="Settings"
        description="Organization profile, notifications, announcements, and webhooks."
      />

      <Tabs defaultValue="organization">
        <div className="max-w-full overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <TabsList>
            <TabsTrigger value="organization">Organization</TabsTrigger>
            <TabsTrigger value="notifications">Notifications</TabsTrigger>
            <TabsTrigger value="announcements">Announcements</TabsTrigger>
            <TabsTrigger value="webhooks">Webhooks</TabsTrigger>
          </TabsList>
        </div>
        <TabsContent value="organization">
          <OrganizationSettings />
        </TabsContent>
        <TabsContent value="notifications">
          <div className="grid gap-4">
            <NotificationSettingsForm />
            <TemplatesSection />
            <MyNotificationPreferences />
          </div>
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
