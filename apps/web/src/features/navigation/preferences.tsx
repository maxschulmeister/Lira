import { useNotificationOptions } from "../inbox/notification-options";
import { parseEmoticons, EMOTICONS_DEFAULT, EMOTICONS_LABEL } from "@lira/shared/emoticons";
import { localeWeekStart, parseWeekStart, WEEK_START_LABEL, WEEK_START_OPTIONS } from "@lira/shared/week-start";
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { Button, IconButton } from "../../components/button";
import { ConfirmDialog, Dialog } from "../../components/dialog";
import { Icon, type IconName } from "../../components/icons";
import { Select } from "../../components/select";
import { Switch } from "../../components/switch";
import { Text } from "../../components/text";
import { desktopBridge } from "../../lib/desktop";
import { fetchApi } from "../../lib/profile";
import { useThemePreference } from "../../lib/theme";
import { automationsKey, homeViewKey, sendCommentKey, weekStartKey, emoticonsKey } from "../../state/browser-preferences";
import { useDesktopUpdate } from "../../state/desktop-updates";
import { refetchProperties } from "../../state/server-data";
import { useStoredState } from "../../state/stored-state";
import type { BackgroundServiceState } from "@lira/contracts/desktop-bridge";
import { GITHUB_STATUS_PATH, type GitHubStatus } from "@lira/contracts/github-status";
import {
  AUTO_ASSIGN_DEFAULTS,
  AUTO_ASSIGN_LABELS,
  parseAutoAssign,
  type AutoAssignPreferences,
} from "@lira/shared/auto-assign";
import {
  DEFAULT_HOME_VIEW,
  HOME_VIEW_LABEL,
  HOME_VIEW_OPTIONS,
  parseHomeView,
  type DefaultHomeView,
} from "@lira/shared/home-view";
import { THEME_LABEL, THEME_OPTIONS, type ThemePreference } from "@lira/shared/theme";
import {
  credentialStoreDescription,
  credentialStoreInfoOf,
  credentialStoreOptions,
  type CredentialStoreInfo,
  type CredentialStoreKind,
} from "@lira/shared/credential-store";
import {
  parseSendCommentOn,
  SEND_COMMENT_ON_DEFAULT,
  SEND_COMMENT_ON_LABEL,
  SEND_COMMENT_ON_OPTIONS,
  type SendCommentOn,
} from "@lira/shared/send-comment";
import { ui } from "./app-navigation";
import {
  openSettings,
  readPendingSettingsSection,
  resetPendingSettingsSection,
  type SettingsSection,
} from "./settings-nav";
export { openSettings, type SettingsSection };

/** The rail's groups, in the order of Linear's Preferences modal (Preferences, Code, Account); About is ours. */
const GROUPS: { heading: string; items: [SettingsSection, string, IconName][] }[] = [
  { heading: "Preferences", items: [["preferences", "General", "display"], ["appearance", "Appearance", "appearance"], ["notifications", "Notifications", "inbox"]] },
  { heading: "Code", items: [["github", "GitHub", "branch"]] },
  { heading: "Account", items: [["connection", "Jira connection", "link"]] },
  { heading: "Lira", items: [["about", "About", "help"]] },
];
const sectionLabel = (id: SettingsSection) => GROUPS.flatMap((group) => group.items).find(([item]) => item === id)?.[1];

/** Linear shows Preferences as a modal over the app above its compact width (880px), and as a full page at or below it. */
const MODAL_MEDIA = "(min-width: 881px)";
const subscribeModalMedia = (onChange: () => void) => {
  const media = matchMedia(MODAL_MEDIA);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
};
const useModalWidth = () => useSyncExternalStore(subscribeModalMedia, () => matchMedia(MODAL_MEDIA).matches, () => true);

/** `title` is the section's heading; Linear's first card on a page (General's) has none, the page's title naming it. */
function SettingsCard({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="settings-section">
      {title && (
        <Text as="h3" variant="regularPlus" className="settings-section-title">
          {title}
        </Text>
      )}
      <div className="settings-card">{children}</div>
    </section>
  );
}

