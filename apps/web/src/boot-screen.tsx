import type { ReactNode } from "react";
import { Text } from "./components/text";
import { ProfileSwitcher } from "./features/navigation/profile-switcher";

/** The splash's mark (index.html #loading-logo), so a load that can't finish keeps the boot look. */
function BootMark() {
  return (
    <svg aria-hidden width="32" height="32" viewBox="0 0 16 16" className="fill-fg-4">
      <path d="M1.292 6A7 7 0 1 1 10 14.708V6.4A0.4 0.4 0 0 0 9.6 6Z" />
      <path d="M1.072 7H9V14.928A7 7 0 0 1 8 15V8.4A0.4 0.4 0 0 0 7.6 8H1A7 7 0 0 1 1.072 7ZM1.072 9H7V14.928A7 7 0 0 1 6 14.708V10.4A0.4 0.4 0 0 0 5.6 10H1.292A7 7 0 0 1 1.072 9ZM1.675 11H5V14.325A7 7 0 0 1 1.675 11Z" />
    </svg>
  );
}

/**
 * What the app shows instead of the boot shell when its first load can't finish: Linear's bootstrap error screen (`Y`,
 * LoadApplicationLayout.C6gKgsF9.js): a centred column, the logo 32px above a title (title2, labelTitle) and the reason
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
          <BootMark />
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
