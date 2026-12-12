import { IcaClient } from "./ica-client";

export default async function IcaPage({ params }: { params: Promise<{ clientId: string }> }) {
  const { clientId } = await params;
  return <IcaClient clientId={clientId} />;
}
