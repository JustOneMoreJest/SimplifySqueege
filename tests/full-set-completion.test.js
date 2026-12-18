const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
const context = vm.createContext({ Date, Set, Blob });
vm.runInContext(`
  const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  ${source.slice(source.indexOf("const localDateString"), source.indexOf("const uid"))}
  let data = { anchorDate: "2026-03-02", sets: [{id: "a", completed: true}, {id: "b", completed: true}], selectedSetId: "a", jobs: [
    { id: "1", setId: "a", week: 2, completionDate: "2026-03-04" },
    { id: "2", setId: "b", week: 1, completionDate: "2026-03-04" }
  ] };
  ${source.slice(source.indexOf("function calendarDay"), source.indexOf("function render()"))}
  ${source.slice(source.indexOf("function isValidDateString"), source.indexOf("async function exportBackup"))}
  globalThis.api = { periodStartForDate, migrateLegacyData, reopenSetsForJobs, verifiedDateRange, validateBackup, parseLocalDate, currentJobs, jobWeekDay };
`, context);
const { api } = context;

test("completion range uses only earliest and latest verified job dates", () => {
  const jobs = [
    { status: "verified", completionDate: "2026-03-12" },
    { status: "needs-correction", completionDate: "2026-03-15" },
    { status: "verified", completionDate: "2026-03-04" }
  ];
  assert.equal(api.verifiedDateRange(jobs, false), "");
  const range = api.verifiedDateRange(jobs, true);
  assert.match(range, /Mar 4/);
  assert.match(range, /Mar 12, 2026/);
  assert.equal(api.verifiedDateRange([], true), "");
  assert.equal(api.verifiedDateRange([jobs[0]], true), "Mar 12, 2026");
});

test("migrates old periods and weeks without losing jobs or completed status", () => {
  assert.equal(api.periodStartForDate(api.parseLocalDate("2026-03-15")), "2026-03-02");
  assert.equal(api.periodStartForDate(api.parseLocalDate("2026-03-16")), "2026-03-16");
  const migrated = api.migrateLegacyData({
    anchorDate: "2026-03-02", completedSets: ["2026-03-02"], jobs: [
      { id: "1", status: "verified", completionDate: "2026-03-04" },
      { id: "2", status: "verified", completionDate: "2026-03-15" },
      { id: "3", status: "awaiting-review", completionDate: "2026-03-16" }
    ]
  });
  assert.deepEqual(Array.from(migrated.sets, (set) => [set.id, set.completed]), [
    ["legacy-2026-03-02", true], ["legacy-2026-03-16", false]
  ]);
  assert.deepEqual(Array.from(migrated.jobs, (job) => [job.id, job.setId, job.week]), [
    ["1", "legacy-2026-03-02", 1], ["2", "legacy-2026-03-02", 2], ["3", "legacy-2026-03-16", 1]
  ]);
  assert.deepEqual(Array.from(api.reopenSetsForJobs([{ setId: "a" }]), (set) => set.completed), [false, true]);
});

test("jobs stay in their chosen set and week even when dates overlap", () => {
  const jobs = api.currentJobs();
  assert.deepEqual(Array.from(jobs, (job) => job.id), ["1"]);
  assert.equal(api.jobWeekDay(jobs[0]).week, 2);
  assert.equal(api.jobWeekDay(jobs[0]).day, "Wednesday");
});

test("backup restores completed sets and accepts older backups", () => {
  const backup = {
    format: "fieldnotes-backup", version: 1, photos: [],
    data: {
      anchorDate: "2026-03-02", nextJobNumber: 2,
      jobs: [{ id: "1", number: 1, customer: "A", address: "", status: "verified", price: 10, completionDate: "2026-03-04", photoId: null }],
      completedSets: ["2026-03-02"]
    }
  };
  const restored = api.validateBackup(backup).data;
  assert.equal(restored.sets[0].completed, true);
  assert.equal(restored.jobs[0].week, 1);
  const newBackup = { ...backup, version: 2, data: restored };
  assert.equal(api.validateBackup(newBackup).data.sets[0].completed, true);
  newBackup.data.jobs[0].setId = "missing";
  assert.throws(() => api.validateBackup(newBackup), /invalid Full Set or week/);
  delete backup.data.completedSets;
  assert.equal(api.validateBackup(backup).data.sets[0].completed, false);
  backup.data.completedSets = ["2026-03-02"];
  backup.data.jobs[0].status = "needs-correction";
  assert.throws(() => api.validateBackup(backup), /invalid completed Full Set/);
});
