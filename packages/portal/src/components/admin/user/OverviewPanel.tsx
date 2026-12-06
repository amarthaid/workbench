import type { ReactNode } from "react";
import type { AdminUserDetail } from "../../../api";
import { relativeTime, shortDate } from "../../../format";
import { Box, BoxRow } from "../../ui/Box";
import { StatStrip } from "../../ui/StatStrip";

const PROVIDERS = { google: "Google", keycloak: "Keycloak" } as const;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <BoxRow className="wb-kv-row">
      <span className="wb-kv-label">{label}</span>
      <span className="wb-kv-value">{children}</span>
    </BoxRow>
  );
}

/** The counts and account facts that come with the user itself (no extra request). */
export function OverviewPanel({ user: u }: { user: AdminUserDetail }) {
  return (
    <>
      <StatStrip
        stats={[
          { label: "Connections", value: u.connection_count },
          { label: "Custom apps", value: u.custom_app_count },
          { label: "Spaces owned", value: u.spaces_owned },
          { label: "Delegated Spaces", value: u.delegated_spaces },
          { label: "API key", value: u.has_api_key ? "Yes" : "No" },
        ]}
      />
      <Box title="Account">
        <Field label="ID"><code className="wb-mono">{u.id}</code></Field>
        <Field label="Email">{u.email ?? "None"}</Field>
        {u.provider && <Field label="Sign-in provider">{PROVIDERS[u.provider]}</Field>}
        <Field label="Joined">{shortDate(u.created_at)}</Field>
        <Field label="Last active">{u.last_activity ? relativeTime(u.last_activity) : "Never"}</Field>
        <Field label="Identity last synced">
          {/* identity_synced_at is epoch milliseconds; the formatters take seconds. */}
          {u.identity_synced_at ? relativeTime(Math.floor(u.identity_synced_at / 1000)) : "Never synced"}
        </Field>
      </Box>
    </>
  );
}