/** One boolean preference row inside a Linear Settings card. */
function PreferenceSwitch({
  name,
  description,
  checked,
  onChange,
}: {
  name: string;
  description?: string;
  checked: boolean;
  onChange: () => void;
}) {
  return (
    <Switch
      aria-label={name}
      isSelected={checked}
      onChange={onChange}
      className="settings-row cursor-default"
    >
      <span className="flex min-w-0 flex-col gap-[3px]">
        <Text variant="smallPlus">{name}</Text>
        {description && <Text variant="mini" color="muted">{description}</Text>}
      </span>
      <Switch.Indicator />
    </Switch>
  );
}

function NotificationSettings() {
  const options = useNotificationOptions();
  return (
    <div className="settings-sections">
      <h1 className="settings-title">Notifications</h1>
      <SettingsCard title="Desktop notifications">
        {options.desktop.map((row, index) => (
          <div key={row.label}>
            <PreferenceSwitch name={row.label} checked={row.value} onChange={row.onChange} />
            {index === 0 && options.enabled && (
              <div className="settings-row">
                <Text variant="smallPlus">Verify OS banners</Text>
                <Button variant="secondary" size="small" onClick={options.sendTest}>Send test</Button>
              </div>
            )}
          </div>
        ))}
      </SettingsCard>
      <SettingsCard title="General notifications">
        {options.categories.map((row) => (
          <PreferenceSwitch key={row.label} name={row.label} checked={row.value} onChange={row.onChange} />
        ))}
      </SettingsCard>
    </div>
  );
}

