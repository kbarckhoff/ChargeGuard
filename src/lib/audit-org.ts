// The client (org) an engagement belongs to, for middleware (Edge): plain fetch
// with the service role, no Node APIs. Null when unknown or on any error.
export async function auditOrgId(auditId: string, product: string): Promise<string | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key || !/^[0-9a-f-]{36}$/i.test(auditId)) return null;
  try {
    const headers = { apikey: key, Authorization: `Bearer ${key}` };
    const a = await fetch(`${url}/rest/v1/audits?id=eq.${auditId}&select=org_id`, { headers });
    const org = ((await a.json()) as any[])?.[0]?.org_id as string | undefined;
    if (!org) return null;
    const o = await fetch(`${url}/rest/v1/organizations?id=eq.${org}&select=id,product`, { headers });
    const row = ((await o.json()) as any[])?.[0];
    return row && String(row.product || "").toLowerCase() === product ? org : null;
  } catch { return null; }
}
