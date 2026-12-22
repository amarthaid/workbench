import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../context/AuthContext";
import {
  SpaceApiError,
  callSpaceAction,
  callSpaceTool,
  redirectToLogin,
  deleteSpaceKv,
  fetchSpace,
  fetchSpaceKv,
  fetchSpaceKvKeys,
  grantSpaceConsent,
  putSpaceKv,
  recordSpaceOpen,
  revokeSpaceConsent,
  setToolApprovals,
  type ApprovalMode,
  type DelegationOff,
  type SpaceDetail,
  type SpaceSharing,
  type SpaceTool,
  fetchSpaceEmbedOrigins,
  openRoomStream,
  postRoomOps,
} from "../spaces-api";
import { createSpaceBridge, runsAsOwner, type ConfirmRequest, type SpaceBridge } from "../spaces/bridge";
import { routeFromHash, routeToHash, type LinkTarget } from "../spaces/links";
import { createRoomClient, type Peer, type RoomClient } from "../spaces/room-client";
import { RoomPresence, loadRoomIdentity, presenceSummary, saveRoomIdentity, type PresenceSummary, type RoomIdentity } from "../spaces/RoomPresence";
import { LinkPromptModal, type LinkPrompt } from "../spaces/LinkPromptModal";
import { RunsAsLines } from "../spaces/RunsAs";
import { SpaceCapabilities } from "../spaces/ActionList";
import { VideoPlayerModal, type PlayerVideo } from "../spaces/VideoPlayerModal";
import { ConfirmActionModal } from "../spaces/ConfirmActionModal";
import { SharingModal } from "../spaces/SharingModal";
import { AskAccess } from "../spaces/AskAccess";
import { Button } from "../components/ui/Button";
import { Modal } from "../components/ui/Modal";
import { BrandLockup, BrandMark } from "../components/BrandMark";
import { LOCKUP } from "@a-workbench/brand";

type Stopped = "paused" | "navigated" | null;

function CenterCard({ children, left = false }: { children: React.ReactNode; left?: boolean }) {
  return (
    <div className="page-center page-center-stack">
      <BrandLockup />
      <div className={left ? "space-card space-card-left" : "space-card"}>{children}</div>
    </div>
  );
}

/** Display names of integrations the viewer must connect before approving. */
export function unconnectedIntegrations(tools: SpaceTool[]): string[] {
  const names = new Map<string, string>();
  for (const t of tools) {
    if (t.missing || t.connected !== false) continue;
    names.set(t.integration, t.integrationName || t.integration);
  }
  return [...names.values()];
}

/** A failed save of the approval choices: its message is shown as it is, and consent is not posted. */
class ApprovalSaveError extends Error {}

/** The tools whose chosen mode differs from the one the detail holds. */
function changedApprovals(tools: SpaceTool[], choices: Record<string, ApprovalMode>): Record<string, ApprovalMode> {
  const out: Record<string, ApprovalMode> = {};
  for (const t of tools) {
    const chosen = choices[t.name];
    if (chosen && chosen !== t.approval && t.approvalEditable !== false) out[t.name] = chosen;
  }
  return out;
}