/** One choice preference row inside a Linear Settings card. */
function PreferenceSelect<T extends string>({
  name,
  description,
  value,
  options,
  onChange,
}: {
  name: string;
  description: string;
  value: T;
  options: readonly { value: T; name: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="settings-row">
      <span className="flex min-w-0 flex-col gap-[3px]">
        <Text variant="smallPlus">{name}</Text>
        <Text variant="mini" color="muted">
          {description}
        </Text>
      </span>
      <Select
        label={name}
        value={value}
        align="end"
        onValueChange={(next) => {
          const option = options.find((option) => option.value === next);
          if (option) onChange(option.value);
        }}
        className="shrink-0"
      >
        {options.map((option) => (
          <Select.Option key={option.value} value={option.value}>
            {option.name}
          </Select.Option>
        ))}
      </Select>
    </div>
  );
}

/** One About row: a name with its version, a status line, and the one action that moves it on. */
function UpdateRow({ name, version, status, action }: {
  name: string;
  version: string;
  status?: string;
  action?: { label: string; run?: () => void };
}) {
  return (
    <div className="settings-row">
      <span className="flex min-w-0 flex-col gap-[3px]">
        <Text variant="smallPlus">
          {name} <span className="text-fg-3 tabular-nums">{version}</span>
        </Text>
        {status && <Text variant="mini" color="muted">{status}</Text>}
      </span>
      {action && (
        <Button type="button" variant="secondary" size="small" disabled={!action.run} onClick={action.run} className="shrink-0">
          {action.label}
        </Button>
      )}
    </div>
  );
}

type ServerUpdate = { status: "idle" | "available" | "installing" | "error"; currentVersion: string; availableVersion?: string; message?: string };
const errorOf = async (response: Response, fallback: string) => {
  const body: unknown = await response.json().catch(() => null);
  return body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : fallback;
};

/** The server Lira runs on: the hourly check run now, then the same install the update toast offers. */
function ServerUpdateRow() {
  const [update, setUpdate] = useState<ServerUpdate>();
  const [busy, setBusy] = useState<"checking" | "installing">();
  const [note, setNote] = useState<string>();
  useEffect(() => {
    void fetch("/api/updates", { cache: "no-store" })
      .then((response) => (response.ok ? (response.json() as Promise<ServerUpdate>) : undefined))
      .then(setUpdate, () => {});
  }, []);
  const check = async () => {
    setBusy("checking");
    setNote(undefined);
    try {
      const response = await fetch("/api/updates/check", { method: "POST" });
      if (!response.ok) return setNote(await errorOf(response, "Could not check for updates."));
      const next = (await response.json()) as ServerUpdate;
      setUpdate(next);
      if (next.status === "idle") setNote("Up to date.");
    } catch {
      setNote("Could not reach Lira.");
    } finally {
      setBusy(undefined);
    }
  };
  const install = async () => {
    setBusy("installing");
    setNote(undefined);
    const response = await fetch("/api/updates", { method: "POST" }).catch(() => undefined);
    if (response?.ok) return setNote("Installing. Lira reconnects on its own.");
    setBusy(undefined);
    setNote(response ? await errorOf(response, "Could not install the update.") : "Could not reach Lira.");
  };
  if (!update) return null;
  const available = update.status === "available" && update.availableVersion;
  return (
    <UpdateRow
      name="Lira"
      version={update.currentVersion}
      status={note ?? (available ? `Version ${update.availableVersion} is available.` : update.message)}
      action={
        busy === "checking" ? { label: "Checking…" }
          : busy === "installing" || update.status === "installing" ? { label: "Updating…" }
          : available ? { label: "Update", run: () => void install() }
          : { label: "Check for updates", run: () => void check() }
      }
    />
  );
}

/** Lira's one updater, chosen as the sidebar pill chooses it (update-pill.ts): the desktop app updates itself and
 *  installs the server it carries, so where it can update, it is the only row; elsewhere the server updates itself. */
function UpdatesRow() {
  const desktop = useDesktopUpdate();
  return desktop?.enabled ? <DesktopUpdateRow update={desktop} /> : <ServerUpdateRow />;
}

/** The desktop app itself (electron-updater, apps/desktop/src/updates.ts): check, download, then restart to install. */
function DesktopUpdateRow({ update }: { update: NonNullable<ReturnType<typeof useDesktopUpdate>> }) {
  if (!desktopBridge) return null;
  const desktop = desktopBridge;
  const run = (action: () => Promise<unknown>) => () => void action().catch(() => {});
  const version = update.downloadedVersion ?? update.availableVersion;
  const [status, action]: [string | undefined, { label: string; run?: () => void } | undefined] =
    update.status === "disabled" ? [update.message ?? "Updates are off in this build.", undefined]
      : update.status === "checking" ? [undefined, { label: "Checking…" }]
      : update.status === "available" ? [`Version ${version} is available.`, { label: "Download", run: run(desktop.downloadUpdate) }]
      : update.status === "downloading" ? [`Downloading version ${version}.`, { label: `${update.downloadPercent ?? 0}%` }]
      : update.status === "downloaded" ? [`Version ${version} is ready.`, { label: "Restart to update", run: run(desktop.installUpdate) }]
      : [update.status === "up-to-date" ? "Up to date." : update.status === "error" ? (update.message ?? undefined) : undefined,
        { label: "Check for updates", run: run(desktop.checkForUpdate) }];
  return <UpdateRow name="Lira" version={update.currentVersion} status={status} action={action} />;
}

const PREFERENCE_IDS = Object.keys(AUTO_ASSIGN_LABELS) as (keyof AutoAssignPreferences)[];

type AuthTokenInfo = {
  site: string;
  email: string;
  tokenUpdatedAt?: string;
  tokenPage: string;
} & Partial<CredentialStoreInfo>;

/** Where the token lives; a change moves it, and the old copy is removed only once the new one is saved. */
/** Lira's server outliving the app: off by default, so quitting Lira stops it; the desktop app alone can turn it on. */
function DesktopApplicationCard() {
  const [state, setState] = useState<BackgroundServiceState>();
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    void desktopBridge?.backgroundService?.().then((next) => live && setState(next), () => {});
    return () => {
      live = false;
    };
  }, []);

  if (!state?.available || !desktopBridge?.setBackgroundService) return null;
  const set = desktopBridge.setBackgroundService;

  const apply = async (enabled: boolean) => {
    setSaving(true);
    setError("");
    setState({ ...state, enabled });
    try {
      setState(await set(enabled));
    } catch (failure) {
      setState({ ...state, enabled: !enabled });
      setError(failure instanceof Error && failure.message ? failure.message : "Could not change the background setting.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsCard title="Desktop application">
      <PreferenceSwitch
        name="Keep Lira running in the background"
        description={saving ? "Restarting Lira's server…" : "Start Lira at login and keep it syncing after you quit the app."}
        checked={state.enabled}
        onChange={() => {
          // Not disabled while saving: a disabled switch drops focus to <body>.
          if (saving) return;
          if (state.enabled) void apply(false);
          else setConfirming(true);
        }}
      />
      {error && (
        <div className="py-3">
          <Text as="p" role="alert" variant="mini" className="text-(--red-text)">
            {error}
          </Text>
        </div>
      )}
      {confirming && (
        <ConfirmDialog
          title="Keep Lira running in the background?"
          description="Lira will start when you log in and keep syncing with Jira after you quit the app. Turn this off here at any time, or remove everything with Lira › Uninstall Lira…"
          confirmLabel="Keep running"
          tone="primary"
          onConfirm={() => {
            setConfirming(false);
            void apply(true);
          }}
          close={() => setConfirming(false)}
        />
      )}
    </SettingsCard>
  );
}

function TokenStorageCard({ info, onChanged }: { info: AuthTokenInfo; onChanged: (next: AuthTokenInfo) => void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const stores = credentialStoreInfoOf(info);
  const options = credentialStoreOptions(stores);

  const choose = async (store: CredentialStoreKind) => {
    if (store === stores.credentialStore || saving) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetchApi("/api/auth/store", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ store }),
      });
      const data = (await res.json().catch(() => ({}))) as Partial<AuthTokenInfo> & { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        setError(data.error || "Could not move the Jira token.");
        return;
      }
      onChanged({ ...info, ...data });
    } catch {
      setError("Could not reach the local server.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsCard title="Token storage">
      <div className="settings-row">
        <span className="flex min-w-0 flex-col gap-[3px]">
          <Text variant="smallPlus">Keep API token in</Text>
          <Text variant="mini" color="muted">
            {credentialStoreDescription(stores.credentialStore, stores)}
          </Text>
        </span>
        <Select
          label="Keep API token in"
          value={stores.credentialStore}
          align="end"
          // Not disabled while saving: a disabled trigger drops focus to <body>; `choose` ignores a second pick.
          disabled={options.length < 2}
          onValueChange={(next) => {
            const option = options.find((option) => option.value === next);
            if (option) void choose(option.value);
          }}
          className="shrink-0"
        >
          {options.map((option) => (
            <Select.Option key={option.value} value={option.value}>
              {option.name}
            </Select.Option>
          ))}
        </Select>
      </div>
      {(stores.tokenFromEnvironment || stores.plaintextCopy || error) && (
        <div className="py-3">
          {stores.plaintextCopy && (
            <Text as="p" role="alert" variant="mini" className="text-(--st-review)">
              A plain-text copy of the token is still at {stores.plaintextCopy}. Delete that file.
            </Text>
          )}
          {stores.tokenFromEnvironment && (
            <Text as="p" variant="mini" color="muted">
              JIRA_EMAIL and JIRA_TOKEN in this server's environment override the saved token.
            </Text>
          )}
          {error && (
            <Text as="p" role="alert" variant="mini" className="text-(--red-text)">
              {error}
            </Text>
          )}
        </div>
      )}
    </SettingsCard>
  );
}

