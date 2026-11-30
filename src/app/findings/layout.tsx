import { ClientFrame } from "@/components/layout/AppFrame";

// Inside a client: sidebar, client top bar and tabs (see ClientShell).
export default function Layout({ children }: { children: React.ReactNode }) {
  return <ClientFrame>{children}</ClientFrame>;
}