function ConsentScreen({
  space,
  onApprove,
  onCancel,
  busy,
  error,
}: {
  space: SpaceDetail;
  onApprove: (changes: Record<string, ApprovalMode>) => void;
  onCancel: () => void;
  busy: boolean;
  error: string | null;
}) {
  // Choices stay local until Approve.
  const [choices, setChoices] = useState<Record<string, ApprovalMode>>({});
  // A delegated Space runs with the owner's connections, so the viewer has
  // nothing to connect and sees no connection state. An owner who is missing
  // a connection holds the viewer at a full-page card before this screen.
  const delegated = runsAsOwner(space);
  const needed = delegated ? [] : unconnectedIntegrations(space.tools);
  const blocked = needed.length > 0;
  return (
    <div className="page-center page-center-stack">
      <BrandLockup />
      <div className="space-consent">
        <h1 className="space-consent-title">{space.title}</h1>
        <p className="space-muted">by {space.ownerEmail}</p>
        {space.description && <p className="space-consent-desc">{space.description}</p>}
        {space.reconsent_reason === "approvals" && (
          <p className="space-consent-explain" role="status">The owner changed which actions run without asking.</p>
        )}
        {space.reconsent_reason === "page" && (
          <p className="space-consent-explain" role="status">This Space was updated since you approved it. Review it again.</p>
        )}
        {delegated ? (
          <p className="space-consent-explain">
            <strong>These tools run with {space.ownerEmail}'s access, not yours.</strong> Your own connections are not
            used. Every call is logged under your name and theirs. Tools tagged Asks first need your OK every time they
            run.
          </p>
        ) : (
          <p className="space-consent-explain">
            This Space runs as you, with your connections. Approve the tools it can use below. Tools tagged Asks first
            need your OK every time they run.
          </p>
        )}
        <RunsAsLines entries={space.runsAs} />
        <SpaceCapabilities
          tools={space.tools}
          actions={space.actions}
          hasActions={space.has_actions}
          connectHref={delegated ? undefined : (integration) => `/apps/${encodeURIComponent(integration)}`}
          hideConnection={delegated}
          approvals={delegated ? undefined : choices}
          onApprovalChange={delegated ? undefined : (change) => setChoices((prev) => ({ ...prev, ...change }))}
        />
        {blocked && (
          <div className="space-consent-needs" role="status">
            <span>
              <strong>Connect {needed.join(", ")} to continue.</strong> This Space acts through your own connections, so
              each integration it uses has to be connected on your account before you can approve it.
            </span>
            <span>Connect in the new tab, then come back here. This page updates when you return.</span>
          </div>
        )}
        {error && <p className="ui-form-error">{error}</p>}
        <div className="space-consent-actions">
          <Button variant="outline" onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button onClick={() => onApprove(delegated ? {} : changedApprovals(space.tools, choices))} disabled={busy || blocked}>{busy ? "Approving..." : "Approve"}</Button>
        </div>
      </div>
    </div>
  );
}

/** A notice across the top of a running Space. `connect` adds a Connect link. */
interface Banner {
  key: string;
  text: string;
  connect?: { integration: string; name: string };
  /** A link to where the person fixes it, e.g. choosing a default account. */
  fix?: { href: string; text: string };
  /** A button that goes through sign-in again and returns to this Space. */
  reauth?: boolean;
}

interface Pending {
  request: ConfirmRequest;
  resolve: (allowed: boolean) => void;
}

interface PendingLink extends LinkPrompt {
  resolve: (opened: boolean) => void;
}

/**
 * Whether the browser would open a tab from this script right now. A click in
 * the Space's frame activates the portal too (activation reaches ancestor
 * frames). A browser without the API is not asked: it just tries.
 */
function canOpenTab(): boolean {
  const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
  return activation ? activation.isActive : true;
}

function openTab(url: string) {
  // With noopener the return value is null even on success, so it says nothing.
  window.open(url, "_blank", "noopener,noreferrer");
}

