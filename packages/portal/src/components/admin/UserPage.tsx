import { useEffect } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { fetchAdminUser } from "../../api";
import { useAuth } from "../../context/AuthContext";
import { relativeTime, shortDate } from "../../format";
import { Box } from "../ui/Box";
import { EmptyState } from "../ui/EmptyState";
import { ListSkeleton } from "../ui/ListSkeleton";
import { Tabs } from "../ui/Tabs";
import ActivityCard from "./ActivityCard";
import { ADMIN_STALE_MS, CardBody } from "./CardBody";
import { IdentityPanel } from "./IdentityPanel";
import { PermissionsPanel } from "./PermissionsPanel";
import { StatusBadge, userLabel } from "./UsersTab";
import { AccountActions } from "./user/AccountActions";
import { ConnectionsPanel } from "./user/ConnectionsPanel";
import { OverviewPanel } from "./user/OverviewPanel";
import { SpacesPanel } from "./user/SpacesPanel";
import { USER_QUERY_RETRY, USER_TABS, userPath, type UserTabId } from "./user/tabs";

export { USER_TABS, isUserTab, type UserTabId } from "./user/tabs";

function HeaderSkeleton() {
  return (
    <div className="wb-user-head" role="status" aria-label="Loading user">
      <div className="wb-user-head-main">
        <span className="ui-list-skeleton-bar wb-user-skel-title" aria-hidden="true" />
        <span className="ui-list-skeleton-bar wb-user-skel-meta" aria-hidden="true" />
      </div>
    </div>
  );
}

/**
 * One user: the account header with its actions, and sub-tabs, each its own
 * route so it is a history entry and a link. Rendered inside the Admin shell
 * with the Users tab selected. The list's search (`?q=&show=`) travels in the
 * navigation state, so the back link returns to the same view.
 */
export default function UserPage({ id, tab }: { id: string; tab: UserTabId }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { user: me } = useAuth();
  const listSearch = (location.state as { listSearch?: string } | null)?.listSearch ?? "";

  const { data: user, isLoading, isError, refetch } = useQuery({
    queryKey: ["admin", "users", id, "detail"],
    queryFn: () => fetchAdminUser(id),
    staleTime: ADMIN_STALE_MS,
    ...USER_QUERY_RETRY,
  });

  const label = user ? userLabel(user) : "";
  useEffect(() => {
    const before = document.title;
    document.title = label ? `${label} · Users · workbench` : "Users · workbench";
    return () => {
      document.title = before;
    };
  }, [label]);

  const listPath = `/admin/users${listSearch}`;
  const back = (
    <Link className="wb-page-back" to={listPath} aria-label="Back to Users">
      Users
    </Link>
  );

  if (!isLoading && (isError || user === null)) {
    return (
      <div className="wb-section-gap">
        <nav className="wb-crumbs" aria-label="Breadcrumb">{back}</nav>
        <Box>
          {isError ? (
            <CardBody isLoading={false} isError label="this user" onRetry={() => void refetch()}>{null}</CardBody>
          ) : (
            <EmptyState
              message="User not found"
              action={<Link className="wb-user-link" to={listPath}>Back to the user list</Link>}
            />
          )}
        </Box>
      </div>
    );
  }

  return (
    <div className="wb-section-gap">
      <nav className="wb-crumbs" aria-label="Breadcrumb">
        {back}
        {user && (
          <>
            <span className="wb-crumb-sep" aria-hidden="true">/</span>
            <span className="wb-crumb-here" aria-current="page">{label}</span>
          </>
        )}
      </nav>

      {!user ? (
        <HeaderSkeleton />
      ) : (
        <header className="wb-user-head">
          <div className="wb-user-head-main">
            <div className="wb-user-title-row">
              <h2 className="wb-user-title">{label}</h2>
              <StatusBadge user={user} />
            </div>
            <p className="wb-user-meta">
              <span>Joined {shortDate(user.created_at)}</span>
              <span aria-hidden="true">·</span>
              <span>Last active {user.last_activity ? relativeTime(user.last_activity) : "never"}</span>
            </p>
          </div>
          <AccountActions user={user} label={label} self={user.id === me?.id} />
        </header>
      )}

      <div className="wb-user-tabs">
        <Tabs
          items={[...USER_TABS]}
          value={tab}
          onChange={(t) => navigate(userPath(id, t as UserTabId), { state: location.state })}
          label="User sections"
        />
      </div>

      <div className="wb-section-gap" role="tabpanel" aria-label={USER_TABS.find((t) => t.id === tab)!.label}>
        {!user ? (
          <Box><ListSkeleton rows={4} /></Box>
        ) : tab === "overview" ? (
          <OverviewPanel user={user} />
        ) : tab === "permissions" ? (
          <PermissionsPanel user={user} label={label} />
        ) : tab === "identity" ? (
          <IdentityPanel user={user} label={label} />
        ) : tab === "activity" ? (
          user.email ? (
            <ActivityCard userEmail={user.email} />
          ) : (
            <Box><EmptyState message="This user has no email address, so their activity cannot be filtered." /></Box>
          )
        ) : tab === "connections" ? (
          <ConnectionsPanel id={id} />
        ) : (
          <SpacesPanel id={id} />
        )}
      </div>
    </div>
  );
}
