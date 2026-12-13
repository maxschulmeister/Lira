/**
 * The sidebar's update pill, above Help, as T3 Code's: "Update available" downloads, a fill tracks the download, then
 * "Restart to update" installs. A server-only update installs straight from the first click.
 */
import { useState, type CSSProperties } from "react";
import { Icon } from "../../components/icons";
import { desktopBridge } from "../../lib/desktop";
import { useDesktopUpdate } from "../../state/desktop-updates";
import { installServerUpdate, useServerUpdate } from "../../state/server-updates";
import { updatePill, type UpdatePill } from "./update-pill";

async function run(pill: UpdatePill): Promise<boolean | void> {
  if (pill.source === "server") return void (await installServerUpdate());
  const desktop = desktopBridge;
  if (!desktop) return;
  // The shell quits once the install starts; a refused or failed install comes back as a new state.
  if (pill.step === "ready") return (await desktop.installUpdate()).accepted;
  if (pill.step === "available") return void (await desktop.downloadUpdate());
  if (pill.step !== "failed") return;
  const state = await desktop.updateState();
  if (state.errorContext === "install" && state.status === "downloaded") return void (await desktop.installUpdate());
  if (state.status !== "available") {
    const checked = await desktop.checkForUpdate();
    if (checked.state.status !== "available") return;
  }
  await desktop.downloadUpdate();
}

export function SidebarUpdate() {
  const pill = updatePill(useDesktopUpdate(), useServerUpdate());
  const [restarting, setRestarting] = useState<string>();
  if (!pill) return null;
  const restartingNow = pill.step === "ready" && restarting === pill.version;
  const busy = pill.step === "downloading" || pill.step === "installing" || restartingNow;
  const label =
    restartingNow
      ? "Restarting…"
      : pill.step === "available"
        ? "Update available"
        : pill.step === "downloading"
          ? `Downloading… ${pill.percent}%`
          : pill.step === "ready"
            ? "Restart to update"
            : pill.step === "installing"
              ? "Updating…"
              : "Update failed";
  const title = pill.step === "failed" ? pill.message : `LocalBoard ${pill.version}`;
  return (
    <button
      type="button"
      className="sidebar-update"
      data-step={pill.step}
      aria-busy={busy || undefined}
      disabled={busy}
      title={title}
      style={pill.step === "downloading" ? { "--progress": `${pill.percent}%` } as CSSProperties : undefined}
      onClick={() => {
        if (pill.step === "ready") setRestarting(pill.version);
        void run(pill).then(
          (accepted) => accepted === false && setRestarting(undefined),
          () => setRestarting(undefined),
        );
      }}
    >
      <Icon name={pill.step === "failed" ? "undo" : "download"} />
      <span className="sidebar-update-label">{label}</span>
      <span className="sidebar-update-detail">{pill.step === "failed" ? "Try again" : pill.version}</span>
    </button>
  );
}
