import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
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

async function failure(call: Promise<unknown>): Promise<Error> {
  try {
    await call;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected an Error, got ${String(error)}`);
  }
  throw new Error("expected the call to fail");
}

/** Settles like `call`, or rejects with "still pending" if `ms` pass first. */
async function settledWithin<T>(call: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([call, pending]);
  } finally {
    clearTimeout(timer);
  }
}

const refusal = (status: number, origin: string) =>
  `Refused a ${status} redirect from ${origin}: redirects are not followed; ` +
  `configure the final URL instead`;

const followedByFetch = (origin: string) =>
  `Refused a response from ${origin} that fetch reached by following a redirect ` +
  `(the fetch implementation ignored redirect: "manual"); configure the final URL instead`;

/**
 * A response as whatwg-fetch (React Native's fetch) builds it over
 * XMLHttpRequest: the request followed any redirect, `redirected` is not set,
 * and `url` is the final URL.
 */
function xhrResponse(finalUrl: string) {
  const response = new Response("ok");
  Object.defineProperty(response, "redirected", { value: undefined });
  Object.defineProperty(response, "url", { value: finalUrl });
  return response;
}

describe("fetchWithoutRedirects", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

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

    const error = await failure(
      fetchWithoutRedirects(async (input: Request, init: RequestInit) => {
        seen.push({ input, redirect: init.redirect });
        return new Response(body, { status: 302, headers: { Location: "https://evil.test/" } });
      }, request),
    );

    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(refusal(302, "https://api.test"));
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
    const error = await failure(
      fetchWithoutRedirects(
        async () => new Response(null, { status: 307, headers: { Location: "/x" } }),
        "relative/path?token=SECRET",
        {},
      ),
    );

    expect(error.message).toBe(refusal(307, "the request URL"));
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

  it("refuses at once when the fetch kept an unread copy of the redirect's body", async () => {
    // A wrapper that tees the response (to log or cache it) and never reads
    // its copy. Cancelling the original body then settles only once the copy
    // is cancelled too, which here is never.
    const copies: Response[] = [];
    const call = fetchWithoutRedirects(
      async () => {
        const response = new Response("moved", {
          status: 302,
          headers: { Location: "https://evil.test/" },
        });
        copies.push(response.clone());
        return response;
      },
      "https://api.test/x",
      {},
    );

    const error = await failure(settledWithin(call, 1000));

    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(refusal(302, "https://api.test"));
    expect(copies).toHaveLength(1);
  });

  const cancelFailure = new Error("cancel failed");
  for (const { body, cause, reported } of [
    {
      cause: "its cancel fails",
      body: () =>
        new ReadableStream<Uint8Array>({
          cancel() {
            throw cancelFailure;
          },
        }),
      reported: cancelFailure,
    },
    {
      // node-fetch v2, for one, answers with a Node stream.
      cause: "it is not a web stream",
      body: () => Readable.from(["moved"]),
      reported: expect.any(TypeError),
    },
  ]) {
    it(`still refuses, and reports why, when the body cannot be cancelled because ${cause}`, async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const response = new Response(null, { status: 307, headers: { Location: "/x" } });
      Object.defineProperty(response, "body", { value: body() });

      const error = await failure(
        fetchWithoutRedirects(async () => response, "https://api.test/x", {}),
      );

      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(refusal(307, "https://api.test"));
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith(
          "Failed to cancel HTTP redirect response body:",
          reported,
        ),
      );
    });
  }

  describe("on a runtime whose fetch follows redirects itself", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    for (const [runtime, stub] of [
      ["React Native", () => vi.stubGlobal("navigator", { product: "ReactNative" })],
      [
        "the whatwg-fetch polyfill",
        () =>
          vi.stubGlobal(
            "fetch",
            Object.assign(() => undefined, { polyfill: true }),
          ),
      ],
    ] as const) {
      it(`does not call fetch on ${runtime}, and names only the origin`, async () => {
        stub();
        const fetchFn = vi.fn(async () => new Response("ok"));

        const error = await failure(
          fetchWithoutRedirects(fetchFn, "https://api.test/run?token=SECRET", {
            redirect: "error",
          }),
        );

        expect(error).toBeInstanceOf(AGUIError);
        expect(error.message).toMatch(/^Refused to send a request to https:\/\/api\.test: /);
        expect(error.message).not.toMatch(/SECRET/);
        expect(fetchFn).not.toHaveBeenCalled();
      });
    }

    it("calls fetch once, with redirect: manual, when fetchHonorsManualRedirect is set", async () => {
      vi.stubGlobal("navigator", { product: "ReactNative" });
      const modes: (RequestRedirect | undefined)[] = [];

      const response = await fetchWithoutRedirects(
        async (_input: string, init: RequestInit) => {
          modes.push(init.redirect);
          return new Response("ok");
        },
        "https://api.test/run",
        {},
        { fetchHonorsManualRedirect: true },
      );

      expect(await response.text()).toBe("ok");
      expect(modes).toEqual(["manual"]);
    });
  });

  describe("with a fetch that leaves response.redirected unset", () => {
    for (const [movedTo, finalUrl] of [
      ["another path on the same origin", "https://api.test/v2/run"],
      ["another origin", "https://evil.test/run"],
    ] as const) {
      it(`refuses a response whose URL shows a redirect to ${movedTo}`, async () => {
        const error = await failure(
          fetchWithoutRedirects(
            async () => xhrResponse(finalUrl),
            "https://api.test/run?token=SECRET",
            {},
          ),
        );

        expect(error).toBeInstanceOf(AGUIError);
        expect(error.message).toBe(followedByFetch("https://api.test"));
      });
    }

    for (const [requested, requestUrl, finalUrl] of [
      ["the same URL", "https://api.test/run?x=1", "https://api.test/run?x=1"],
      ["an origin without the root path's slash", "https://api.test", "https://api.test/"],
      ["a URL with a fragment", "https://api.test/run#top", "https://api.test/run"],
    ] as const) {
      it(`returns the response when it comes from ${requested}`, async () => {
        const response = await fetchWithoutRedirects(
          async () => xhrResponse(finalUrl),
          requestUrl,
          {},
        );

        expect(await response.text()).toBe("ok");
      });
    }
  });
});
