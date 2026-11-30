import { redirect } from "next/navigation";

// Runs home was replaced by the Portfolio (one row per client engagement).
export default function RunsRedirect() {
  redirect("/portfolio");
}
