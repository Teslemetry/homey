import test from "node:test";
import assert from "node:assert/strict";
import TeslemetryOAuth2Client from "../lib/TeslemetryOAuth2Client.ts";

function createApp(initialToken: unknown) {
  const settingsStore: Record<string, unknown> = {
    teslemetry_oauth2_token: initialToken,
  };
  const handledErrors: unknown[] = [];
  const loggedErrors: unknown[] = [];
  const app = {
    homey: {
      settings: {
        get: (key: string) => settingsStore[key],
        set: (key: string, value: unknown) => {
          settingsStore[key] = value;
        },
        unset: (key: string) => {
          delete settingsStore[key];
        },
      },
    },
    handleApiError: (apiError: unknown) => {
      handledErrors.push(apiError);
      throw new Error("handled");
    },
    error: (...args: unknown[]) => {
      loggedErrors.push(args);
    },
  };
  return { app, settingsStore, handledErrors, loggedErrors };
}

function stubFetch(responseBody: unknown) {
  const originalFetch = global.fetch;
  global.fetch = (async () =>
    ({
      ok: true,
      json: async () => responseBody,
    }) as unknown as Response) as typeof fetch;
  return () => {
    global.fetch = originalFetch;
  };
}

test("refreshToken() rotates the stored refresh token when the server returns a new one", async () => {
  const { app, settingsStore } = createApp({
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_in: 3600,
    token_type: "Bearer",
  });
  const restoreFetch = stubFetch({
    access_token: "new-access",
    refresh_token: "new-refresh",
    expires_in: 3600,
    token_type: "Bearer",
  });

  try {
    const client = new TeslemetryOAuth2Client(app as any);
    const token = await client.refreshToken();

    assert.equal(token.refresh_token, "new-refresh");
    assert.equal(
      (settingsStore.teslemetry_oauth2_token as any).refresh_token,
      "new-refresh",
    );
  } finally {
    restoreFetch();
  }
});

test("refreshToken() preserves the existing refresh token when the response omits it", async () => {
  const { app, settingsStore } = createApp({
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_in: 3600,
    token_type: "Bearer",
  });
  const restoreFetch = stubFetch({
    access_token: "new-access",
    expires_in: 3600,
    token_type: "Bearer",
  });

  try {
    const client = new TeslemetryOAuth2Client(app as any);
    const token = await client.refreshToken();

    assert.equal(token.access_token, "new-access");
    assert.equal(token.refresh_token, "old-refresh");
    assert.equal(
      (settingsStore.teslemetry_oauth2_token as any).refresh_token,
      "old-refresh",
    );
  } finally {
    restoreFetch();
  }
});

test("exchangeCodeForToken() rejects a response with no refresh token", async () => {
  const { app } = createApp(null);
  const restoreFetch = stubFetch({
    access_token: "first-access",
    expires_in: 3600,
    token_type: "Bearer",
  });

  try {
    const client = new TeslemetryOAuth2Client(app as any);
    await assert.rejects(
      () => client.exchangeCodeForToken("code", "verifier"),
      /refresh token/i,
    );
    assert.equal(client.hasValidToken(), false);
  } finally {
    restoreFetch();
  }
});

test("concurrent refresh and code exchange do not share token requests", async () => {
  const { app } = createApp({
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_in: 3600,
    token_type: "Bearer",
  });
  const originalFetch = global.fetch;
  const grantTypes: string[] = [];
  global.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    grantTypes.push(body.grant_type);
    return {
      ok: true,
      json: async () => ({
        access_token: `${body.grant_type}-access`,
        expires_in: 3600,
        token_type: "Bearer",
      }),
    } as Response;
  }) as typeof fetch;

  try {
    const client = new TeslemetryOAuth2Client(app as any);
    const refresh = client.refreshToken();
    const exchange = client.exchangeCodeForToken("code", "verifier");

    assert.equal((await refresh).refresh_token, "old-refresh");
    await assert.rejects(exchange, /refresh token/i);
    assert.deepEqual(grantTypes, ["refresh_token", "authorization_code"]);
  } finally {
    global.fetch = originalFetch;
  }
});

