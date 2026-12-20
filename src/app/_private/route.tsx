import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { environmentManager, useQuery } from "@tanstack/react-query";
import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { ProfileProvider } from "@/components/sidebar/profile-context";

export const Route = createFileRoute("/_private")({
  component: RouteComponent,
  beforeLoad: async ({ context, location }) => {
    if (environmentManager.isServer() && !context.isAuthenticated) {
      throw redirect({
        to: "/login",
        search: { redirect: location.href },
      });
    }

    const profile = await context.queryClient.ensureQueryData(
      convexQuery(api.identity.profiles.getMyProfile, {}),
    );

    return {
      role: profile.role,
    };
  },
  loader: async (opts) => {
    await opts.context.queryClient.ensureQueryData(
      convexQuery(api.identity.profiles.getMyProfile, {}),
    );
  },
});

function RouteComponent() {
  const { data, isPending } = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );

  return (
    <ProfileProvider profile={data} isPending={isPending}>
      <Outlet />
    </ProfileProvider>
  );
}
