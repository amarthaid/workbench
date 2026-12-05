export const USER_TABS = [
  { id: "overview", label: "Overview" },
  { id: "permissions", label: "Permissions" },
  { id: "identity", label: "Identity" },
  { id: "activity", label: "Activity" },
  { id: "connections", label: "Connections" },
  { id: "spaces", label: "Spaces" },
] as const;

export type UserTabId = (typeof USER_TABS)[number]["id"];

export const isUserTab = (s: string): s is UserTabId => USER_TABS.some((t) => t.id === s);

/** The route of one user's page; the Overview tab has no suffix. */
export const userPath = (id: string, tab: UserTabId = "overview") =>
  `/admin/users/${encodeURIComponent(id)}${tab === "overview" ? "" : `/${tab}`}`;

/**
 * Query options shared by the user page's reads. The page has its own Try
 * again button, so a failure retries once (shortly) and then shows it, instead
 * of keeping the skeleton through the library's default three backed-off tries.
 * A 404 for the user itself resolves to null in fetchAdminUser, so it never retries.
 */
export const USER_QUERY_RETRY = { retry: 1, retryDelay: 500 } as const;