test("token requests commit in enqueue order", async () => {
  const { app, settingsStore } = createApp({
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_in: 3600,
    token_type: "Bearer",
  });
  const originalFetch = global.fetch;
  const grantTypes: string[] = [];
  let releaseRefresh!: () => void;
  const refreshResponseReady = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  global.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    grantTypes.push(body.grant_type);
    return {
      ok: true,
      json: async () => {
        if (body.grant_type === "refresh_token") {
          await refreshResponseReady;
          return {
            access_token: "refreshed-access",
            expires_in: 3600,
            token_type: "Bearer",
          };
        }
        return {
          access_token: "exchanged-access",
          refresh_token: "rotated-refresh",
          expires_in: 3600,
          token_type: "Bearer",
        };
      },
    } as Response;
  }) as typeof fetch;

  try {
    const client = new TeslemetryOAuth2Client(app as any);
    const refresh = client.refreshToken();
    const exchange = client.exchangeCodeForToken("code", "verifier");

    await Promise.resolve();
    assert.deepEqual(grantTypes, ["refresh_token"]);
    releaseRefresh();
    const refreshedToken = await refresh;
    const exchangedToken = await exchange;

    assert.equal(refreshedToken.refresh_token, "old-refresh");
    assert.equal(exchangedToken.refresh_token, "rotated-refresh");
    assert.deepEqual(grantTypes, ["refresh_token", "authorization_code"]);
    assert.equal(
      (settingsStore.teslemetry_oauth2_token as any).access_token,
      "exchanged-access",
    );
    assert.equal(
      (settingsStore.teslemetry_oauth2_token as any).refresh_token,
      "rotated-refresh",
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test("concurrent refreshes share one token request", async () => {
  const { app, settingsStore } = createApp({
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_in: 3600,
    token_type: "Bearer",
  });
  const originalFetch = global.fetch;
  const refreshTokens: string[] = [];
  let releaseRefresh!: () => void;
  const refreshReady = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  global.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    refreshTokens.push(body.refresh_token);
    return {
      ok: true,
      json: async () => {
        await refreshReady;
        return {
          access_token: "first-access",
          refresh_token: "rotated-refresh",
          expires_in: 3600,
          token_type: "Bearer",
        };
      },
    } as Response;
  }) as typeof fetch;

  try {
    const client = new TeslemetryOAuth2Client(app as any);
    // Two commands resolving an access token in the same tick. A second
    // request would only spend the refresh token the first one rotates, and
    // persist a second identical token - which every onTokenSaved consumer
    // then has to treat as a real credential change.
    const firstRefresh = client.refreshToken();
    const secondRefresh = client.refreshToken();

    await Promise.resolve();
    assert.deepEqual(refreshTokens, ["old-refresh"]);
    releaseRefresh();
    const first = await firstRefresh;
    const second = await secondRefresh;

    assert.deepEqual(refreshTokens, ["old-refresh"], "the second caller joined the first request");
    assert.equal(second, first, "both callers get the same token");
    assert.equal(
      (settingsStore.teslemetry_oauth2_token as any).refresh_token,
      "rotated-refresh",
    );

    // Once it has settled, a later refresh issues its own request again.
    await client.refreshToken();
    assert.deepEqual(refreshTokens, ["old-refresh", "rotated-refresh"]);
  } finally {
    global.fetch = originalFetch;
  }
});

test("refreshToken() normalizes expires_at when the response omits expires_in", async () => {
  const { app } = createApp({
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_in: 3600,
    token_type: "Bearer",
  });
  const restoreFetch = stubFetch({
    access_token: "new-access",
    refresh_token: "new-refresh",
    token_type: "Bearer",
  });

  try {
    const client = new TeslemetryOAuth2Client(app as any);
    const before = Date.now();
    const token = await client.refreshToken();

    assert.equal(token.expires_in, 3600);
    assert.ok(typeof token.expires_at === "number" && !Number.isNaN(token.expires_at));
    assert.ok(token.expires_at! >= before + 3600 * 1000);
  } finally {
    restoreFetch();
  }
});

