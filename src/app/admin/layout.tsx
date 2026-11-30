import { AppFrame } from "@/components/layout/AppFrame";

// Admin area is platform-owner only (the firm managing all hospital clients).
export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return <AppFrame ownerOnly>{children}</AppFrame>;
}
