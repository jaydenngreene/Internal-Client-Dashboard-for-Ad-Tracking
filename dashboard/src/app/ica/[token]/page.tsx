import { IcaFormClient } from "./ica-form-client";

export default async function IcaFormPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return <IcaFormClient token={decodeURIComponent(token)} />;
}
