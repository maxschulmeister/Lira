# Desktop switching under load

Run these commands from the repo root with dependencies installed.

```sh
bun run perf:desktop 100000
bun run perf:desktop 100000 --explore
bun run perf:desktop 100000 --stress
bun run perf:desktop 120000 --many-boards
```

The first command runs the benchmark and prints JSON. The second opens the same seeded workspace for manual testing. Close the window to discard it. The default is 50,000 tickets across two boards. Pass a total of at least 100.

Stress mode runs 100 board switches and 900 issue switches in groups of 50 forward and 50 back. It uses 20 ms pauses instead of 300 ms, settles for five seconds, then measures renderer CPU over 15 idle seconds as a percentage of one core. Compare stress runs separately from the shorter benchmark.

Each run builds the minified web app and opens it in a fresh Electron profile. An in-memory API supplies deterministic issues, descriptions, labels, and assignees. The benchmark runs without a server or Jira credentials. It isolates renderer costs and excludes live sync, network delays, and the packaged app's main process.

Leave the window in front during an automated run. After the full issue count loads, the benchmark switches boards ten times, opens the first issue, steps forward six times with J, then back six times with K. It checks the target title and waits for the activity placeholder to disappear. Escape and J must then focus the next card with a single selection.

Each timing ends one animation frame after the destination appears. The summary gives median and maximum elapsed milliseconds and mean renderer CPU milliseconds per action. The memory figures sample the renderer working set in MiB. They exclude other processes and can miss short spikes. Compare several fresh runs at the same ticket count.

With `--many-boards`, tickets are split evenly across 12 boards. Two laps visit each board once per lap with a 250 ms pause after each switch. The report includes the renderer working set and DOM element count five seconds after the last switch. Combine with `--explore` for manual testing.

## Whole desktop startup

Run `bun run profile:startup --issues 100000 --seconds 35` in Rex for a fresh desktop shell, Bun backend and synthetic Jira. This exercises a cold sync on one board. The fixture supports issue paging and empty enrichment results. It does not simulate a real inbox, sprint history or pull requests.

The profile directory contains separate Electron and server process samples. Align them by `unixMs` and compare the same PID across samples. For one-core CPU percent, divide the change in cumulative CPU seconds by elapsed wall seconds and multiply by 100. Working sets share pages, so adding them overstates physical memory. The run includes profiler overhead, and syncing or enrichment may still be active at the last sample.
