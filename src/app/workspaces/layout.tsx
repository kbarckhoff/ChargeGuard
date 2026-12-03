import { AppFrame } from "@/components/layout/AppFrame";

// Workspaces: platform owners only (create a workspace per Converge customer).
export default function WorkspacesLayout({ children }: { children: React.ReactNode }) {
  return <AppFrame ownerOnly>{children}</AppFrame>;
}
