import { getDemoUser } from "@/lib/auth/demo-mode";
import { SkillHome } from "@/components/SkillHome";

export const dynamic = "force-dynamic";

export default async function DemoHome() {
  const user = await getDemoUser();
  return <SkillHome user={user} demoMode />;
}
