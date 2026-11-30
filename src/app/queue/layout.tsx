import { AppFrame } from "@/components/layout/AppFrame";

export default function Layout({ children }: { children: React.ReactNode }) {
  return <AppFrame>{children}</AppFrame>;
}
