const configuredUrl = process.env.NEXT_PUBLIC_API_URL?.replace(/\/$/, '');

/** Null means the website was deployed without the API address. */
export const API_URL: string | null =
  configuredUrl || (process.env.NODE_ENV === 'development' ? 'http://localhost:4000' : null);

export interface ShopEndpoint {
  id: string;
  method: string;
  path: string;
  summary: string;
  changesState: boolean;
}

interface OpenApiOperation {
  operationId: string;
  summary: string;
  'x-changes-state': boolean;
}

/** Reads the specification. This also proves that the backend is awake. */
export async function fetchEndpoints(signal: AbortSignal): Promise<ShopEndpoint[]> {
  const response = await fetch(`${API_URL}/api/specification`, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error(`The backend answered with status ${response.status}.`);
  const document = (await response.json()) as {
    paths: Record<string, Record<string, OpenApiOperation>>;
  };
  return Object.entries(document.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, operation]) => ({
      id: operation.operationId,
      method: method.toUpperCase(),
      path,
      summary: operation.summary,
      changesState: operation['x-changes-state'],
    })),
  );
}
