import { redirect } from "next/navigation";

// /assessment moved to /setup (inside the client workspace). Keep old links working.
export default async function AssessmentRedirect({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    if (Array.isArray(v)) v.forEach((x) => q.append(k, x));
    else if (v != null) q.set(k, v);
  }
  const qs = q.toString();
  redirect(qs ? `/setup?${qs}` : "/setup");
}
