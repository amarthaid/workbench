import { useQuery } from "@tanstack/react-query";
import { fetchAdminUserConnections, fetchIntegrations, type IntegrationSummary } from "../../../api";
import { shortDate } from "../../../format";
import IntegrationLogo from "../../IntegrationLogo";
import { integrationLookup } from "../../ActivityTable";
import { LinkIcon } from "../../ui/Icons";
import { Badge } from "../../ui/Badge";
import { Box } from "../../ui/Box";
import { EmptyState } from "../../ui/EmptyState";
import { ListRow } from "../../ui/ListRow";
import { ADMIN_STALE_MS, CardBody } from "../CardBody";
import { USER_QUERY_RETRY } from "./tabs";

/**
 * One row per stored connection, with its state and date. Never an account
 * name, label or token: the server does not send them. Custom apps are not
 * listed here (they have their own count in the Overview).
 */
export function ConnectionsPanel({ id }: { id: string }) {
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["admin", "users", id, "connections"],
    queryFn: () => fetchAdminUserConnections(id),
    staleTime: ADMIN_STALE_MS,
    ...USER_QUERY_RETRY,
  });
  // Only for the logo: the list is useful without it.
  const { data: registry } = useQuery({ queryKey: ["integrations"], queryFn: fetchIntegrations });
  const appFor = integrationLookup((registry?.integrations ?? []) as IntegrationSummary[]);
  const rows = data?.connections ?? [];
  return (
    <Box title="Connections">
      <CardBody isLoading={isLoading} isError={isError} label="connections" skeleton onRetry={() => void refetch()}>
        {rows.length === 0 ? (
          <EmptyState message="No connections." />
        ) : (
          // Several connections to one integration (multi-account) repeat the row.
          rows.map((c, i) => (
            <ListRow
              key={`${c.integration}-${i}`}
              className="wb-logo-row"
              icon={
                c.kind === "custom_app" ? (
                  <span className="wb-custom-app-icon" aria-hidden="true"><LinkIcon /></span>
                ) : (
                  <IntegrationLogo
                    name={c.integration}
                    displayName={c.integration_name}
                    logo={appFor(c.integration).logo}
                    size={28}
                  />
                )
              }
              title={c.integration_name}
              chips={
                <>
                  {c.kind === "custom_app" && <Badge variant="neutral">Custom app</Badge>}
                  <Badge variant={c.status === "connected" ? "green" : "orange"}>
                    {c.status === "connected" ? "Connected" : "Needs reconnect"}
                  </Badge>
                </>
              }
              subtitle={`Connected ${shortDate(c.connected_at)}`}
            />
          ))
        )}
      </CardBody>
    </Box>
  );
}
