import { Suspense } from "react";
import { CreativeAdClient } from "./creative-ad-client";

export default async function CreativeAdPage({ params }: { params: Promise<{ clientId: string; adId: string }> }) {
  const { clientId, adId } = await params;
  return (
    <Suspense>
      <CreativeAdClient clientId={clientId} adId={adId} />
    </Suspense>
  );
}
