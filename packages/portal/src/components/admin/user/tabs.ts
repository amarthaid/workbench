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
