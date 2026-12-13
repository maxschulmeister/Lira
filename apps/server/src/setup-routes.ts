import { localApiRoutes, localOnly } from "@lira/shared/local-request";
import type { LocalSettings } from "./config";
import { credentialStoreKind, keychainAvailable, type CredentialStoreInfo } from "./credentials";
import { TOKEN_PAGE } from "./jira-problem";
import {
  normalizeSiteInput,
  type connectJiraAccount,
  type saveInstanceSetup,
  type searchSetupBoards,
  type verifySetupBoards,
} from "./setup-service";

export type SetupDefaults = {
  site: string;
  email: string;
  hasToken: boolean;
  boards: number[];
  writes: boolean;
} & CredentialStoreInfo;


export type SetupRoutesDeps<Index> = {
  index: Index;
  profileId?: string;
  defaults: () => SetupDefaults;
  envToken: () => string | undefined;
  currentSettings: () => LocalSettings;
  connect: typeof connectJiraAccount;
  searchBoards: typeof searchSetupBoards;
  verifyBoards: typeof verifySetupBoards;
  saveSetup: typeof saveInstanceSetup;
  reloadRuntime: () => Promise<void>;
  log?: (message: string) => void;
};

export function createSetupRoutes<Index>(deps: SetupRoutesDeps<Index>) {
  let completing = false;
  const setupPayload = () => ({
    needsSetup: true as const,
    profileId: deps.profileId,
    ...deps.defaults(),
    tokenPage: TOKEN_PAGE,
  });
  const resolveToken = (given: unknown) =>
    typeof given === "string" && given.trim() ? given.trim() : (deps.envToken()?.trim() ?? "");

  return localApiRoutes({
    "/*": deps.index,
    "/api/client": localOnly(() => Response.json(setupPayload())),
    "/api/setup/status": localOnly(() => Response.json(setupPayload())),
    "/api/setup/connect": {
      POST: localOnly(async (req: Request) => {
        try {
          const body = (await req.json().catch(() => ({}))) as {
            site?: unknown;
            email?: unknown;
            token?: unknown;
          };
          const result = await deps.connect({
            site: typeof body.site === "string" ? body.site : "",
            email: typeof body.email === "string" ? body.email : "",
            token: resolveToken(body.token),
          });
          return Response.json(result);
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : "Could not connect to Jira." },
            { status: 422 },
          );
        }
      }),
    },
    "/api/setup/boards": {
      POST: localOnly(async (req: Request) => {
        try {
          const body = (await req.json().catch(() => ({}))) as {
            site?: unknown;
            email?: unknown;
            token?: unknown;
            name?: unknown;
          };
          const result = await deps.searchBoards({
            site: typeof body.site === "string" ? body.site : "",
            email: typeof body.email === "string" ? body.email : "",
            token: resolveToken(body.token),
            name: typeof body.name === "string" ? body.name : "",
          });
          return Response.json(result);
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : "Could not search Jira boards." },
            { status: 422 },
          );
        }
      }),
    },
    "/api/setup/complete": {
      POST: localOnly(async (req: Request) => {
        if (completing) {
          return Response.json({ error: "Setup is already finishing." }, { status: 409 });
        }
        completing = true;
        try {
          const body = (await req.json().catch(() => ({}))) as {
            site?: unknown;
            email?: unknown;
            token?: unknown;
            boards?: unknown;
            writes?: unknown;
            credentialStore?: unknown;
          };
          const credentialStore = credentialStoreKind(body.credentialStore) ?? deps.defaults().credentialStore;
          if (credentialStore === "keychain" && !keychainAvailable()) {
            throw new Error('This computer has no system keychain Lira can use. Choose "Private file" instead.');
          }
          const site = normalizeSiteInput(typeof body.site === "string" ? body.site : "");
          const email = typeof body.email === "string" ? body.email.trim() : "";
          const token = resolveToken(body.token);
          const rawBoards = Array.isArray(body.boards)
            ? body.boards.filter((b): b is number | string => typeof b === "number" || typeof b === "string")
            : [];
          const boards = await deps.verifyBoards({ site, email, token, boards: rawBoards });
          const writes = body.writes !== false;
          await deps.saveSetup(
            { email, token },
            { ...deps.currentSettings(), site, boards, writes, credentialStore },
          );
          await deps.reloadRuntime();
          (deps.log ?? console.log)(
            `[setup] configured ${new URL(site).host} (${boards.length} space${boards.length === 1 ? "" : "s"})`,
          );
          return Response.json({ ok: true, site, boards, writes });
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : "Could not complete setup." },
            { status: 422 },
          );
        } finally {
          completing = false;
        }
      }),
    },
  });
}
