/**
 * Unit checks for the performance profile (no Strapi boot, no network).
 * Usage: npm run test:performance-profile
 */

const assert = require("assert");
const fs = require("fs");
const ts = require("typescript");

require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
    }).outputText,
    filename,
  );

const p = require("../src/utils/performance-profile.ts");
const { tenKStandardSec } = require("../src/utils/age-standards.ts");

const TODAY = "2026-12-23";
const daysAgo = (n) => new Date(Date.parse(TODAY) - n * 86400000).toISOString().slice(0, 10);
const man40 = { sex: "M", age: 40 };
let count = 0;
const test = (name, fn) => {
  fn();
  count += 1;
  console.log(`ok - ${name}`);
};

test("anchors interpolate and stay flat outside", () => {
  const anchors = [[0, 0], [10, 50], [20, 100]];
  assert.deepStrictEqual([-5, 5, 10, 15, 99].map((v) => p.scoreFromAnchors(v, anchors)), [0, 25, 50, 75, 100]);
});

test("age and sex are read from messy data", () => {
  assert.strictEqual(p.ageOn("1986-12-23", TODAY), 40);
  assert.strictEqual(p.ageOn("1986-12-24", TODAY), 39);
  assert.strictEqual(p.ageOn(null, TODAY), null);
  assert.strictEqual(p.ageOn("2030-01-01", TODAY), null);
  assert.deepStrictEqual(["m", "male", "F", "", "x"].map(p.normalizeSex), ["M", "M", "F", null, null]);
});

test("standards match the published table", () => {
  assert.strictEqual(tenKStandardSec("M", 40), 1644);
  assert.strictEqual(tenKStandardSec("M", 50), 1783);
  assert.strictEqual(tenKStandardSec("F", 50), 1956);
  assert.strictEqual(tenKStandardSec("F", 90), 4325);
  assert.strictEqual(tenKStandardSec("M", 17), null);
  assert.strictEqual(tenKStandardSec("M", 91), null);
});

test("same threshold pace scores higher for an older runner and for a woman", () => {
  const score = (sex, age) => p.scoreThreshold({ coachPace: "4:30" }, { sex, age }).score;
  assert.ok(score("M", 55) > score("M", 35));
  assert.ok(score("F", 40) > score("M", 40));
});

test("threshold: coach first, then best efforts, and never a 0 for missing data", () => {
  assert.strictEqual(p.scoreThreshold({ coachPace: "3:40", vdot: 40 }, man40).source, "coach");
  assert.strictEqual(p.scoreThreshold({ vdot: 40 }, man40).source, "best_efforts");
  const none = p.scoreThreshold({}, man40);
  assert.deepStrictEqual([none.score, none.reason], [null, "no_threshold"]);
  const noBio = p.scoreThreshold({ coachPace: "3:40" }, { sex: "M", age: null });
  assert.deepStrictEqual([noBio.score, noBio.reason], [null, "missing_age_sex"]);
  const impossible = p.scoreThreshold({ vdot: 120 }, man40);
  assert.deepStrictEqual([impossible.score, impossible.reason], [null, "unreliable_gps"]);
  assert.strictEqual(p.scoreThreshold({ coachPace: "3:40" }, { sex: "M", age: 15 }).reason, "age_out_of_range");
});

test("speed: needs a table, rejects GPS jumps", () => {
  const curve = (s400, s1000) => ({ distance: [400, 1000], values: [s400, s1000] });
  assert.strictEqual(p.scoreSpeed(curve(64, 173), man40, null).reason, "no_reference_table");
  assert.strictEqual(p.scoreSpeed(curve(40, 240), man40, 47).reason, "unreliable_gps");
  assert.strictEqual(p.scoreSpeed(curve(22, 62), man40, 47).reason, "unreliable_gps");
  assert.strictEqual(p.scoreSpeed(null, man40, 47).reason, "no_short_efforts");
  assert.strictEqual(p.scoreSpeed(curve(64, 173), man40, 47).confidence, "medium");
  assert.strictEqual(p.scoreSpeed(curve(96, 242), man40, 47).confidence, "low");
});

const streams = (minutes, hrAt, speed = 3) => {
  const time = Array.from({ length: minutes * 60 }, (_, i) => i);
  return [time, time.map((t) => t * speed), time.map(hrAt)];
};

test("decoupling: steady 0, drift positive, bad data null", () => {
  assert.strictEqual(p.decouplingFromStreams(...streams(90, () => 140)), 0);
  const drift = p.decouplingFromStreams(...streams(90, (t) => (t < 3000 ? 140 : 147)));
  assert.ok(Math.abs(drift - 4.8) < 0.2, String(drift));
  assert.ok(p.decouplingFromStreams(...streams(90, (t) => (t < 3000 ? 147 : 140))) < 0);
  assert.strictEqual(p.decouplingFromStreams(...streams(45, () => 140)), null);
  assert.strictEqual(p.decouplingFromStreams(...streams(90, (t) => (t < 3000 ? 80 : 200))), null);
  assert.strictEqual(p.decouplingFromStreams(), null);
});