test("refreshToken() clears the stored token on the server's lowercase invalid_refresh_token error", async () => {
  const { app, settingsStore } = createApp({
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_in: 3600,
    token_type: "Bearer",
  });

  const originalFetch = global.fetch;
  global.fetch = (async () =>
    ({
      ok: false,
      json: async () => ({
        error: "invalid_refresh_token",
        error_description: "Invalid refresh token",
      }),
    }) as unknown as Response) as typeof fetch;

  try {
    const client = new TeslemetryOAuth2Client(app as any);
    let rejections = 0;
    client.onCredentialsRejected = () => {
      rejections++;
    };
    assert.equal(client.hasValidToken(), true);

    await assert.rejects(() => client.refreshToken());

    // Guards that a lowercase invalid_refresh_token from the server clears
    // the token and its backing settings entry; a case mismatch here would
    // silently leave the dead token in place.
    assert.equal(client.hasValidToken(), false);
    assert.equal(settingsStore.teslemetry_oauth2_token, undefined);
    // ...and tells the app, which tears credentials down on every device.
    assert.equal(rejections, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

function stubErrorFetch(status: number, responseBody: unknown) {
  const originalFetch = global.fetch;
  global.fetch = (async () =>
    ({
      ok: false,
      status,
      json: async () => responseBody,
    }) as unknown as Response) as typeof fetch;
  return () => {
    global.fetch = originalFetch;
  };
}

test("refreshToken() clears the stored token on an RFC 6749 400 invalid_grant error", async () => {
  const { app, settingsStore } = createApp({
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_in: 3600,
    token_type: "Bearer",
  });
  const restoreFetch = stubErrorFetch(400, {
    error: "invalid_grant",
    error_description: "Invalid refresh token",
  });

  try {
    const client = new TeslemetryOAuth2Client(app as any);
    let rejections = 0;
    client.onCredentialsRejected = () => {
      rejections++;
    };

    await assert.rejects(() => client.refreshToken());

    assert.equal(client.hasValidToken(), false);
    assert.equal(settingsStore.teslemetry_oauth2_token, undefined);
    assert.equal(rejections, 1);
  } finally {
    restoreFetch();
  }
});

test("exchangeCodeForToken() keeps the stored token on an invalid_grant error", async () => {
  const storedToken = {
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_in: 3600,
    token_type: "Bearer",
  };
  const { app, settingsStore } = createApp(storedToken);
  const restoreFetch = stubErrorFetch(400, {
    error: "invalid_grant",
    error_description: "Invalid authorization code",
  });

  try {
    const client = new TeslemetryOAuth2Client(app as any);
    let rejections = 0;
    client.onCredentialsRejected = () => {
      rejections++;
    };

    await assert.rejects(() => client.exchangeCodeForToken("stale-code", "verifier"));

    // A rejected code says nothing about the stored refresh token.
    assert.equal(client.hasValidToken(), true);
    assert.deepEqual(settingsStore.teslemetry_oauth2_token, storedToken);
    assert.equal(rejections, 0);
  } finally {
    restoreFetch();
  }
});

test("saveToken() invokes onTokenSaved with the persisted token instead of emitting a custom event", async () => {
  const { app } = createApp({
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_in: 3600,
    token_type: "Bearer",
  });

  const originalFetch = global.fetch;
  global.fetch = (async () =>
    ({
      ok: true,
      json: async () => ({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 3600,
        token_type: "Bearer",
      }),
    }) as unknown as Response) as typeof fetch;

  try {
    const client = new TeslemetryOAuth2Client(app as any);
    const saved: unknown[] = [];
    client.onTokenSaved = (token) => saved.push(token);

    await client.refreshToken();

    // app.ts's onInit() relies on this callback firing synchronously off
    // saveToken() to force a Products rebuild - app.homey has no `emit`
    // method here on purpose, so a regression back to
    // `this.app.homey.emit(...)` would throw instead of silently no-oping.
    assert.equal(saved.length, 1);
    assert.equal((saved[0] as { access_token: string }).access_token, "new-access");
  } finally {
    global.fetch = originalFetch;
  }
});
