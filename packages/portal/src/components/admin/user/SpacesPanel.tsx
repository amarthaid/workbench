import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { fetchAdminUserSpaces } from "../../../api";
import { relativeTime } from "../../../format";
import { Badge } from "../../ui/Badge";
import { Box } from "../../ui/Box";
import { EmptyState } from "../../ui/EmptyState";
import { ListRow } from "../../ui/ListRow";
import { ADMIN_STALE_MS, CardBody } from "../CardBody";
import { USER_QUERY_RETRY } from "./tabs";

const AUDIENCE = { private: "Only them", users: "Specific people", org: "Everyone signed in" } as const;

/** The Spaces this user owns. Each title opens the Space. */
export function SpacesPanel({ id }: { id: string }) {
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["admin", "users", id, "spaces"],
    queryFn: () => fetchAdminUserSpaces(id),
    staleTime: ADMIN_STALE_MS,
    ...USER_QUERY_RETRY,
  });
  const rows = data?.spaces ?? [];
  return (
    <Box title="Spaces">
      <CardBody isLoading={isLoading} isError={isError} label="Spaces" skeleton onRetry={() => void refetch()}>
        {rows.length === 0 ? (
          <EmptyState message="No Spaces." />
        ) : (
          rows.map((s) => (
            <ListRow
              key={s.name}
              title={
                <Link className="wb-user-link" to={`/s/${encodeURIComponent(s.name)}`}>
                  {s.title}
                </Link>
              }
              chips={
                <>
                  <Badge variant="neutral">{AUDIENCE[s.visibility] ?? s.visibility}</Badge>
                  {s.delegate_access && (
                    <Badge variant={s.delegation_suspended ? "yellow" : "orange"}>
                      {s.delegation_suspended ? "Delegated, paused" : "Delegated"}
                    </Badge>
                  )}
                </>
              }
              subtitle={
                <>
                  <code className="wb-mono">{s.name}</code> · updated {relativeTime(Math.floor(s.updated_at / 1000))}
                </>
              }
            />
          ))
        )}
        {data?.truncated && <div className="ui-stat-note">Showing the first 200 Spaces</div>}
      </CardBody>
    </Box>
  );
}