function formatTokenAge(iso?: string): string | null {
  if (!iso) return null;
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const days = Math.floor(ms / 86_400_000);
  if (days === 0) return "Updated today";
  if (days === 1) return "Updated 1 day ago";
  return `Updated ${days} days ago`;
}

function JiraConnectionPage({
  info,
  onUpdated,
  onStoreChanged,
}: {
  info: AuthTokenInfo | null;
  onUpdated: (at?: string) => void;
  onStoreChanged: (next: AuthTokenInfo) => void;
}) {
  const [token, setToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [savedMessage, setSavedMessage] = useState("");

  if (!info) {
    return (
      <div className="settings-sections">
        <div>
          <h1 className="settings-title">Jira connection</h1>
          <Text as="p" variant="small" color="muted" className="mt-1">
            Jira API token management is not available in this environment.
          </Text>
        </div>
      </div>
    );
  }

  const host = (() => {
    try {
      return new URL(info.site).host;
    } catch {
      return info.site;
    }
  })();
  const age = formatTokenAge(info.tokenUpdatedAt);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setError("Paste your new Jira API token.");
      return;
    }
    setSaving(true);
    setError("");
    setSavedMessage("");
    try {
      const res = await fetchApi("/api/auth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: trimmed }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        tokenUpdatedAt?: string;
      };
      if (!res.ok || !data.ok) {
        setError(data.error || "Could not verify the Jira API token.");
        return;
      }
      setToken("");
      onUpdated(data.tokenUpdatedAt);
      setSavedMessage("API token updated. Sync resumed.");
      void refetchProperties();
    } catch {
      setError("Could not reach the local server.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="settings-sections">
      <div>
        <h1 className="settings-title">Jira connection</h1>
        <Text as="p" variant="small" color="muted" className="mt-1">
          Manage your connected Jira Cloud workspace and rotate expired API tokens without restarting.
        </Text>
      </div>

      <SettingsCard title="Connected account">
        <div className="settings-row">
          <span className="flex min-w-0 flex-col gap-[3px]">
            <Text variant="smallPlus">Jira site</Text>
            <Text variant="mini" color="muted">
              {host}
            </Text>
          </span>
          <a
            href={info.site}
            target="_blank"
            rel="noreferrer"
            className="settings-link shrink-0"
          >
            Open Jira ↗
          </a>
        </div>
        <div className="settings-row">
          <span className="flex min-w-0 flex-col gap-[3px]">
            <Text variant="smallPlus">Account email</Text>
            <Text variant="mini" color="muted">
              {info.email}
            </Text>
          </span>
          {age && (
            <Text variant="mini" color="muted">
              {age}
            </Text>
          )}
        </div>
      </SettingsCard>

      <TokenStorageCard info={info} onChanged={onStoreChanged} />

      <SettingsCard title="API token">
        <div className="flex flex-col gap-3 py-4">
          <div className="flex items-center justify-between gap-2">
            <Text variant="mini" color="muted">
              Paste a new Atlassian API token to reconnect your Jira account.
            </Text>
            <a
              href={info.tokenPage}
              target="_blank"
              rel="noreferrer"
              className="settings-link shrink-0"
            >
              Create new token ↗
            </a>
          </div>
          <form onSubmit={(e) => void onSubmit(e)} className="flex items-center gap-2">
            <input
              type="password"
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
                if (error) setError("");
                if (savedMessage) setSavedMessage("");
              }}
              placeholder="Paste new Jira API token"
              aria-label="New Jira API token"
              autoComplete="off"
              className="h-8 min-w-0 flex-1 rounded-md border border-(--border-solid-thin) bg-btn px-2.5 text-[13px] text-fg placeholder:text-fg-3 focus:border-accent focus:outline-none"
            />
            <Button type="submit" size="small" disabled={saving || !token.trim()}>
              {saving ? "Verifying…" : "Update token"}
            </Button>
          </form>
          {error && (
            <Text as="p" role="alert" variant="mini" className="text-(--red-text)">
              {error}
            </Text>
          )}
          {savedMessage && (
            <Text as="p" role="status" variant="mini" className="text-(--st-done)">
              {savedMessage}
            </Text>
          )}
        </div>
      </SettingsCard>

    </div>
  );
}

