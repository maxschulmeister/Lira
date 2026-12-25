/**
 * This file is the entry point for the React app, it sets up the root
 * element and renders the App component to the DOM.
 *
 * It is included in `apps/web/src/index.html`.
 */

import { StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { App } from "./App";
import { BootScreen } from "./boot-screen";
import { Button } from "./components/button";
import { Text } from "./components/text";
import { Tooltip } from "./components/tooltip";
import { ignoreBenignErrors } from "./lib/benign-errors";
import { handOverBootShell } from "./boot-shell";
import { installScrollbarProbe } from "./lib/scrollbar-probe";
import { installTheme } from "./lib/theme";
import { ErrorBoundary, errorText, useFailure } from "./components/error-boundary";
import { hydrateBootSnapshot, load } from "./state/app-load";

/** Downloads the browser's local data; loaded on demand so a broken app module graph can still offer it. */
const backup = () =>
  import("./state/local-database").then(
    (m) => m.downloadLocalBackup(),
    () => undefined,
  );

/**
 * The whole app failed to render: Linear's bootstrap error layout (`BootScreen`), with what failed, Reload, and Backup
 * so local edits are safe before anything else. Self-contained: no router, store or tooltip, which may be what broke.
 * It replaces the boot splash too, since #root then holds something that isn't loading (boot-shell.ts).
 */
function AppError() {
  const { error } = useFailure();
  return (
    <BootScreen
      role="alert"
      title="Something went wrong"
      actions={
        <>
          <Button variant="secondary" size="medium" onClick={() => location.reload()}>
            Reload
          </Button>
          <Button variant="secondary" size="medium" onClick={() => void backup()}>
            Download backup
          </Button>
        </>
      }
    >
      <Text color="muted">{errorText(error)}</Text>
      <Text color="muted">Your local edits are kept. Download a backup if this happens again after reloading.</Text>
    </BootScreen>
  );
}

ignoreBenignErrors(window);
hydrateBootSnapshot();
void load();
installTheme();
// Before the first render, as Linear's boot probe runs before its app: the scrollbars are thin and themed from the first frame.
installScrollbarProbe();

const elem = document.getElementById("root")!;
// Watching starts before the first render, so the shell goes as soon as the app paints its first screen.
handOverBootShell(elem);
const app = (
  <StrictMode>
    {/* A render error anywhere, boot included, shows what failed instead of an empty page or a stuck splash. */}
    <ErrorBoundary fallback={<AppError />}>
      {/* The page's one tooltip state: every title tooltip, hover card and edge tooltip below shares it. */}
      <Tooltip.Provider>
        <App />
      </Tooltip.Provider>
    </ErrorBoundary>
  </StrictMode>
);

// https://bun.com/docs/bundler/hot-reloading#import-meta-hot-data
type HotData = { root?: Root };
((import.meta.hot.data as HotData).root ??= createRoot(elem)).render(app);
