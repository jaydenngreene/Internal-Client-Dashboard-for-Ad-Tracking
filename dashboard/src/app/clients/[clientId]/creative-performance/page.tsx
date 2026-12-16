import { Suspense } from "react";
import { CreativePerformanceClient } from "./creative-performance-client";

export default async function CreativePerformancePage({ params }: { params: Promise<{ clientId: string }> }) {
  const { clientId } = await params;
  return (
    <Suspense>
      <CreativePerformanceClient clientId={clientId} />
    </Suspense>
  );
}
