import type { ReactNode } from "react";
import { LiraLogo } from "./components/lira-logo";
import { Text } from "./components/text";
import { ProfileSwitcher } from "./features/navigation/profile-switcher";

/**
 * What the app shows instead of the boot shell when its first load can't finish: a centred column, the splash's logo 32px above a title (title2, labelTitle) and the reason
 * (regular, labelMuted) 16px apart, then the buttons 40px below. It stays up through every retry until the app loads,
 * so the page is never blank (BJ-277). `role` is "alert" for an error, "status" for a wait.
 */
export function BootScreen({
  role,
  title,
  children,
  actions,
}: {
  role: "alert" | "status";
  title: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div role={role} data-boot-screen className="flex h-screen flex-col items-center justify-center bg-app px-4">
      <div className="flex max-w-[440px] flex-col items-center gap-10 text-center">
        <div className="flex flex-col items-center gap-8">
          <LiraLogo size={32} />
          <div className="flex flex-col items-center gap-4">
            <Text as="h1" variant="title2" color="title">
              {title}
            </Text>
            {children}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {actions}
          <ProfileSwitcher />
        </div>
      </div>
    </div>
  );
}
