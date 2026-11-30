import { redirect } from "next/navigation";

// Legacy path: the home page is now the Portfolio.
export default function LegacyDashboardRedirect() {
  redirect("/portfolio");
}
