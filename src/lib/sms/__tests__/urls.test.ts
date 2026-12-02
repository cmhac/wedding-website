import { statusCallbackUrl } from "../urls";

describe("statusCallbackUrl", () => {
  it("is the webhook on the configured site address", () => {
    expect(
      statusCallbackUrl({ NEXT_PUBLIC_SITE_URL: "https://example.test/" }),
    ).toBe("https://example.test/api/webhooks/twilio");
  });

  it("is undefined when the site has no address", () => {
    expect(statusCallbackUrl({})).toBeUndefined();
  });

  it("uses a preview deployment's own address when none is configured", () => {
    expect(
      statusCallbackUrl({
        VERCEL_ENV: "preview",
        VERCEL_URL: "app-abc.vercel.app",
      }),
    ).toBe("https://app-abc.vercel.app/api/webhooks/twilio");
  });

  it("carries Vercel's automation bypass on a protected preview so Twilio is let through", () => {
    expect(
      statusCallbackUrl({
        VERCEL_ENV: "preview",
        VERCEL_URL: "app-abc.vercel.app",
        VERCEL_AUTOMATION_BYPASS_SECRET: "s3cret/+",
      }),
    ).toBe(
      "https://app-abc.vercel.app/api/webhooks/twilio?x-vercel-protection-bypass=s3cret%2F%2B",
    );
  });

  it("never adds the bypass outside a preview", () => {
    expect(
      statusCallbackUrl({
        VERCEL_ENV: "production",
        NEXT_PUBLIC_SITE_URL: "https://example.test",
        VERCEL_AUTOMATION_BYPASS_SECRET: "s3cret",
      }),
    ).toBe("https://example.test/api/webhooks/twilio");
  });
});
