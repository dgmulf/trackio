import { describe, expect, test } from "vitest";
import {
  applySmoothing,
  computeMetricPlotData,
  prepareRunData,
  downsample,
  processRunData,
} from "./dataProcessing.js";

describe("processRunData smoothing", () => {
  function smooth(logs, factor) {
    return processRunData(logs, "run", factor, "step", false, false).rows.filter(
      (row) => row.data_type === "smoothed",
    );
  }

  function directBiweight(logs, center, factor) {
    const bandwidth = 1 + factor / 2;
    let weight = 0;
    let x = 0;
    let y = 0;
    let xx = 0;
    let xy = 0;
    for (const [i, row] of logs.entries()) {
      const distance = i - center;
      if (!Number.isFinite(row.loss) || Math.abs(distance) >= bandwidth) continue;
      const w = (1 - (distance / bandwidth) ** 2) ** 2;
      weight += w;
      x += w * distance;
      y += w * row.loss;
      xx += w * distance * distance;
      xy += w * distance * row.loss;
    }
    return xx ? (xx * y - x * xy) / (weight * xx - x * x) : logs[center].loss;
  }

  test("matches direct biweight regression through window shifts and rebases", () => {
    const logs = Array.from({ length: 313 }, (_, step) =>
      step % 7 === 0 ? {} : { loss: Math.sin(step / 3) + Math.exp(-step / 40) },
    );
    for (const factor of [1, 2, 3, 10, 41, 42, 99, 100]) {
      const rows = smooth(logs, factor);
      for (const [i, row] of rows.entries()) {
        if (logs[i].loss == null) expect(row.loss).toBeUndefined();
        else expect(row.loss).toBeCloseTo(directBiweight(logs, i, factor), 10);
      }
    }
  });

  test("bounds metric reads independently of window width", () => {
    for (const factor of [1, 10, 100]) {
      let reads = 0;
      const rows = Array.from({ length: 1000 }, (_, i) => ({
        get loss() {
          reads++;
          return i;
        },
      }));
      const result = applySmoothing([{ rows, yCols: ["loss"] }], factor);
      expect(result.at(-1).loss).toBe(999);
      expect(reads).toBeLessThanOrEqual(6 * rows.length);
    }
  });

  test("reuses transformed originals without accumulating smoothing", () => {
    const logs = [1, 100, 1].map((loss) => ({ loss }));
    const run = prepareRunData(logs, "run", "step", false, true);
    const first = applySmoothing([run], 1);
    const second = applySmoothing([run], 2);
    expect(second[1]).toBe(first[1]);
    expect(first[1].loss).toBe(2);
    expect(first[4].loss).toBeCloseTo(162 / 131);
    expect(second[4].loss).toBeCloseTo(16 / 17);
    expect(applySmoothing([run], 0)).toEqual(run.rows);
    expect(logs[1].loss).toBe(100);
  });

  test("preserves linear trends at every smoothing setting", () => {
    const logs = Array.from({ length: 60 }, (_, step) => ({
      step, epoch: step + 1, loss: 60 - step, constant: 42,
    }));
    for (let factor = 1; factor <= 100; factor++) {
      const rows = smooth(logs, factor);
      expect(rows.map(({ step, epoch, loss, constant }) => ({
        step, epoch, loss, constant,
      }))).toEqual(logs);
    }
  });

  test("weights interior points by the squared quadratic kernel", () => {
    const logs = [0, 0, 1, 0, 0].map((loss) => ({ loss }));
    expect(smooth(logs, 4)[2].loss).toBeCloseTo(81 / (81 + 2 * 64 + 2 * 25));
  });

  test("does not clamp endpoint fits to the observed range", () => {
    const logs = [1, 1, 1, 1, 1, 1, 10, 2, 1].map((loss) => ({ loss }));
    expect(smooth(logs, 4).at(-1).loss).toBeLessThan(1);
    expect(smooth(logs.reverse(), 4)[0].loss).toBeLessThan(1);
  });

  test("handles short runs and isolated observations", () => {
    expect(smooth([{ a: 3 }], 10)[0].a).toBe(3);
    expect(smooth([{ a: 3 }, { a: 5 }], 10).map((r) => r.a)).toEqual([3, 5]);
    const rows = smooth([{ a: 1 }, {}, { a: NaN }, { a: 4 }, { a: 5 }], 4);
    expect(rows.map((r) => r.a)).toEqual([1, undefined, NaN, 4, 5]);
  });

  test("keeps small trends stable late in a long run", () => {
    const logs = Array.from({ length: 20000 }, (_, step) => ({
      loss: (20000 - step) * 1e-9,
    }));
    expect(smooth(logs, 10).at(-1).loss).toBeCloseTo(1e-9, 18);
  });

  test("does not fabricate values for rows that did not log the metric", () => {
    const logs = [
      { step: 0, "train/loss": 1.0 },
      { step: 0, "train/loss": 1.1 },
      { step: 0, "train/loss": 0.9 },
      { step: 0, epoch: 0, "train/avg_loss": 1.0 },
      { step: 1, "train/loss": 0.8 },
      { step: 1, "train/loss": 0.7 },
      { step: 1, "train/loss": 0.75 },
      { step: 1, epoch: 1, "train/avg_loss": 0.75 },
    ];

    const { rows } = processRunData(logs, "run-1", 10, "step", false, false);

    const epochSmoothed = rows.filter(
      (r) => r.data_type === "smoothed" && r.epoch != null,
    );
    expect(epochSmoothed.length).toBe(2);
    expect(epochSmoothed.map((r) => r.step).sort()).toEqual([0, 1]);
  });

  test("computeMetricPlotData returns one point per logged epoch", () => {
    const logs = [
      { step: 0, "train/loss": 1.0 },
      { step: 0, "train/loss": 1.1 },
      { step: 0, epoch: 0 },
      { step: 1, "train/loss": 0.8 },
      { step: 1, "train/loss": 0.7 },
      { step: 1, epoch: 1 },
      { step: 2, "train/loss": 0.6 },
      { step: 2, epoch: 2 },
    ];
    const { rows } = processRunData(logs, "run-1", 10, "step", false, false);
    const { data } = computeMetricPlotData(rows, "step", "epoch", null);
    const originals = data.filter((r) => r.data_type === "original");
    const smoothed = data.filter((r) => r.data_type === "smoothed");
    expect(originals.length).toBe(3);
    expect(smoothed.length).toBe(3);
  });

  test("dense metrics are still smoothed across all rows", () => {
    const logs = [
      { step: 0, loss: 1.0 },
      { step: 1, loss: 0.9 },
      { step: 2, loss: 0.8 },
      { step: 3, loss: 0.7 },
      { step: 4, loss: 0.6 },
    ];
    const { rows } = processRunData(logs, "run-1", 3, "step", false, false);
    const smoothed = rows.filter((r) => r.data_type === "smoothed");
    expect(smoothed.length).toBe(5);
    expect(smoothed.every((r) => typeof r.loss === "number")).toBe(true);
  });

  test("falls back to step when a requested custom x-axis is unavailable", () => {
    const logs = [
      { step: 0, loss: 1.0 },
      { step: 1, loss: 0.9 },
    ];

    const result = processRunData(
      logs,
      "run-1",
      0,
      "missing_axis",
      false,
      false,
    );

    expect(result.xColumn).toBe("step");
  });

  test("keeps downsampled bins stable as points are appended", () => {
    let previousSteps;
    for (let length = 500; length <= 504; length += 1) {
      const rows = Array.from({ length }, (_, step) => ({
        step,
        value: step,
        series_key: "run-1",
      }));
      const result = downsample(
        rows,
        "step",
        "value",
        "series_key",
        null,
      );
      const steps = new Set(result.data.map((row) => row.step));

      if (previousSteps) {
        const changed = [
          ...[...steps].filter((step) => !previousSteps.has(step)),
          ...[...previousSteps].filter((step) => !steps.has(step)),
        ];
        expect(changed.length).toBeLessThanOrEqual(2);
      }
      previousSteps = steps;
    }
  });
});

describe("processRunData log-scale time axis", () => {
  test("keeps zero and subsecond elapsed times in order", () => {
    const start = Date.UTC(2026, 0, 1);
    const logs = [0, 50, 100, 500, 1000, 10000].map((ms) => ({
      timestamp: new Date(start + ms).toISOString(),
      "cpu/utilization": 1,
    }));

    const { rows, xColumn } = processRunData(logs, "run-1", 0, "time", true, false);

    expect(xColumn).toBe("time");
    const times = rows.map((r) => r.time);
    expect(times[0]).toBe(0);
    for (let i = 1; i < times.length; i++) {
      expect(times[i]).toBeGreaterThan(times[i - 1]);
    }
    expect(times[4]).toBeCloseTo(Math.log10(2));
  });
});
