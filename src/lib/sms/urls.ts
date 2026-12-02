import { siteUrl } from "@/lib/site/url";

/**
 * Where Twilio reports delivery, built from the public site address (not the
 * request URL, which differs behind a proxy). A preview has no configured
 * address, so it uses its own deployment address, and previews sit behind
 * Vercel's Deployment Protection, which would turn Twilio away. When the
 * project has a Protection Bypass for Automation secret, Vercel provides it as
 * `VERCEL_AUTOMATION_BYPASS_SECRET` and it is added as the documented
 * `x-vercel-protection-bypass` query parameter, on previews only. The webhook
 * checks Twilio's signature over this same URL, so both stay in step.
 */
export function statusCallbackUrl(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const base = siteUrl(env);
  if (!base) return undefined;
  const url = `${base}/api/webhooks/twilio`;
  const bypass = env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim();
  if (env.VERCEL_ENV === "preview" && bypass) {
    return `${url}?x-vercel-protection-bypass=${encodeURIComponent(bypass)}`;
  }
  return url;
}
