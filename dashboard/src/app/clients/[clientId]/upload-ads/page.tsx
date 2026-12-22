import { UploadAdsClient } from "./upload-ads-client";

export default async function UploadAdsPage({
  params,
}: {
  params: Promise<{ clientId: string }>;
}) {
  const { clientId } = await params;
  return <UploadAdsClient clientId={clientId} />;
}
