import {
  enqueueAfterCommit,
  runWithAfterCommitDispatch,
} from "../after-commit-dispatch";

describe("runWithAfterCommitDispatch", () => {
  it("runs queued dispatch callbacks only after the transaction resolves", async () => {
    const order: string[] = [];
    const result = await runWithAfterCommitDispatch(async () => {
      order.push("tx-start");
      enqueueAfterCommit(() => {
        order.push("dispatch-1");
      });
      order.push("tx-commit");
      return "ok";
    });
    expect(result).toBe("ok");
    expect(order).toEqual(["tx-start", "tx-commit", "dispatch-1"]);
  });

  it("drops queued dispatch callbacks when the transaction throws", async () => {
    const dispatched = jest.fn();
    await expect(
      runWithAfterCommitDispatch(async () => {
        enqueueAfterCommit(dispatched);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(dispatched).not.toHaveBeenCalled();
  });

  it("drops nested scope callbacks when inner work rolls back even if outer commits", async () => {
    const outerCb = jest.fn();
    const innerCb = jest.fn();
    await runWithAfterCommitDispatch(async () => {
      enqueueAfterCommit(outerCb);
      await expect(
        runWithAfterCommitDispatch(async () => {
          enqueueAfterCommit(innerCb);
          throw new Error("savepoint-rollback");
        }),
      ).rejects.toThrow("savepoint-rollback");
    });
    expect(outerCb).toHaveBeenCalledTimes(1);
    expect(innerCb).not.toHaveBeenCalled();
  });
});
