import { AdminControlPanel } from "@/components/AdminControlPanel";

export const metadata = {
  title: "Admin Control Plane · Reel Studio",
  description: "Manage creator licenses, kill-switches, monthly render quotas, app version gates, and live desktop telemetry.",
};

export default function AdminPage() {
  return <AdminControlPanel />;
}