/** What each GitHub state says, and what to do about it. */
function gitHubSummary(status: GitHubStatus | undefined): { title: string; detail: ReactNode } {
  const gh = (command: string) => <code className="settings-code">{command}</code>;
  if (!status) return { title: "Checking…", detail: "Looking for a GitHub login on this computer." };
  switch (status.state) {
    case "connected":
      return {
        title: `Connected as ${status.account}`,
        detail: status.source === "gh"
          ? <>From the GitHub CLI's active account. Switch it with {gh("gh auth switch")}.</>
          : <>From the {gh("GITHUB_TOKEN")} environment variable.</>,
      };
    case "missing":
      return { title: "Not connected", detail: <>Install the GitHub CLI ({gh("brew install gh")}), then run {gh("gh auth login")}.</> };
    case "signed-out":
      return { title: "Not connected", detail: <>The GitHub CLI is installed but signed out. Run {gh("gh auth login")}.</> };
    case "rejected":
      return {
        title: "GitHub refused the token",
        detail: status.source === "gh" ? <>Sign in again with {gh("gh auth login")}.</> : <>Replace {gh("GITHUB_TOKEN")}.</>,
      };
    case "unreachable":
      return { title: "Couldn't reach GitHub", detail: "Check your connection, then check again." };
  }
}

/** Whether pull requests come in from GitHub as well as Jira's development panel, and as whom: a fresh check each time. */
const readGitHubStatus = (): Promise<GitHubStatus> =>
  fetch(GITHUB_STATUS_PATH, { cache: "no-store" })
    .then((res) => (res.ok ? (res.json() as Promise<GitHubStatus>) : Promise.reject(new Error(String(res.status)))))
    .catch(() => ({ state: "unreachable", source: "gh" }));

