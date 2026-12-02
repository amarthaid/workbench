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
  // Who just connected. The OIDC subject is the identity (an email address can
  // be reassigned); the email is only the label. Needs the userinfo.email scope,
  // which the server adds to the authorize request when multiple accounts are on;
  // an older grant without it, or a response with no subject, has no identity.
  async identify(ctx: any) {
    const res = await ctx.http("https://www.googleapis.com/oauth2/v3/userinfo");
    if (!res.ok) return null;
    const body = (await res.json()) as any;
    if (typeof body?.sub !== "string" || !body.sub || typeof body?.email !== "string" || !body.email) return null;
    return { remoteId: body.sub, label: body.email };
  },
  proxy: { baseUrl: "https://sheets.googleapis.com/v4" },
};
