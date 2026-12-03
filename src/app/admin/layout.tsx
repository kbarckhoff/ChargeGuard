import { AppFrame } from "@/components/layout/AppFrame";

// Admin area: platform owners and Admins of the active workspace (its people).
export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return <AppFrame adminOnly>{children}</AppFrame>;
}