function GitHubPage() {
  const [status, setStatus] = useState<GitHubStatus>();
  const [checking, setChecking] = useState(true);
  useEffect(() => {
    let live = true;
    void readGitHubStatus().then((next) => {
      if (!live) return;
      setStatus(next);
      setChecking(false);
    });
    return () => {
      live = false;
    };
  }, []);
  const check = async () => {
    setChecking(true);
    setStatus(await readGitHubStatus());
    setChecking(false);
  };
  const { title, detail } = gitHubSummary(checking ? undefined : status);
  return (
    <div className="settings-sections">
      <div>
        <h1 className="settings-title">GitHub</h1>
        <Text as="p" variant="small" color="muted" className="mt-1">
          Pull requests whose branch, title or description names an issue key show on that issue, beside the ones Jira links.
        </Text>
      </div>
      <SettingsCard title="Account">
        <div className="settings-row">
          <span className="flex min-w-0 flex-col gap-[3px]">
            <Text variant="smallPlus" data-github-state={checking ? "checking" : status?.state}>{title}</Text>
            <Text variant="mini" color="muted">{detail}</Text>
          </span>
          <Button type="button" variant="secondary" size="small" disabled={checking} onClick={() => void check()} className="shrink-0">
            Check again
          </Button>
        </div>
      </SettingsCard>
    </div>
  );
}

/**
 * Settings (⌘K "Preferences", G then S, ⌘,): Linear's Preferences modal over the app, with its grouped rail and a Close; at
 * Linear's compact width and below, its full page with "Back to app" instead.
 */
