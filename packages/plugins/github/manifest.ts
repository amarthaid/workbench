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
  // Who just connected: the GitHub login.
  async identify(ctx: any) {
    const res = await ctx.http("https://api.github.com/user", { headers: { Accept: "application/vnd.github+json" } });
    if (!res.ok) return null;
    const login = ((await res.json()) as any)?.login;
    if (typeof login !== "string" || !login) return null;
    return { remoteId: login.toLowerCase(), label: login };
  },
  proxy: {
    baseUrl: "https://api.github.com",
  },
};
