import { Suspense } from "react";
import { ExportClient } from "./export-client";

export default async function ExportPage({
  params,
}: {
  params: Promise<{ clientId: string }>;
}) {
  const { clientId } = await params;
  return (
    <Suspense>
      <ExportClient clientId={clientId} />
    </Suspense>
  );
}
