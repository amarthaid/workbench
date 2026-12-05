import { Navigate, useNavigate, useParams } from "react-router-dom";
import { PageHeader } from "../components/ui/PageHeader";
import { Tabs } from "../components/ui/Tabs";
import ApprovalsTab, { usePendingAccountRequests } from "../components/admin/ApprovalsTab";
import ActivityCard from "../components/admin/ActivityCard";
import ConfigTab from "../components/admin/ConfigTab";
import ConnectionsCard from "../components/admin/ConnectionsCard";
import CustomAppsCard from "../components/admin/CustomAppsCard";
import FilesTab from "../components/admin/FilesTab";
import IdentityTab from "../components/admin/IdentityTab";
import OverviewTab from "../components/admin/OverviewTab";
import SpacesTab from "../components/admin/SpacesTab";
import ProfilesCard from "../components/admin/ProfilesCard";
import UserPage, { isUserTab } from "../components/admin/UserPage";
import UsersTab from "../components/admin/UsersTab";
import VaultTab from "../components/admin/VaultTab";

// One route per tab (/admin, /admin/activity, ...) so each tab is a history
// entry. Only the open tab is mounted, so a view loads when it is opened — the
// browser-profiles card walks every profile on disk and should not run just
// because the admin page was opened.
const TABS = [
  { id: "overview", label: "Overview", path: "/admin", Body: OverviewTab },
  { id: "activity", label: "Activity", path: "/admin/activity", Body: ActivityCard },
  { id: "connections", label: "Connections", path: "/admin/connections", Body: ConnectionsCard },
  { id: "custom-apps", label: "Custom apps", path: "/admin/custom-apps", Body: CustomAppsCard },
  { id: "profiles", label: "Browser profiles", path: "/admin/profiles", Body: ProfilesCard },
  { id: "vault", label: "Vault", path: "/admin/vault", Body: VaultTab },
  { id: "files", label: "Files", path: "/admin/files", Body: FilesTab },
  { id: "spaces", label: "Spaces", path: "/admin/spaces", Body: SpacesTab },
  { id: "approvals", label: "Approvals", path: "/admin/approvals", Body: ApprovalsTab },
  { id: "users", label: "Users", path: "/admin/users", Body: UsersTab },
  { id: "identity", label: "Identity", path: "/admin/identity", Body: IdentityTab },
  { id: "config", label: "Config", path: "/admin/config", Body: ConfigTab },
];

export default function Admin() {
  const section = useParams()["*"] || "overview";
  const navigate = useNavigate();
  const waiting = usePendingAccountRequests();
  // /admin/users/:id[/tab] is one user's page: the Users tab stays selected and
  // its body is the page. It is not a tab of its own.
  const userRoute = /^users\/([^/]+)(?:\/([^/]+))?$/.exec(section);
  const current = TABS.find((t) => t.id === (userRoute ? "users" : section));
  // An unknown section is a mistyped URL, not a page.
  if (!current) return <Navigate to="/admin" replace />;
  if (userRoute?.[2] && !isUserTab(userRoute[2])) {
    return <Navigate to={`/admin/users/${userRoute[1]}`} replace />;
  }
  const { Body } = current;
  return (
    <>
      <PageHeader
        title="Admin"
        toolbar={
          <Tabs
            items={TABS.map((t) => (t.id === "approvals" && waiting ? { ...t, count: waiting } : t))}
            value={current.id}
            onChange={(id) => navigate(TABS.find((t) => t.id === id)!.path)}
            label="Admin sections"
          />
        }
      />
      <div className="wb-section-gap" role="tabpanel" aria-label={current.label}>
        {userRoute ? (
          <UserPage
            key={userRoute[1]}
            id={decodeURIComponent(userRoute[1])}
            tab={userRoute[2] && isUserTab(userRoute[2]) ? userRoute[2] : "overview"}
          />
        ) : (
          <Body />
        )}
      </div>
    </>
  );
}
