const profileRoute = /^\/p\/([a-z0-9][a-z0-9-]{0,59})(?=\/|$)/;

export const isProfileId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,59}$/.test(id);

export const profileOf = (pathname: string) => profileRoute.exec(pathname)?.[1];
export const profileId = typeof location === "undefined" ? undefined : profileOf(location.pathname);
export const defaultProfileId = "default";
export const isolatedProfile = profileId && profileId !== defaultProfileId ? profileId : undefined;
export const profilePath = (id: string) => id === defaultProfileId ? "/" : `/p/${id}`;
export const profileBasepath = profileId ? `/p/${profileId}` : "";

export const appPath = (path: string) => profileBasepath + path;
export const routePath = (path: string) => path.replace(profileRoute, "") || "/";
export const profileKey = (key: string) => isolatedProfile ? `lira:profile:${isolatedProfile}:${key}` : key;

const apiPath = /^\/api\/(?!p\/|profiles(?:[/?#]|$))/;
const sameOriginPath = (url: string) =>
  typeof location !== "undefined" && url.startsWith(`${location.origin}/`)
    ? url.slice(location.origin.length)
    : url;

export const isApiURL = (url: string) => sameOriginPath(url).startsWith("/api/");

/** Scope the app's API routes while preserving cross-origin URLs and already scoped attachment links. */
export function apiURL(url: string): string {
  if (!profileId) return url;
  const path = sameOriginPath(url);
  return apiPath.test(path)
    ? url.slice(0, url.length - path.length) + path.replace(apiPath, `/api/p/${profileId}/`)
    : url;
}

export const fetchApi = (url: string, init?: RequestInit) => fetch(apiURL(url), init);
