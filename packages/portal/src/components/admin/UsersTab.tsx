import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { fetchAdminUsers, userStatus, type AdminUser } from "../../api";
import { dayLabel, relativeTime } from "../../format";
import { Badge } from "../ui/Badge";
import { Box } from "../ui/Box";
import { DataTable } from "../ui/DataTable";
import { EmptyState } from "../ui/EmptyState";
import { Input } from "../ui/Input";
import { Segmented } from "../ui/Segmented";
import { ADMIN_STALE_MS, CardBody } from "./CardBody";

type UserFilter = "current" | "pending" | "all";

const FILTERS: UserFilter[] = ["current", "pending", "all"];

export const userLabel = (u: Pick<AdminUser, "id" | "email">) => u.email ?? u.id;

export function StatusBadge({ user }: { user: Pick<AdminUser, "status" | "disabled_at"> }) {
  const status = userStatus(user);
  return (
    <Badge variant={status === "pending" ? "orange" : status === "disabled" ? "red" : "green"}>
      {status === "pending" ? "Pending" : status === "disabled" ? "Disabled" : "Active"}
    </Badge>
  );
}

/**
 * The user list: one row per person, each opening that person's page
 * (/admin/users/:id), where the account actions, permissions and identity live.
 * The search box and view are kept in the URL, so the page's back link can
 * return to the same list.
 */
export default function UsersTab() {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["admin", "users"],
    queryFn: fetchAdminUsers,
    staleTime: ADMIN_STALE_MS,
  });
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const query = params.get("q") ?? "";
  // Pending sign-ups are decided on the Approvals tab, so the main list hides
  // them until asked.
  const shown = params.get("show");
  const filter: UserFilter = FILTERS.includes(shown as UserFilter) ? (shown as UserFilter) : "current";
  const update = (next: { q?: string; show?: UserFilter }) => {
    const p = new URLSearchParams(params);
    const q = next.q ?? query;
    const show = next.show ?? filter;
    if (q) p.set("q", q);
    else p.delete("q");
    if (show !== "current") p.set("show", show);
    else p.delete("show");
    setParams(p, { replace: true });
  };

  const all = data?.users ?? [];
  // Filtered in the browser over what the server sent: instant, and enough for
  // an instance with a few hundred users. The server caps the list, so the card
  // says so when it was cut off rather than pretending to search everyone.
  const q = query.trim().toLowerCase();
  const pendingCount = all.filter((u) => userStatus(u) === "pending").length;
  const inFilter = all.filter((u) => {
    const pending = userStatus(u) === "pending";
    return filter === "all" || (filter === "pending" ? pending : !pending);
  });
  const users = q ? inFilter.filter((u) => userLabel(u).toLowerCase().includes(q)) : inFilter;
  const truncated = data !== undefined && data.total > all.length;

  return (
    <Box title="Users">
      <CardBody isLoading={isLoading} isError={isError} label="users" skeleton>
        {all.length > 0 && (
          <div className="wb-box-toolbar">
            <div className="wb-toolbar-controls">
              <label className="ui-sr-only" htmlFor="admin-users-search">Search users by email</label>
              <Input
                id="admin-users-search"
                type="search"
                placeholder="Search by email"
                value={query}
                onChange={(e) => update({ q: e.target.value })}
              />
              <Segmented
                label="Show users"
                value={filter}
                options={[
                  { value: "current", label: "Active and disabled" },
                  { value: "pending", label: `Pending (${pendingCount})` },
                  { value: "all", label: "All" },
                ]}
                onChange={(show) => update({ show })}
              />
            </div>
            {q && <span className="ui-stat-note">Showing {users.length} of {inFilter.length} users.</span>}
          </div>
        )}
        {all.length === 0 ? (
          <EmptyState message="No users yet." />
        ) : users.length === 0 ? (
          <EmptyState
            message={
              q
                ? `No users match "${query.trim()}".`
                : filter === "pending"
                  ? "No sign-ups are waiting for approval."
                  : "No users in this view."
            }
          />
        ) : (
          <DataTable
            caption="All users"
            head={
              <tr>
                <th scope="col">User</th>
                <th scope="col">Joined</th>
                <th scope="col">Last active</th>
                <th scope="col" className="ui-num">Connections</th>
                <th scope="col" className="ui-num">Apps</th>
                <th scope="col">API key</th>
                <th scope="col">Status</th>
              </tr>
            }
          >
            {users.map((u) => (
              <tr
                key={u.id}
                className="wb-user-row"
                onClick={(e) => {
                  // The link handles its own click; the rest of the row is a bigger target for it.
                  if ((e.target as HTMLElement).closest("a")) return;
                  navigate(`/admin/users/${encodeURIComponent(u.id)}`, { state: { listSearch: location.search } });
                }}
              >
                <td>
                  {/* The link carries the list's search, so the page's back link restores it. */}
                  <Link
                    className="wb-user-link"
                    to={`/admin/users/${encodeURIComponent(u.id)}`}
                    state={{ listSearch: location.search }}
                  >
                    {userLabel(u)}
                  </Link>
                </td>
                <td className="wb-col-date">{dayLabel(u.created_at)}</td>
                <td className="wb-col-date">{u.last_activity ? relativeTime(u.last_activity) : "Never"}</td>
                <td className="ui-num">{u.connection_count}</td>
                <td className="ui-num">{u.custom_app_count}</td>
                <td>{u.has_api_key ? "Yes" : "No"}</td>
                <td><StatusBadge user={u} /></td>
              </tr>
            ))}
          </DataTable>
        )}
        {truncated && data && (
          <div className="ui-stat-note">
            Loaded the first {all.length} of {data.total} users; search covers only these.
          </div>
        )}
      </CardBody>
    </Box>
  );
}
