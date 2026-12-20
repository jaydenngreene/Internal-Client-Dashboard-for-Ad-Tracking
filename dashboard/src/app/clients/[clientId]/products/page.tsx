import { Suspense } from "react";
import { ProductsClient } from "./products-client";

export default async function ProductsPage({
  params,
}: {
  params: Promise<{ clientId: string }>;
}) {
  const { clientId } = await params;
  return (
    <Suspense>
      <ProductsClient clientId={clientId} />
    </Suspense>
  );
}
