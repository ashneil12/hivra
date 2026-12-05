import {
  BackupScheduleSchema,
  isValidPanelVersion,
} from "../panel-updates";

describe("self-host panel updates and backup schedule validation", () => {
  it("validates safe panel version tags", () => {
    expect(isValidPanelVersion("latest")).toBe(true);
    expect(isValidPanelVersion("2026.12.04")).toBe(true);
    expect(isValidPanelVersion("v1.2.3-rc.1")).toBe(true);
    expect(isValidPanelVersion("")).toBe(false);
    expect(isValidPanelVersion("v1.0.0; rm -rf /")).toBe(false);
    expect(isValidPanelVersion("../escape")).toBe(false);
    expect(isValidPanelVersion("foo/bar")).toBe(false);
  });

  it("validates daily and weekly backup schedules", () => {
    expect(
      BackupScheduleSchema.safeParse({ frequency: "daily", time: "03:17", weekday: null, keep: 14 }).success,
    ).toBe(true);
    expect(
      BackupScheduleSchema.safeParse({ frequency: "weekly", time: "23:59", weekday: 0, keep: 7 }).success,
    ).toBe(true);
    expect(
      BackupScheduleSchema.safeParse({ frequency: "weekly", time: "03:17", weekday: null, keep: 7 }).success,
    ).toBe(false);
    expect(
      BackupScheduleSchema.safeParse({ frequency: "daily", time: "25:00", weekday: null, keep: 7 }).success,
    ).toBe(false);
    expect(
      BackupScheduleSchema.safeParse({ frequency: "daily", time: "03:17", weekday: null, keep: 0 }).success,
    ).toBe(false);
  });
});
