export default {
  name: "google-gmail",
  version: "1.0.0",
  displayName: "Gmail",
  description: "Email — read, send, and manage messages.",
  logo: "logo.svg",
  categories: ["google","comms"],
  auth: {
    type: "oauth2",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: ["https://www.googleapis.com/auth/gmail.modify"],
  },
  // Who just connected: the Google account email (needs the userinfo.email
  // scope, which the server adds to the authorize request when multiple
  // accounts are enabled; an older grant without it simply has no identity).
  async identify(ctx: any) {
    const res = await ctx.http("https://www.googleapis.com/oauth2/v3/userinfo");
    if (!res.ok) return null;
    const email = ((await res.json()) as any)?.email;
    if (typeof email !== "string" || !email) return null;
    return { remoteId: email.toLowerCase(), label: email };
  },
  proxy: { baseUrl: "https://gmail.googleapis.com/gmail/v1" },
};
