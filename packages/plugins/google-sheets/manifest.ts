export default {
  name: "google-sheets",
  version: "1.0.0",
  displayName: "Google Sheets",
  description: "Spreadsheets — read and write data.",
  logo: "logo.svg",
  categories: ["google","productivity"],
  auth: {
    type: "oauth2",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: [
      "https://www.googleapis.com/auth/spreadsheets",
      // Drive scope needed for spreadsheet creation/search by metadata
      "https://www.googleapis.com/auth/drive.file",
    ],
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
  proxy: { baseUrl: "https://sheets.googleapis.com/v4" },
};