function SpaceRunner({
  space,
  onConsentRequired,
  onStopped,
  onRevoke,
  revoking,
  onSharingSaved,
  onDelegationOff,
}: {
  space: SpaceDetail;
  onDelegationOff: (off: DelegationOff) => void;
  onConsentRequired: () => void;
  onStopped: (why: "paused" | "navigated") => void;
  onRevoke: () => void;
  revoking: boolean;
  onSharingSaved: (sharing: SpaceSharing) => void;
}) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  // Choices made in View tools but not applied yet. Nothing is sent until Apply.
  const [draft, setDraft] = useState<Record<string, ApprovalMode>>({});
  const [applying, setApplying] = useState(false);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const pendingChange = changedApprovals(space.tools, draft);
  const dirty = Object.keys(pendingChange).length > 0;
  const discardDraft = () => {
    setDraft({});
    setApprovalError(null);
  };
  const applyDraft = async () => {
    if (!dirty || applying) return;
    setApprovalError(null);
    setApplying(true);
    try {
      const saved = await setToolApprovals(space.name, pendingChange);
      // The bridge reads the cached detail on its next call.
      queryClient.setQueryData<SpaceDetail>(["space", space.name], (d) => (d ? { ...d, tools: saved.tools } : d));
      setDraft({});
    } catch (e) {
      setApprovalError(e instanceof Error ? e.message : "Could not save that change.");
    } finally {
      setApplying(false);
    }
  };
  const frameRef = useRef<HTMLIFrameElement>(null);
  // Fixed at mount: a refetch mints a new sig, and changing src would reload
  // the frame, which the bridge rightly treats as a navigation.
  const [src] = useState(space.appUrl);
  const [pending, setPending] = useState<Pending | null>(null);
  const [banners, setBanners] = useState<Banner[]>([]);
  const addBanner = (b: Banner) => setBanners((prev) => (prev.some((x) => x.key === b.key) ? prev : [...prev, b]));
  const [menuOpen, setMenuOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [sharingOpen, setSharingOpen] = useState(false);
  // One player at a time: a newer request replaces the open one.
  const [video, setVideo] = useState<PlayerVideo | null>(null);

  // The Space is on screen: tell the server, which keeps my order in the gallery
  // and, for the owner, how many people have used it. Once per mount; it is
  // idempotent and best effort.
  useEffect(() => {
    void recordSpaceOpen(space.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Live presence: the viewer's choice (hidden unless they chose otherwise),
  // what the shell shows of who is here, and why rooms are off if they are.
  const [roomIdentity, setRoomIdentity] = useState<RoomIdentity>(() => loadRoomIdentity(space.name));
  const roomIdentityRef = useRef(roomIdentity);
  roomIdentityRef.current = roomIdentity;
  const [roomSummary, setRoomSummary] = useState<PresenceSummary>({ people: [], hidden: 0 });
  const [roomOff, setRoomOff] = useState<string | null>(null);
  const roomRef = useRef<RoomClient | null>(null);

  const changeRoomIdentity = useCallback((next: RoomIdentity) => {
    // Stored first: the client reads it when a stream (re)opens.
    saveRoomIdentity(spaceRef.current.name, next);
    roomIdentityRef.current = next;
    setRoomIdentity(next);
    roomRef.current
      ?.setVisibility(next.visible, next.name)
      // The server may number a name another visible viewer already uses.
      .then((r) => {
        if (next.visible && r.name && r.name !== next.name) setRoomIdentity({ visible: true, name: r.name });
      })
      .catch(() => {});
  }, []);

  // The bridge reads these through refs so it is created once per mount.
  const spaceRef = useRef(space);
  spaceRef.current = space;
  const emailRef = useRef(user?.email ?? "");
  emailRef.current = user?.email ?? "";
  const pendingRef = useRef<Pending | null>(null);
  // One link prompt at a time: a newer request answers the open one { opened: false }.
  const [linkAsk, setLinkAsk] = useState<PendingLink | null>(null);
  const linkRef = useRef<PendingLink | null>(null);
  const bridgeRef = useRef<SpaceBridge | null>(null);
  const callbacks = useRef({ onConsentRequired, onStopped, onDelegationOff });
  callbacks.current = { onConsentRequired, onStopped, onDelegationOff };

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const name = spaceRef.current.name;
    const trustedOrigins = () =>
      queryClient.fetchQuery({ queryKey: ["space-embed-origins"], queryFn: fetchSpaceEmbedOrigins, staleTime: 60_000 });
    const titleBefore = document.title;
    // One room client per open, created only for a Space that declares rooms.
    // It opens nothing until the page joins a room.
    let room: RoomClient | null = null;
    const roomsByNs = new Map<string, { peers: Peer[]; count: number }>();
    const showRooms = () => setRoomSummary(presenceSummary(roomsByNs, room?.currentConn() ?? null));
    if (spaceRef.current.room) {
      const client = createRoomClient({
        spaceName: name,
        fetchStream: (query, signal) => openRoomStream(name, query, signal),
        postOps: (conn, ops) => postRoomOps(name, conn, ops),
        identity: () => roomIdentityRef.current,
        onEvent: (ns, event) => bridgeRef.current?.roomEvent(ns, event),
        onPeers: (ns, peers, count) => {
          roomsByNs.set(ns, { peers, count });
          showRooms();
        },
        onClosed: (reason) => {
          roomsByNs.clear();
          showRooms();
          setRoomOff(reason);
        },
      });
      // The bridge calls leave; the strip must forget that room too.
      room = {
        ...client,
        leave: async (ns) => {
          await client.leave(ns);
          roomsByNs.delete(ns);
          showRooms();
        },
      };
      roomRef.current = room;
    }
    const onTabVisibility = () => room?.visibilityChanged();
    document.addEventListener("visibilitychange", onTabVisibility);
    const bridge = createSpaceBridge({
      frame,
      getSpace: () => spaceRef.current,
      room: () => room,
      api: {
        call: (body) => callSpaceTool(name, body),
        action: (body) => callSpaceAction(name, body),
        kvKeys: () => fetchSpaceKvKeys(name),
        kvGet: (key) => fetchSpaceKv(name, key),
        kvSet: (key, value) => putSpaceKv(name, key, value),
        kvDelete: (key) => deleteSpaceKv(name, key),
      },
      me: async () => ({ email: emailRef.current }),
      embedOrigins: async () => (await trustedOrigins()).origins,
      openVideo: (v) => setVideo({ ...v }),
      // The route lives after "#" in the portal address: never sent to the
      // server, and the same path, so the router keeps this page mounted.
      initialRoute: () => routeFromHash(window.location.hash),
      applyRoute: (route, mode) => {
        const url = `${window.location.pathname}${window.location.search}${routeToHash(route)}`;
        if (mode === "push") window.history.pushState(window.history.state, "", url);
        else window.history.replaceState(window.history.state, "", url);
      },
      setTitle: (title) => {
        const spaceTitle = spaceRef.current.title;
        document.title = title ? `${title} \u00b7 ${spaceTitle}` : spaceTitle;
      },
      portalOrigin: window.location.origin,
      linkOrigins: async () => (await trustedOrigins()).link_origins,
      // The bridge has already checked the link: a workbench link, or an
      // outside one on the admin's list. It opens at once.
      openLink: (target: LinkTarget, newTab: boolean) => {
        if (target.kind === "workbench" && !newTab) {
          // Same tab through the router, so Back returns to this Space.
          // Navigating unmounts the Space and closes its port, so it waits one
          // task for the { opened: true } reply to go out first. A link to this
          // same page changes only the hash: the Space hears about it as for Back.
          setTimeout(() => {
            navigateRef.current(target.path);
            bridgeRef.current?.routeChanged(routeFromHash(window.location.hash));
          }, 0);
          return Promise.resolve(true);
        }
        const url = target.kind === "outside" ? target.url : `${window.location.origin}${target.path}`;
        if (canOpenTab()) {
          openTab(url);
          return Promise.resolve(true);
        }
        // No recent click: the browser would block the tab, so ask for a click
        // in the portal. One prompt at a time: a newer one answers this false.
        return new Promise<boolean>((resolve) => {
          linkRef.current?.resolve(false);
          const ask: PendingLink = { url, host: new URL(url).host, resolve };
          linkRef.current = ask;
          setLinkAsk(ask);
        });
      },
      confirm: (request) =>
        new Promise<boolean>((resolve) => {
          const p = { request, resolve };
          pendingRef.current = p;
          setPending(p);
        }),
      onNotConnected: (integration, integrationName) =>
        addBanner({
          key: `connect:${integration}`,
          text: `${integrationName} is not connected, so this Space cannot use it.`,
          connect: { integration, name: integrationName },
        }),
      // The owner's connection: only the owner can fix it, so no Connect link.
      onOwnerNotConnected: (integration, message) => addBanner({ key: `owner:${integration}`, text: message }),
      onToolNotDelegable: (tool, message) => addBanner({ key: `not-delegable:${tool}`, text: message }),
      // Two or more accounts and no default: the message says what to do, the link goes there.
      onAccountRequired: (integration, message) =>
        addBanner({
          key: `account:${integration}`,
          text: message,
          fix: { href: `/apps/${encodeURIComponent(integration)}`, text: "Choose a default account" },
        }),
      // The session is valid but too old for this action: reload through sign-in, which returns here.
      onReauthRequired: () =>
        addBanner({
          key: "reauth",
          text: "Sign in again to refresh your access",
          reauth: true,
        }),
      onDelegationOff: (reason, message) => callbacks.current.onDelegationOff({ reason, message }),
      onConsentRequired: () => callbacks.current.onConsentRequired(),
      onPaused: () => callbacks.current.onStopped("paused"),
      onNavigatedAway: () => callbacks.current.onStopped("navigated"),
    });
    bridgeRef.current = bridge;
    // Back, Forward or an edited address: hand the Space its route. The
    // bridge drops a route the Space already has, so the Space's own push or
    // replace (which fires neither event) and a popstate plus hashchange pair
    // reach it at most once.
    const onAddress = () => bridge.routeChanged(routeFromHash(window.location.hash));
    window.addEventListener("popstate", onAddress);
    window.addEventListener("hashchange", onAddress);
    return () => {
      window.removeEventListener("popstate", onAddress);
      window.removeEventListener("hashchange", onAddress);
      bridge.dispose();
      bridgeRef.current = null;
      document.removeEventListener("visibilitychange", onTabVisibility);
      room?.dispose();
      roomRef.current = null;
      document.title = titleBefore;
      pendingRef.current?.resolve(false);
      pendingRef.current = null;
      linkRef.current?.resolve(false);
      linkRef.current = null;
    };
  }, []);

  const cancelLink = useCallback(() => {
    const ask = linkRef.current;
    linkRef.current = null;
    setLinkAsk(null);
    ask?.resolve(false);
  }, []);

  // window.open runs inside this click handler, which is what lets the browser
  // open the tab, and noopener keeps the new page from reaching back.
  const openLink = () => {
    const ask = linkRef.current;
    if (!ask) return;
    linkRef.current = null;
    setLinkAsk(null);
    openTab(ask.url);
    ask.resolve(true);
  };

  const settle = useCallback((allowed: boolean) => {
    const p = pendingRef.current;
    pendingRef.current = null;
    setPending(null);
    p?.resolve(allowed);
  }, []);

  return (
    <div className="space-shell">
      <header className="space-bar">
        <div className="space-bar-title">
          <Link to="/" className="space-bar-home" aria-label="workbench home">
            <BrandMark size={LOCKUP.compact.mark} />
          </Link>
          <Link to="/spaces" className="space-bar-back" aria-label="All Spaces">Spaces</Link>
          <span className="space-bar-name">{space.title}</span>
          <span className="space-bar-owner">by {space.ownerEmail}</span>
        </div>
        <div className="space-bar-right">
          {space.room && (
            <RoomPresence summary={roomSummary} identity={roomIdentity} onChange={changeRoomIdentity} unavailable={roomOff} />
          )}
          {runsAsOwner(space) ? (
            <span className="space-bar-as space-bar-as-delegated" title={`Tools run with ${space.ownerEmail}'s access`}>
              Using {space.ownerEmail}'s delegated access
            </span>
          ) : (
            <span className="space-bar-as">Running as you</span>
          )}
          <div className="space-menu">
            <Button
              variant="outline"
              size="xs"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((o) => !o)}
            >
              Menu
            </Button>
            {menuOpen && (
              <div className="space-menu-list" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="space-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    setToolsOpen(true);
                  }}
                >
                  View tools
                </button>
                {space.mine && (
                  <button
                    type="button"
                    role="menuitem"
                    className="space-menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      setSharingOpen(true);
                    }}
                  >
                    Sharing
                  </button>
                )}
                {!space.static && (
                  <button
                    type="button"
                    role="menuitem"
                    className="space-menu-item"
                    disabled={revoking}
                    onClick={() => {
                      setMenuOpen(false);
                      onRevoke();
                    }}
                  >
                    Revoke access
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </header>

      {banners.length > 0 && (
        <div className="space-banners">
          {banners.map((b) => (
            <div key={b.key} className="space-banner" role="status">
              <span>{b.text}</span>
              {b.fix && (
                <a href={b.fix.href} target="_blank" rel="noopener">
                  {b.fix.text}
                </a>
              )}
              {b.reauth && (
                <button type="button" className="ui-button ui-button-outline ui-button-xs" onClick={redirectToLogin}>
                  Sign in again
                </button>
              )}
              {b.connect && (
                <a href={`/apps/${encodeURIComponent(b.connect.integration)}`} target="_blank" rel="noopener">
                  Connect {b.connect.name}
                </a>
              )}
              <button
                type="button"
                className="ui-button ui-button-ghost ui-button-xs"
                onClick={() => setBanners((prev) => prev.filter((x) => x.key !== b.key))}
              >
                Dismiss
              </button>
            </div>
          ))}
        </div>
      )}

      <iframe
        ref={frameRef}
        className="space-frame"
        title={space.title}
        src={src}
        sandbox="allow-scripts allow-forms"
        // Nothing nested can load inside a Space: a video plays in the portal's own
        // player, outside this frame. So no browser feature is delegated to it.
        allow=""
        referrerPolicy="no-referrer"
      />

      <VideoPlayerModal
        video={video}
        onClose={() => {
          setVideo(null);
          frameRef.current?.focus();
        }}
      />

      <ConfirmActionModal request={pending?.request ?? null} onAllow={() => settle(true)} onDeny={() => settle(false)} />

      <LinkPromptModal
        prompt={linkAsk}
        onOpen={openLink}
        onCancel={cancelLink}
      />

      <Modal
        open={toolsOpen}
        // Closing leaves the changes unsaved: the draft is dropped.
        onClose={() => {
          if (applying) return;
          setToolsOpen(false);
          discardDraft();
        }}
        title="Tools this Space can use"
        size="lg"
        footer={
          dirty ? (
            <div className="space-apply-bar" role="group" aria-label="Unsaved changes">
              <span className="space-apply-label">Unsaved changes</span>
              <Button variant="outline" onClick={discardDraft} disabled={applying}>
                Discard
              </Button>
              <Button onClick={() => void applyDraft()} disabled={applying}>
                {applying ? "Applying..." : "Apply"}
              </Button>
            </div>
          ) : undefined
        }
      >
        {space.mine && space.delegate_access && (
          <p className="space-muted">
            Viewers follow these settings. Changing an action to Always allow asks each viewer to approve again.
          </p>
        )}
        {approvalError && <p className="ui-form-error">{approvalError}</p>}
        <SpaceCapabilities
          tools={space.tools}
          actions={space.actions}
          hasActions={space.has_actions}
          isStatic={space.static}
          hideConnection={runsAsOwner(space)}
          approvals={runsAsOwner(space) ? undefined : draft}
          onApprovalChange={runsAsOwner(space) ? undefined : (change) => setDraft((prev) => ({ ...prev, ...change }))}
        />
      </Modal>

      {space.mine && (
        <SharingModal
          open={sharingOpen}
          space={space}
          onClose={() => setSharingOpen(false)}
          onSaved={onSharingSaved}
        />
      )}
    </div>
  );
}

