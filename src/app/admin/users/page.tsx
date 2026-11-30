import { redirect } from "next/navigation";

// Users now live on /admin (the old Hospitals and Users & Roles tabs are gone).
export default function AdminUsersPage() {
  redirect("/admin");
}
