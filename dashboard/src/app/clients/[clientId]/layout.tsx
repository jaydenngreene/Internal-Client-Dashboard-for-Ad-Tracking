import { RecentClientTracker } from "@/components/recent-client-tracker";
import { ViewOnlyBanner } from "@/components/view-only-banner";
import { SetupChecklist } from "@/components/setup-checklist";

export default async function ClientLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ clientId: string }>;
}) {
  const { clientId } = await params;
  return (
    <>
      <RecentClientTracker clientId={clientId} />
      <ViewOnlyBanner clientId={clientId} />
      {children}
      <SetupChecklist clientId={clientId} />
    </>
  );
}
