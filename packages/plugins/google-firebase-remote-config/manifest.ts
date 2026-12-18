export default {
  name: "google-firebase-remote-config",
  version: "1.0.0",
  displayName: "Firebase Remote Config",
  description: "Firebase Remote Config: read templates, versions and diffs; preview and publish changes, roll back, and manage experiments and rollouts.",
  logo: "logo.svg",
  categories: ["google", "dev"],
  auth: {
    type: "oauth2",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    // cloud-platform is the only scope a person can grant that reads Remote
    // Config (tested live: firebase.remoteconfig is invalid_scope in a consent
    // flow; firebase, cloud-platform.read-only and firebase.readonly get
    // "insufficient authentication scopes"). A scope adds no permission: the
    // token can do only what the person's own IAM roles allow, so someone with
    // just Firebase Remote Config Viewer can only view Remote Config, and the
    // write tools fail for them with a 403. Writes are guarded by the tools
    // themselves (version check + If-Match, protected experiment values) and
    // there is no curl proxy. See
    // docs/findings/2026-12-04-google-firebase-remote-config-plugin.md.
    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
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
  // No `proxy`: a raw proxy would let an agent send writes that skip the write
  // tools' guards (version check, If-Match, protected values, validation), and
  // Firebase spans several API hosts while the proxy takes one base.
};
