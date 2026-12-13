/** Whether Lira can read GitHub's pull requests, for Settings: `GET /api/github` (a fresh check). */
export type GitHubTokenSource = "GITHUB_TOKEN" | "gh";
export type GitHubStatus =
  | { state: "connected"; account: string; source: GitHubTokenSource }
  /** No `GITHUB_TOKEN` and no `gh` on the user's PATH. */
  | { state: "missing" }
  /** `gh` is installed but signed in to no github.com account. */
  | { state: "signed-out" }
  /** GitHub refused the token (401): expired or revoked. */
  | { state: "rejected"; source: GitHubTokenSource }
  /** GitHub didn't answer (offline, or an outage). */
  | { state: "unreachable"; source: GitHubTokenSource };

export const GITHUB_STATUS_PATH = "/api/github";
