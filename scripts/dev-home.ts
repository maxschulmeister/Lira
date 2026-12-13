import { homedir } from "node:os";
import path from "node:path";

/** The development server's data folder and port. Prod (the installed service) owns the default app root and :4747. */
export const DEV_HOME = process.env.LIRA_DEV_HOME?.trim() || path.join(homedir(), "Library", "Application Support", "Lira-dev");
export const DEV_PORT = 4800;
