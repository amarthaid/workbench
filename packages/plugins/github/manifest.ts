export default {
  name: "github",
  version: "1.0.0",
  displayName: "GitHub",
  description: "Code hosting — repositories, issues, and pull requests.",
  logo: "logo.svg",
  categories: ["dev"],
  auth: {
    type: "oauth2",
    authorizationUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scopes: ["repo", "read:user", "read:org", "issues", "pull_requests"],
  },
  // Who just connected. The numeric account id is the identity (a login can be
  // renamed and then reused by someone else); the login is only the label.
  async identify(ctx: any) {
    const res = await ctx.http("https://api.github.com/user", { headers: { Accept: "application/vnd.github+json" } });
    if (!res.ok) return null;
    const body = (await res.json()) as any;
    const login = body?.login;
    if (typeof login !== "string" || !login || typeof body?.id !== "number") return null;
    return { remoteId: String(body.id), label: login };
  },
  proxy: {
    baseUrl: "https://api.github.com",
  },
};
