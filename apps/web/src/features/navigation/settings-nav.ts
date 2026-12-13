import { ui } from "./app-navigation";

export type SettingsSection = "preferences" | "connection" | "github" | "about";

let pendingSection: SettingsSection = "preferences";

/** Opens the full-page Settings view directly to a specific section (e.g. from the 401 footer banner). */
export function openSettings(section: SettingsSection = "preferences") {
  pendingSection = section;
  ui.send({ type: "overlay.open", overlay: "preferences" });
}

export function readPendingSettingsSection(): SettingsSection {
  return pendingSection;
}

export function resetPendingSettingsSection() {
  pendingSection = "preferences";
}
