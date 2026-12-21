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
    <div className="mx-auto grid w-full min-w-0 max-w-6xl gap-4 py-2 sm:py-4">
      <PageHeader
        title="Settings"
        description="Organization profile, notifications, announcements, and webhooks."
      />

      <Tabs defaultValue="organization" className="min-w-0 gap-4">
        <TabsList className="group-data-horizontal/tabs:h-auto grid w-full grid-cols-2 gap-1 p-1.5 sm:inline-flex sm:w-fit sm:gap-0 sm:p-1">
          <TabsTrigger value="organization" className="min-h-11 sm:h-full">
            Organization
          </TabsTrigger>
          <TabsTrigger value="notifications" className="min-h-11 sm:h-full">
            Notifications
          </TabsTrigger>
          <TabsTrigger value="announcements" className="min-h-11 sm:h-full">
            Announcements
          </TabsTrigger>
          <TabsTrigger value="webhooks" className="min-h-11 sm:h-full">
            Webhooks
          </TabsTrigger>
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
