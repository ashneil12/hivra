import { installClerkSignOutGuard } from "../clerk-signout-guard";

type FakeClerkWindow = Window & {
  __internal_onBeforeSetActive?: (intent?: string) => Promise<void> | void;
};

function makeFakeWindow(pathname: string): FakeClerkWindow {
  return {
    location: { pathname },
  } as unknown as FakeClerkWindow;
}

describe("installClerkSignOutGuard", () => {
  it("skips invalidateCacheAction on no-arg Clerk JS signOut() even on auth routes", async () => {
    const fakeWin = makeFakeWindow("/sign-in");
    const underlying = jest.fn(() => new Promise<void>(() => {}));

    installClerkSignOutGuard(fakeWin);
    fakeWin.__internal_onBeforeSetActive = underlying;

    await expect(fakeWin.__internal_onBeforeSetActive?.()).resolves.toBeUndefined();
    expect(underlying).not.toHaveBeenCalled();
  });

  it("skips invalidateCacheAction when called with intent === 'sign-out' even on auth routes", async () => {
    const fakeWin = makeFakeWindow("/sign-in");
    const underlying = jest.fn(() => new Promise<void>(() => {}));

    installClerkSignOutGuard(fakeWin);
    fakeWin.__internal_onBeforeSetActive = underlying;

    await expect(fakeWin.__internal_onBeforeSetActive?.("sign-out")).resolves.toBeUndefined();
    expect(underlying).not.toHaveBeenCalled();
  });

  it("skips invalidateCacheAction on non-auth routes where proxy disables Server Actions", async () => {
    const fakeWin = makeFakeWindow("/dashboard/settings");
    const underlying = jest.fn(() => new Promise<void>(() => {}));

    installClerkSignOutGuard(fakeWin);
    fakeWin.__internal_onBeforeSetActive = underlying;

    await expect(fakeWin.__internal_onBeforeSetActive?.("session-switch")).resolves.toBeUndefined();
    expect(underlying).not.toHaveBeenCalled();
  });

  it("tracks SPA pathname changes after install", async () => {
    const fakeWin = makeFakeWindow("/sign-in");
    const underlying = jest.fn(() => Promise.resolve());

    installClerkSignOutGuard(fakeWin);
    fakeWin.__internal_onBeforeSetActive = underlying;

    await expect(fakeWin.__internal_onBeforeSetActive?.("sign-in")).resolves.toBeUndefined();
    expect(underlying).toHaveBeenCalledTimes(1);

    (fakeWin.location as { pathname: string }).pathname = "/dashboard/settings";
    await expect(fakeWin.__internal_onBeforeSetActive?.("session-switch")).resolves.toBeUndefined();
    expect(underlying).toHaveBeenCalledTimes(1);
  });

  it("wraps a pre-existing hook and stays idempotent on repeated installs", async () => {
    const fakeWin = makeFakeWindow("/dashboard/settings");
    const preExisting = jest.fn(() => new Promise<void>(() => {}));
    fakeWin.__internal_onBeforeSetActive = preExisting;

    installClerkSignOutGuard(fakeWin);
    installClerkSignOutGuard(fakeWin);

    await expect(fakeWin.__internal_onBeforeSetActive?.()).resolves.toBeUndefined();
    expect(preExisting).not.toHaveBeenCalled();
  });

  it("allows non-sign-out cache invalidation on Clerk auth routes and resolves if it rejects or throws", async () => {
    const fakeWin = makeFakeWindow("/sign-in");
    const rejecting = jest.fn(() => Promise.reject(new Error("Stale Server Action")));

    installClerkSignOutGuard(fakeWin);
    fakeWin.__internal_onBeforeSetActive = rejecting;

    await expect(fakeWin.__internal_onBeforeSetActive?.("sign-in")).resolves.toBeUndefined();
    expect(rejecting).toHaveBeenCalledWith("sign-in");

    const throwing = jest.fn(() => {
      throw new Error("boom");
    });
    fakeWin.__internal_onBeforeSetActive = throwing;
    await expect(fakeWin.__internal_onBeforeSetActive?.("sign-in")).resolves.toBeUndefined();
    expect(throwing).toHaveBeenCalledWith("sign-in");
  });

  it("bounds never-settling promises on Clerk auth routes using setTimeout", async () => {
    const fakeWin = makeFakeWindow("/sign-in");
    const underlying = jest.fn(() => new Promise<void>(() => {}));

    installClerkSignOutGuard(fakeWin, 20);
    fakeWin.__internal_onBeforeSetActive = underlying;

    await expect(fakeWin.__internal_onBeforeSetActive?.("sign-in")).resolves.toBeUndefined();
    expect(underlying).toHaveBeenCalledWith("sign-in");
  });
});
