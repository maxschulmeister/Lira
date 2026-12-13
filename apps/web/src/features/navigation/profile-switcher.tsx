import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ActionMenu, type ActionEntry } from "../../components/action-menu";
import { Button } from "../../components/button";
import { Dialog, DIALOG } from "../../components/dialog";
import { TextInput } from "../../components/field";
import { ExpandChevrons } from "../../components/icons";
import { readStored } from "../../lib/browser-storage";
import { defaultProfileId, isProfileId, profileId, profilePath } from "../../lib/profile";
import { useCommand } from "./commands";
import { openSettings } from "./settings-nav";

type Profile = { id: string; label: string };
type ProfileDirectory = { profiles: Profile[]; addProfileUrl?: string };
const directoryUrl = "/api/profiles";
const currentId = profileId ?? defaultProfileId;
const storedDirectoryKey = "localboard:workspaces";

/** The last workspace list this browser saw, so the menu button paints its name before /api/profiles answers. */
function storedDirectory(): ProfileDirectory | undefined {
  return readStored(storedDirectoryKey,
    (data) => Array.isArray(data) ? { profiles: data.filter(isProfile) } : undefined, undefined);
}

function storeDirectory(directory: ProfileDirectory) {
  try {
    localStorage.setItem(storedDirectoryKey, JSON.stringify(directory.profiles));
  } catch {}
}

function isProfile(value: unknown): value is Profile {
  return typeof value === "object" && value !== null &&
    "id" in value && isProfileId(value.id) && "label" in value && typeof value.label === "string";
}

async function loadProfiles(signal: AbortSignal): Promise<ProfileDirectory | undefined> {
  const response = await fetch(directoryUrl, { signal });
  if (!response.ok) return;
  const data: unknown = await response.json();
  if (typeof data !== "object" || data === null || !("profiles" in data) ||
      !Array.isArray(data.profiles)) return;
  const profiles = data.profiles.filter(isProfile);
  const addProfileUrl = "addProfileUrl" in data && typeof data.addProfileUrl === "string" &&
    URL.canParse(data.addProfileUrl, location.origin)
    ? new URL(data.addProfileUrl, location.origin)
    : undefined;
  return {
    profiles,
    addProfileUrl: addProfileUrl?.origin === location.origin &&
      addProfileUrl.protocol === location.protocol ? addProfileUrl.href : undefined,
  };
}

function reloadRestoredPage(event: PageTransitionEvent) {
  if (event.persisted) location.reload();
}

function switchTo(url: string) {
  window.addEventListener("pageshow", reloadRestoredPage, { once: true });
  location.assign(url);
}

/** Linear's workspace menu (`zsr` in startup-root): the name button at the sidebar's top opens it, and its Switch workspace
 *  submenu lists each workspace, then Add an account…. ⌥-click, or O then W, opens that list directly. Linear's other rows
 *  (members, desktop download, log out) have no counterpart here. */
export function ProfileSwitcher({ mark, caret, className }: { mark?: ReactNode; caret?: ReactNode; className?: string }) {
  const [stored] = useState(storedDirectory);
  const [directory, setDirectory] = useState<ProfileDirectory>();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [direct, setDirect] = useState(false);
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void loadProfiles(request.signal).then(
      (profiles) => {
        if (request.signal.aborted) return;
        setDirectory(profiles);
        if (profiles) storeDirectory(profiles);
      },
      () => {},
    );
    return () => request.abort();
  }, []);
  const open = (at: HTMLElement, switcher: boolean) => {
    if (!directory) void loadProfiles(new AbortController().signal).then(setDirectory, () => {});
    setDirect(switcher);
    setAnchor(at);
  };
  useCommand("switch-workspace", () => {
    if (!button) return false;
    open(button, true);
    return true;
  });

  if (!mark && !profileId && !directory && !stored) return null;

  const label = (directory ?? stored)?.profiles.find((profile) => profile.id === currentId)?.label ??
    profileId ?? "LocalBoard";
  const workspaces: ActionEntry[] = directory ? [
    ...directory.profiles.map((profile) => ({
      name: profile.label,
      selected: profile.id === currentId,
      run: profile.id === currentId ? undefined : () => switchTo(profilePath(profile.id)),
    })),
    {
      name: "Add an account…",
      divider: directory.profiles.length > 0,
      run: () => directory.addProfileUrl ? switchTo(directory.addProfileUrl) : setAdding(true),
    },
  ] : [{ name: "Could not load workspaces", disabledReason: "The workspace list is unavailable." }];
  const entries: ActionEntry[] = direct
    ? workspaces
    : [
        { name: "Settings", shortcut: ["G", "S"], run: () => openSettings("preferences") },
        { name: "Switch workspace", shortcut: ["O", "W"], divider: true, search: "hidden", children: workspaces },
      ];

  return (
    <div className="contents" onClick={(event) => event.stopPropagation()}>
      <Button
        ref={setButton}
        type="button"
        variant="borderless"
        aria-label="Workspace menu"
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        className={className}
        onClick={(event) => {
          if (anchor) setAnchor(null);
          else open(event.currentTarget, event.altKey);
        }}
      >
        {mark}
        <span className="min-w-0 truncate">{label}</span>
        {caret ?? <ExpandChevrons expanded={!!anchor} size={14} />}
      </Button>
      {anchor && (
        <ActionMenu label={direct ? "Switch workspace" : "Workspace"} anchor={anchor} entries={entries} close={() => setAnchor(null)} />
      )}
      {adding && <AddProfile close={() => setAdding(false)} />}
    </div>
  );
}

function AddProfile({ close }: { close: () => void }) {
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);
    setFailure("");
    try {
      const response = await fetch(directoryUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim() }),
      });
      const data: unknown = await response.json();
      if (typeof data !== "object" || data === null) throw new Error("Could not add the account.");
      if (!response.ok || !("id" in data) || !isProfileId(data.id))
        throw new Error("error" in data && typeof data.error === "string" ? data.error : "Could not add the account.");
      switchTo(profilePath(data.id));
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not add the account.");
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog label="Add an account" width={DIALOG.CONFIRM_WIDTH} close={saving ? () => {} : close}>
      <form onSubmit={(event) => void submit(event)}>
        <Dialog.Header><Dialog.Title>Add an account</Dialog.Title><Dialog.Close /></Dialog.Header>
        <Dialog.Body className="flex flex-col gap-2">
          <label htmlFor="profile-name">Name</label>
          <TextInput id="profile-name" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
          {failure && <span role="alert" className="text-red-500">{failure}</span>}
        </Dialog.Body>
        <Dialog.Footer>
          <Button type="button" variant="secondary" disabled={saving} onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={saving || !name.trim()}>{saving ? "Adding…" : "Continue"}</Button>
        </Dialog.Footer>
      </form>
    </Dialog>
  );
}