export default function SpaceShell() {
  const { name = "" } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const queryKey = ["space", name];
  const [stopped, setStopped] = useState<Stopped>(null);
  const [mountKey, setMountKey] = useState(0);
  // Set when a call answered DELEGATION_OFF while the Space was running.
  const [offDuringRun, setOffDuringRun] = useState<DelegationOff | null>(null);
  const [retrying, setRetrying] = useState(false);

  const { data, error, isLoading, refetch } = useQuery({
    queryKey,
    queryFn: () => fetchSpace(name),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  // On the consent page, coming back from connecting in another tab re-checks
  // which integrations are connected. The running Space does not need this.
  const awaitingConsent = !!data && !data.consented && !data.static;
  useEffect(() => {
    if (!awaitingConsent) return;
    const onFocus = () => void refetch();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [awaitingConsent, refetch]);

  const setConsented = (consented: boolean) =>
    queryClient.setQueryData<SpaceDetail>(queryKey, (d) => (d ? { ...d, consented } : d));

  const approve = useMutation({
    mutationFn: async (changes: Record<string, ApprovalMode>) => {
      if (Object.keys(changes).length > 0) {
        try {
          const saved = await setToolApprovals(name, changes);
          queryClient.setQueryData<SpaceDetail>(queryKey, (d) => (d ? { ...d, tools: saved.tools } : d));
        } catch (e) {
          throw new ApprovalSaveError(e instanceof Error ? e.message : "Could not save your choices.");
        }
      }
      await grantSpaceConsent(name, data?.consent_hash);
    },
    // The viewer's connections, or the Space itself, changed since this page
    // loaded: show the new state.
    onError: (e) => {
      // OWNER_NOT_CONNECTED: the refetched detail carries the waiting card.
      if (
        e instanceof SpaceApiError &&
        (e.code === "INTEGRATION_NOT_CONNECTED" || e.code === "CONSENT_CHANGED" || e.code === "OWNER_NOT_CONNECTED")
      ) {
        void refetch();
      }
    },
    onSuccess: () => {
      setStopped(null);
      setConsented(true);
    },
  });

  const revoke = useMutation({
    mutationFn: () => revokeSpaceConsent(name),
    onSuccess: () => setConsented(false),
  });

  if (isLoading) {
    return (
      <div className="ui-loading">
        <span>Loading Space...</span>
      </div>
    );
  }

  if (error || !data) {
    const notFound = error instanceof SpaceApiError && error.status === 404;
    return (
      <CenterCard left={notFound}>
        {/* A 404 is the same answer for a missing, private and not-shared Space, so it shows only the name from the link. */}
        <h1 className="space-card-title">{notFound ? name : "Could not load this Space"}</h1>
        {!notFound && <p className="space-muted">{(error as Error | null)?.message}</p>}
        {notFound ? (
          <AskAccess name={name}>
            <Link to="/spaces" className="ui-button ui-button-outline ui-button-md">Go to Spaces</Link>
          </AskAccess>
        ) : (
          <div className="space-consent-actions">
            <Button variant="outline" onClick={() => void refetch()}>Try again</Button>
            <Link to="/spaces" className="ui-button ui-button-primary ui-button-md">Go to Spaces</Link>
          </div>
        )}
      </CenterCard>
    );
  }

  // A viewer of a delegated Space whose shared access is off, or whose owner
  // has not connected everything it uses: nothing in it can run, and their own
  // access is never used instead. Shown before consent too.
  const off = offDuringRun ?? (!data.mine && data.delegation_off ? data.delegation_off : null);
  if (off) {
    return (
      <CenterCard>
        <h1 className="space-card-title">
          {off.reason === "tools_changed" || off.reason === "account_changed" || off.reason === "actions_required"
            ? "Space paused"
            : off.reason === "owner_not_connected"
              ? "Waiting for the owner"
              : "Shared access is off"}
        </h1>
        <p className="space-muted">{off.message}</p>
        <div className="space-consent-actions">
          <Button
            variant="outline"
            disabled={retrying}
            onClick={async () => {
              setRetrying(true);
              // A refused Approve (the owner was not connected) is not news once
              // the consent screen comes back.
              approve.reset();
              try {
                const r = await refetch();
                // Back on (or never delegated any more): run the Space again.
                if (r.data && !r.data.delegation_off) {
                  setOffDuringRun(null);
                  setMountKey((k) => k + 1);
                }
              } finally {
                setRetrying(false);
              }
            }}
          >
            {retrying ? "Checking..." : "Try again"}
          </Button>
          <Link to="/spaces" className="ui-button ui-button-primary ui-button-md">Go to Spaces</Link>
        </div>
      </CenterCard>
    );
  }

  if (!data.consented && !data.static) {
    return (
      <ConsentScreen
        // A new consent_hash is a different screen: local choices made on the
        // old one must not be sent again.
        key={data.consent_hash ?? ""}
        space={data}
        busy={approve.isPending}
        error={
          approve.error
            ? approve.error instanceof ApprovalSaveError
              ? approve.error.message
              : approve.error instanceof SpaceApiError && approve.error.code === "INTEGRATION_NOT_CONNECTED"
              ? approve.error.message
              : approve.error instanceof SpaceApiError && approve.error.code === "CONSENT_CHANGED"
                ? "This Space changed. Review it again."
              : "Could not record your approval. Try again."
            : null
        }
        onApprove={(changes) => approve.mutate(changes)}
        onCancel={() => navigate("/spaces")}
      />
    );
  }

  if (stopped) {
    return (
      <CenterCard>
        <h1 className="space-card-title">{stopped === "paused" ? "Space paused" : "Space stopped"}</h1>
        <p className="space-muted">
          {stopped === "paused"
            ? "This Space asked for too many confirmations in a short time, so it was paused."
            : "This Space navigated away and was stopped."}
        </p>
        <div className="space-consent-actions">
          <Link to="/spaces" className="ui-button ui-button-outline ui-button-md">Go to Spaces</Link>
          <Button
            onClick={() => {
              setStopped(null);
              setMountKey((k) => k + 1);
            }}
          >
            Reload Space
          </Button>
        </div>
      </CenterCard>
    );
  }

  return (
    <SpaceRunner
      key={mountKey}
      space={data}
      revoking={revoke.isPending}
      onRevoke={() => revoke.mutate()}
      onSharingSaved={() => {
        // Read the whole detail again: a save can change more than the fields
        // it answers with (the mode, the pause, the owner's own consent).
        void queryClient.invalidateQueries({ queryKey });
        void queryClient.invalidateQueries({ queryKey: ["spaces"] });
      }}
      onStopped={setStopped}
      onDelegationOff={setOffDuringRun}
      onConsentRequired={() => {
        // The author changed the tool list: ask again, over the new list.
        setConsented(false);
        void queryClient.invalidateQueries({ queryKey });
      }}
    />
  );
}
