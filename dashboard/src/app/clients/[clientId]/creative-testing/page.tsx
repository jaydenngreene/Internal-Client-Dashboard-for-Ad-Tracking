import { CreativeTestingClient } from "./creative-testing-client";

export default async function CreativeTestingPage({
  params,
}: {
  params: Promise<{ clientId: string }>;
}) {
  const { clientId } = await params;
  return <CreativeTestingClient clientId={clientId} />;
}
