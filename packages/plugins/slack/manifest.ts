export default {
  name: "slack",
  version: "1.0.0",
  displayName: "Slack",
  description: "Team chat — messages, channels, and files.",
  logo: "logo.svg",
  categories: ["comms"],
  auth: {
    type: "oauth2",
    authorizationUrl: "https://slack.com/oauth/v2/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.access",
    // User scopes (sent as `user_scope` — token acts as the authorizing
    // user, not a bot). Must match the user scopes on the Slack app config.
    scopes: [
      "chat:write",
      "channels:read",
      "channels:write",
      "groups:read",
      "im:read",
      "mpim:read",
      "channels:history",
      "groups:history",
      "im:history",
      "mpim:history",
      "reactions:write",
      "users:read",
      "users:read.email",
      "files:write",
      "files:read",
      "search:read",
    ],
  },
  // Who just connected: workspace + user. The token response already names
  // both; auth.test only adds display names, so its failure is not fatal.
  async identify(ctx: any, info: any) {
    const t = info?.tokenResponse ?? {};
    let teamId = t.team?.id as string | undefined;
    let teamName = t.team?.name as string | undefined;
    let userId = t.authed_user?.id as string | undefined;
    let userName: string | undefined;
    try {
      const res = await ctx.http("https://slack.com/api/auth.test", { method: "POST" });
      const j: any = await res.json();
      if (j?.ok) {
        teamId ??= j.team_id;
        teamName ??= j.team;
        userId ??= j.user_id;
        userName = j.user;
      }
    } catch {
      /* names are optional */
    }
    if (!teamId || !userId) return null;
    return { remoteId: `${teamId}:${userId}`, label: `${teamName ?? teamId} / ${userName ?? userId}` };
  },
  proxy: { baseUrl: "https://slack.com/api" },
};
