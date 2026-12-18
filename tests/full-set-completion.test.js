const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
const context = vm.createContext({ Date, Set, Blob });
vm.runInContext(`
  ${source.slice(source.indexOf("const localDateString"), source.indexOf("const uid"))}
  let data = { anchorDate: "2026-03-02", completedSets: ["2026-03-02", "2026-03-16"] };
  let activeOffset = 0;
  ${source.slice(source.indexOf("function calendarDay"), source.indexOf("function render()"))}
  ${source.slice(source.indexOf("function isValidDateString"), source.indexOf("async function exportBackup"))}
  globalThis.api = { periodStartForDate, reopenSetsForJobs, verifiedDateRange, validateBackup, parseLocalDate };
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

test("reopens both periods when a job moves, including across daylight saving time", () => {
  assert.equal(api.periodStartForDate(api.parseLocalDate("2026-03-15")), "2026-03-02");
  assert.equal(api.periodStartForDate(api.parseLocalDate("2026-03-16")), "2026-03-16");
  assert.deepEqual(Array.from(api.reopenSetsForJobs([
    { completionDate: "2026-03-15" },
    { completionDate: "2026-03-16" }
  ])), []);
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
  assert.deepEqual(Array.from(api.validateBackup(backup).data.completedSets), ["2026-03-02"]);
  delete backup.data.completedSets;
  assert.deepEqual(Array.from(api.validateBackup(backup).data.completedSets), []);
  backup.data.completedSets = ["2026-03-02"];
  backup.data.jobs[0].status = "needs-correction";
  assert.throws(() => api.validateBackup(backup), /invalid completed Full Set/);
});
