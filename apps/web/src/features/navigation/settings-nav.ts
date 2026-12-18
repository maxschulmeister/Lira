import { ui } from "./app-navigation";

/** `preferences` is the General page. */
export type SettingsSection = "preferences" | "notifications" | "appearance" | "connection" | "github" | "about";

let pendingSection: SettingsSection = "preferences";

/** Opens Settings directly to a specific section (e.g. from the 401 footer banner). */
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
