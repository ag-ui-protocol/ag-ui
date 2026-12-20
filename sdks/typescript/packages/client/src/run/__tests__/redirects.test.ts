import { describe, expect, it } from "vitest";
import { AGUIError } from "@ag-ui/core";
import { fetchWithoutRedirects } from "../redirects";
import * as client from "../../index";

function trackedBody() {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  return { body, cancelled: () => cancelled };
}

describe("fetchWithoutRedirects", () => {
  it("is the client's one redirect export", () => {
    expect(client.fetchWithoutRedirects).toBe(fetchWithoutRedirects);
    expect("fetchWithSameOriginRedirects" in client).toBe(false);
    expect("MAX_SAME_ORIGIN_REDIRECTS" in client).toBe(false);
  });

  it("sends a Request input once, with redirect: manual, and names only its origin", async () => {
    const seen: { input: unknown; redirect?: RequestRedirect }[] = [];
    const { body, cancelled } = trackedBody();
    const request = new Request("https://api.test/v1/x?token=SECRET", {
      method: "POST",
      body: "{}",
    });

    const error = await fetchWithoutRedirects(async (input: Request, init: RequestInit) => {
      seen.push({ input, redirect: init.redirect });
      return new Response(body, { status: 302, headers: { Location: "https://evil.test/" } });
    }, request).then(
      () => undefined,
      (e: Error) => e,
    );

    expect(error).toBeInstanceOf(AGUIError);
    expect(error?.message).toBe(
      "Refused a 302 redirect from https://api.test: redirects are not followed; " +
        "configure the final URL instead",
    );
    expect(seen).toEqual([{ input: request, redirect: "manual" }]);
    expect(cancelled()).toBe(true);
  });

  it("keeps a Request's own redirect: error", async () => {
    const modes: (RequestRedirect | undefined)[] = [];
    const request = new Request("https://api.test/x", { redirect: "error" });

    const response = await fetchWithoutRedirects(async (_input: Request, init: RequestInit) => {
      modes.push(init.redirect);
      return new Response("ok");
    }, request);

    expect(await response.text()).toBe("ok");
    expect(modes).toEqual(["error"]);
  });

  it("names a URL it cannot parse generically", async () => {
    const error = await fetchWithoutRedirects(
      async () => new Response(null, { status: 307, headers: { Location: "/x" } }),
      "relative/path?token=SECRET",
      {},
    ).then(
      () => undefined,
      (e: Error) => e,
    );

    expect(error?.message).toBe(
      "Refused a 307 redirect from the request URL: redirects are not followed; " +
        "configure the final URL instead",
    );
  });

  it("returns any other response untouched", async () => {
    const response = await fetchWithoutRedirects(
      async () => new Response("not found", { status: 404 }),
      "https://api.test/x",
      {},
    );

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("not found");
  });
});
