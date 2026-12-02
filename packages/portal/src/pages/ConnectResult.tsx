import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { fetchIntegrations, type IntegrationSummary } from "../api";
import IntegrationLogo from "../components/IntegrationLogo";
import { ConnectPair } from "../components/ConnectPair";
import { BrandLockup } from "../components/BrandMark";

type Status = "ok" | "denied" | "expired" | "failed" | "mismatch";

const COPY: Record<Status, { title: string; detail: string }> = {
  ok: {
    title: "Connected",
    detail: "Your agent can use this app's tools from now on.",
  },
  denied: {
    title: "Connection cancelled",
    detail: "Access was declined at the provider, so nothing was saved. Start again when you're ready.",
  },
  expired: {
    title: "Connect link expired",
    detail: "A connect link works once, and not for long. Ask your agent for a new one.",
  },
  mismatch: {
    title: "Different account",
    detail:
      "The account you signed in with is a different one than the one you are reconnecting. Nothing was changed. Sign in with the same account, or add this one as a new account instead.",
  },
  failed: {
    title: "Connection failed",
    detail: "Something went wrong finishing the handshake. Try again, or check the workbench logs.",
  },
};

// Anything we didn't send ourselves is a failure. Defaulting the other way
// would let a truncated or hand-edited URL claim success the server never
// reported.
function readStatus(raw: string | null): Status {
  return raw === "ok" || raw === "denied" || raw === "expired" || raw === "mismatch" ? raw : "failed";
}

export default function ConnectResult() {
  const { integration = "" } = useParams();
  const [search] = useSearchParams();
  const status = readStatus(search.get("status"));
  // Only sent when more than one account per app is on: which account the flow
  // ended on, and whether it was already connected. The app page asks the
  // person to name a newly added account.
  const account = search.get("account");
  const existing = search.get("existing");
  const backQuery =
    status === "ok" && account
      ? existing === "1"
        ? "?refreshed=1"
        : `?added=${encodeURIComponent(account)}`
      : "";

  // Read once, on mount, and clear: the marker describes how this tab arrived,
  // and leaving it set would mislabel a later visit made from inside the portal.
  const [fromLink] = useState(() => {
    const marker = sessionStorage.getItem("awb_connect_origin");
    sessionStorage.removeItem("awb_connect_origin");
    return marker === "link";
  });

  const { data } = useQuery<{ integrations: IntegrationSummary[] }>({
    queryKey: ["integrations"],
    queryFn: fetchIntegrations,
  });

  const integ = useMemo(
    () => data?.integrations.find((i) => i.name === integration),
    [data, integration]
  );
  const label = integ?.displayName || integration;

  useEffect(() => {
    document.title = `${COPY[status].title} — workbench`;
  }, [status]);

  return (
    <div className="page-center page-center-stack">
      <BrandLockup />
      <div className={`connect-result-card${status === "ok" ? " is-ok" : ""}`}>
        <ConnectPair
          connected={status === "ok"}
          logo={
            <IntegrationLogo name={integration} displayName={label} logo={integ?.logo} size={44} />
          }
          label={label}
        />

        <h1 className="connect-result-title">{COPY[status].title}</h1>
        <p className="connect-result-detail">{COPY[status].detail}</p>

        {fromLink ? (
          <p className="connect-result-cta">You can close this tab and return to your agent.</p>
        ) : (
          <Link className="ui-button ui-button-outline ui-button-md" to={`/apps/${integration}${backQuery}`}>
            Back to {label}
          </Link>
        )}

        {/* Always reachable, including under the close-the-tab line: someone who
            wants to see what just connected should not have to type a URL. */}
        <Link className="connect-result-link" to="/">
          Go to workbench
        </Link>
      </div>
    </div>
  );
}
