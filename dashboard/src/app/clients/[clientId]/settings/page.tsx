import { SettingsClient } from "./settings-client";
import { MonthlyBudgetHistory } from "@/components/monthly-budget-history";

export default async function SettingsPage({
  params,
}: {
  params: Promise<{ clientId: string }>;
}) {
  const { clientId } = await params;
  return (
    <>
      <SettingsClient clientId={clientId} />
      <MonthlyBudgetHistory clientId={clientId} />
    </>
  );
}