export function Preferences() {
  const modal = useModalWidth();
  const [section, setSection] = useState<SettingsSection>(() => readPendingSettingsSection());
  // Linear's compact width (768–880px) keeps the navigation rail off-canvas behind the header's Menu button.
  const [navOpen, setNavOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    resetPendingSettingsSection();
  }, []);
  const [authInfo, setAuthInfo] = useState<AuthTokenInfo | null>(null);
  const [homeView, setHomeView] = useStoredState<DefaultHomeView>(
    homeViewKey(),
    parseHomeView,
    DEFAULT_HOME_VIEW,
    "Could not save preferences in this browser",
  );
  const [emoticons, setEmoticons] = useStoredState(emoticonsKey(), parseEmoticons, EMOTICONS_DEFAULT, "Could not save preferences in this browser");
  const [weekStart, setWeekStart] = useStoredState(weekStartKey(), parseWeekStart, undefined, "Could not save preferences in this browser");
  const [sendCommentOn, setSendCommentOn] = useStoredState<SendCommentOn>(
    sendCommentKey(),
    parseSendCommentOn,
    SEND_COMMENT_ON_DEFAULT,
    "Could not save preferences in this browser",
  );
  const [theme, setTheme] = useThemePreference();
  const [prefs, setPrefs] = useStoredState(
    automationsKey(),
    parseAutoAssign,
    AUTO_ASSIGN_DEFAULTS,
    "Could not save preferences in this browser",
  );

  const close = () => ui.send({ type: "overlay.close" });

  useEffect(() => {
    let active = true;
    void fetchApi("/api/auth/token")
      .then((res) => (res.ok ? (res.json() as Promise<AuthTokenInfo>) : null))
      .then((data) => {
        if (active && data?.site && data?.email) setAuthInfo(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    // The modal is a Dialog, which closes on Escape itself.
    if (modal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Let open popovers/selects consume Escape first.
      if (document.querySelector('[role="listbox"], [role="menu"]')) return;
      event.preventDefault();
      // An open compact rail closes first and hands focus back to its Menu button; Settings stays open (as Linear's does).
      if (navOpen) {
        setNavOpen(false);
        menuButton.current?.focus();
        return;
      }
      ui.send({ type: "overlay.close" });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modal, navOpen]);

  const navItem = (id: SettingsSection, label: string, icon: IconName) => {
    const active = section === id;
    return (
      <button
        key={id}
        type="button"
        onClick={() => {
          setSection(id);
          setNavOpen(false);
        }}
        aria-current={active ? "page" : undefined}
        className="settings-nav-item"
      >
        <span className="settings-nav-icon">
          <Icon name={icon} size={16} />
        </span>
        <span className="truncate">{label}</span>
      </button>
    );
  };

  const nav = (
    <nav aria-label="Settings navigation" className="settings-nav">
      {GROUPS.map(({ heading, items }) => (
        <div key={heading} className="settings-nav-group">
          <div className="settings-nav-heading">{heading}</div>
          {items.map(([id, label, icon]) => navItem(id, label, icon))}
        </div>
      ))}
    </nav>
  );
  const content = (
    <div className="settings-content">
      {section === "preferences" ? (
        <div className="settings-sections">
          <div>
            <h1 className="settings-title">General</h1>
          </div>

          <SettingsCard>
            <PreferenceSelect
              {...HOME_VIEW_LABEL}
              value={homeView}
              options={HOME_VIEW_OPTIONS}
              onChange={setHomeView}
            />
            <PreferenceSelect
              {...WEEK_START_LABEL}
              value={weekStart ?? localeWeekStart(navigator.language)}
              options={WEEK_START_OPTIONS}
              onChange={setWeekStart}
            />
            <PreferenceSwitch {...EMOTICONS_LABEL} checked={emoticons} onChange={() => setEmoticons(!emoticons)} />
            <PreferenceSelect
              {...SEND_COMMENT_ON_LABEL}
              value={sendCommentOn}
              options={SEND_COMMENT_ON_OPTIONS}
              onChange={setSendCommentOn}
            />
          </SettingsCard>

          <DesktopApplicationCard />

          <SettingsCard title="Workflows">
            {PREFERENCE_IDS.map((id) => (
              <PreferenceSwitch
                key={id}
                {...AUTO_ASSIGN_LABELS[id]}
                checked={prefs[id]}
                onChange={() => setPrefs({ ...prefs, [id]: !prefs[id] })}
              />
            ))}
          </SettingsCard>
        </div>
      ) : section === "notifications" ? (
        <NotificationSettings />
      ) : section === "appearance" ? (
        <div className="settings-sections">
          <div>
            <h1 className="settings-title">Appearance</h1>
          </div>
          <SettingsCard title="Interface and theme">
            <PreferenceSelect<ThemePreference>
              {...THEME_LABEL}
              value={theme}
              options={THEME_OPTIONS}
              onChange={setTheme}
            />
          </SettingsCard>
        </div>
      ) : section === "github" ? (
        <GitHubPage />
      ) : section === "about" ? (
        <div className="settings-sections">
          <div>
            <h1 className="settings-title">About</h1>
          </div>
          <SettingsCard title="Updates">
            <UpdatesRow />
          </SettingsCard>
        </div>
      ) : (
        <JiraConnectionPage
          info={authInfo}
          onUpdated={(at) =>
            setAuthInfo((prev) => (prev ? { ...prev, tokenUpdatedAt: at ?? prev.tokenUpdatedAt } : prev))
          }
          onStoreChanged={setAuthInfo}
        />
      )}
    </div>
  );

  if (modal)
    return (
      <Dialog label="Preferences" close={close} width={1020} placement="settings">
        <div className="settings-shell settings-modal">
          <aside className="settings-sidebar">{nav}</aside>
          {/* Linear focuses the content pane, so opening shows no ring and the arrow keys scroll it. */}
          <main className="settings-main" data-autofocus>
            {content}
          </main>
          <Dialog.Close className="settings-modal-close" />
        </div>
      </Dialog>
    );
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Preferences"
      className="settings-shell settings-page fixed inset-0 z-40 flex bg-app text-fg"
    >
      {navOpen && (
        <button
          aria-label="Close settings menu"
          tabIndex={-1}
          className="settings-nav-backdrop"
          onClick={() => setNavOpen(false)}
        />
      )}
      <aside
        className="settings-sidebar flex w-[244px] shrink-0 flex-col"
        data-nav-open={navOpen || undefined}
      >
        <div className="settings-back-row">
          <button
            type="button"
            onClick={close}
            className="settings-back"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M10 3.5L5.5 8L10 12.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>Back to app</span>
          </button>
        </div>
        {nav}
      </aside>

      <main className="settings-main min-w-0 flex-1 overflow-y-auto bg-panel">
        {/* Linear's compact settings header: its Menu button opens the rail the two-pane layout docks (live at 800: 44px tall). */}
        <div className="settings-compact-header">
          <IconButton ref={menuButton} label="Settings menu" aria-expanded={navOpen} onClick={() => setNavOpen(true)}>
            <Icon name="side" />
          </IconButton>
          <span className="settings-compact-title">{sectionLabel(section)}</span>
        </div>
        {content}
      </main>
    </div>
  );
}
