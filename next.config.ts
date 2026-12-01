import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Use webpack instead of turbopack for stable builds

  // Hide the dev-only "Issues"/build-activity indicator that floats over the
  // bottom-left of the app. It never ships in production, but it clutters the
  // view during audit walkthroughs, so turn it off.
  devIndicators: false,

  // Node-only libraries used by the route handlers (spreadsheets, decks, Word,
  // zips): load them from node_modules at runtime instead of bundling them.
  serverExternalPackages: ["exceljs", "pptxgenjs", "docx", "adm-zip"],
};

export default nextConfig;
