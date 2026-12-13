import { readSettings, serverOrigin } from "./rules.js";

const $ = (/** @type {string} */ id) => /** @type {HTMLInputElement} */ (document.getElementById(id));
const radios = /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('input[name="open"]'));
const HINTS = {
  desktop: "Choose Always allow when Chrome first asks.",
  browser: "Issues open in Lira in the same tab.",
};

const settings = readSettings(await chrome.storage.sync.get(null));

function showEnabled(enabled = $("enabled").checked) {
  $("settings").toggleAttribute("data-off", !enabled);
}
function showOpen(open = settings.open) {
  for (const radio of radios) radio.checked = radio.value === open;
  $("hint").textContent = HINTS[open];
}
/** Any answer from the server means Lira is running there; only a failed connection means it isn't. */
async function showStatus(server = settings.server) {
  const status = $("status");
  status.dataset.state = "checking";
  $("status-text").textContent = "Checking…";
  const up = await fetch(`${server}/api/profiles`, { cache: "no-store", signal: AbortSignal.timeout(2000) }).then(
    () => true,
    () => false,
  );
  if ($("server").value !== server) return;
  status.dataset.state = up ? "up" : "down";
  $("status-text").textContent = up ? "Running" : "Not running";
}

$("enabled").checked = settings.enabled;
$("server").value = settings.server;
showEnabled();
showOpen();
void showStatus();

$("enabled").addEventListener("change", () => {
  showEnabled();
  void chrome.storage.sync.set({ enabled: $("enabled").checked });
});
for (const radio of radios)
  radio.addEventListener("change", () => {
    showOpen(/** @type {"desktop" | "browser"} */ (radio.value));
    void chrome.storage.sync.set({ open: radio.value });
  });
$("server").addEventListener("change", () => {
  const origin = serverOrigin($("server").value);
  $("error").hidden = !!origin;
  $("server").setAttribute("aria-invalid", String(!origin));
  if (!origin) return;
  $("server").value = origin;
  void chrome.storage.sync.set({ server: origin });
  void showStatus(origin);
});
