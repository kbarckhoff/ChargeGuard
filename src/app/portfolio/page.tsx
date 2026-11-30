import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadPortfolio } from "@/lib/portfolio-data";
import { PortfolioView } from "@/components/portfolio/PortfolioView";

// Home: every client engagement. Pick one to open its workspace.
export default async function PortfolioPage({ searchParams }: { searchParams: Promise<{ start?: string }> }) {
  const { start } = await searchParams;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const data = await loadPortfolio(createAdminClient(), user!.id);
  return <PortfolioView data={data} openStart={start === "1"} />;
}
