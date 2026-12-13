import { apiURL, profileKey } from "../lib/profile";

const prefix = () => `${profileKey("lira-write-receipt")}:`;
/** Only server receipt IDs live here. The request and its bytes live in user.db, never in a second client queue. */
export function rememberWriteReceipt(id: string) {
  try { localStorage.setItem(prefix() + id, "1"); } catch { /* Existing IndexedDB drafts remain the import source if browser preferences are unavailable. */ }
}
export function forgetWriteReceipt(id: string) { try { localStorage.removeItem(prefix() + id); } catch {} }
export function writeReceiptIds() {
  try { return Object.keys(localStorage).filter(key => key.startsWith(prefix())).map(key => key.slice(prefix().length)); } catch { return []; }
}
export function writeStatusURL(id: string) { return apiURL(`/api/writes/${encodeURIComponent(id)}`); }