test("decoupling ignores stops and GPS jumps", () => {
  const [time, distance, hr] = streams(90, () => 140);
  const stopped = time.map((t) => (t > 2000 ? t + 300 : t));
  assert.strictEqual(p.decouplingFromStreams(stopped, distance, hr), 0);
  const jumped = distance.map((d, i) => (i > 4000 ? d + 5000 : d));
  assert.strictEqual(p.decouplingFromStreams(time, jumped, hr), 0);
});

const long = (n, decouplingPct, extra = {}) => ({
  date: daysAgo(n), durationSec: 5400, distanceKm: 16, decouplingPct, elevationGain: 50, qualityKm: 0, race: false, ...extra,
});

test("endurance: under 5% is 90+, and only steady flat long runs count", () => {
  const result = p.scoreEndurance([long(3, 4), long(10, 5), long(17, 4.5)], TODAY);
  assert.ok(result.score >= 90);
  const noise = [
    long(5, 20, { race: true }), long(6, 20, { elevationGain: 600 }), long(7, 20, { qualityKm: 8 }),
    long(8, 20, { durationSec: 3000 }), long(100, 20),
  ];
  assert.deepStrictEqual(p.scoreEndurance([long(3, 4), long(10, 5), long(17, 4.5), ...noise], TODAY), result);
  assert.strictEqual(p.scoreEndurance([long(3, 4), long(10, 5)], TODAY).score, null);
});

const year = ({ recentGap = 3, load = () => 60, every = 2, days = 364 } = {}) => {
  const runs = [];
  for (let n = days; n >= 0; n -= every) {
    runs.push({ date: daysAgo(n), movingSec: 3000, avgHr: 140, gapSpeed: n < 42 ? recentGap : 3, load: load(n), race: false });
  }
  return runs;
};

test("efficiency: same as usual is 60, better goes up, worse goes down", () => {
  assert.strictEqual(p.scoreEfficiency(year(), TODAY).score, 60);
  assert.ok(p.scoreEfficiency(year({ recentGap: 3.1 }), TODAY).score > 70);
  assert.ok(p.scoreEfficiency(year({ recentGap: 2.9 }), TODAY).score < 50);
  assert.strictEqual(p.scoreEfficiency(year({ days: 40 }), TODAY).reason, "short_history");
  assert.strictEqual(p.scoreEfficiency([], TODAY).reason, "no_hr");
});

test("efficiency: running harder lately is not a change by itself", () => {
  // Same runner: hard runs always give more speed per beat than easy ones.
  const hard = { avgHr: 160, gapSpeed: 3.8 };
  const runs = year().map((run, i) => (run.date > daysAgo(42) || i % 4 === 0 ? { ...run, ...hard } : run));
  assert.strictEqual(p.scoreEfficiency(runs, TODAY).score, 60);
});

test("consistency: a stop lowers it, a taper does not", () => {
  const steady = p.scoreConsistency(year(), TODAY).score;
  assert.ok(steady >= 90, String(steady));
  const stopped = year().filter((run) => run.date < daysAgo(14));
  assert.ok(p.scoreConsistency(stopped, TODAY).score < steady - 15);
  assert.ok(p.scoreConsistency(stopped, TODAY, "tapering").score >= 90);
  assert.strictEqual(p.scoreConsistency(year({ days: 50 }), TODAY).confidence, "low");
});

const axis = (key, score, confidence = "high") => ({ key, score, confidence });

test("balance looks at the runner's own peaks, not the level", () => {
  const at = (d) =>
    p.detectBalance([
      axis("speed", null, "none"), axis("threshold", 40 + d), axis("endurance", 90 + d - 15),
      axis("efficiency", 60 + d - 15), axis("consistency", 25 + d),
    ]);
  assert.deepStrictEqual(at(0), at(8));
  assert.strictEqual(at(0).improvements[0].key, "consistency");
});

test("balance: even profile, and too few reliable axes", () => {
  const even = p.detectBalance([axis("threshold", 60), axis("endurance", 90), axis("consistency", 62)]);
  assert.deepStrictEqual([even.balanced, even.enoughData], [true, true]);
  const few = p.detectBalance([axis("threshold", 20), axis("endurance", 90), axis("consistency", 62, "low")]);
  assert.deepStrictEqual([few.enoughData, few.balanced], [false, false]);
});

console.log(`\n${count} passed`);
