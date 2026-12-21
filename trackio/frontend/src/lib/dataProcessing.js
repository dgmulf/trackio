const RESERVED_KEYS = [
  "project",
  "run",
  "timestamp",
  "step",
  "time",
  "metrics",
];

export function processRunData(
  logs,
  run,
  smoothingGranularity,
  xAxis,
  logScaleX,
  logScaleY,
) {
  const prepared = prepareRunData(logs, run, xAxis, logScaleX, logScaleY);
  if (!prepared) return null;
  return {
    rows: applySmoothing([prepared], smoothingGranularity),
    xColumn: prepared.xColumn,
  };
}

export function prepareRunData(logs, run, xAxis, logScaleX, logScaleY) {
  if (!logs || logs.length === 0) return null;

  const rows = logs.map((row) => ({ ...row }));

  if (!Object.hasOwn(rows[0], "step")) {
    rows.forEach((r, i) => (r.step = i));
  }

  let xColumn = "step";
  if (xAxis === "time" && Object.hasOwn(rows[0], "timestamp")) {
    const firstTs = new Date(rows[0].timestamp).getTime();
    rows.forEach((r) => {
      r.time = (new Date(r.timestamp).getTime() - firstTs) / 1000;
    });
    xColumn = "time";
  } else if (
    xAxis !== "step" &&
    rows.some((r) => typeof r[xAxis] === "number" && isFinite(r[xAxis]))
  ) {
    xColumn = xAxis;
  }

  if (logScaleX) {
    rows.forEach((r) => {
      if (r[xColumn] != null) {
        const v = r[xColumn];
        if (xColumn === "time") {
          r[xColumn] = Math.log10(Math.max(v, 0) + 1);
        } else {
          r[xColumn] = v <= 0 ? Math.log10(Math.max(v, 0) + 1) : Math.log10(v);
        }
      }
    });
  }

  const numericCols = getNumericColumns(rows);
  const yCols = numericCols.filter(
    (c) => !RESERVED_KEYS.includes(c) && c !== xColumn,
  );

  if (logScaleY) {
    rows.forEach((r) => {
      yCols.forEach((col) => {
        if (r[col] != null && typeof r[col] === "number") {
          const v = r[col];
          r[col] = v <= 0 ? Math.log10(Math.max(v, 0) + 1) : Math.log10(v);
        }
      });
    });
  }

  const runId = typeof run === "string" ? run : (run?.id ?? run?.name);
  const runName = typeof run === "string" ? run : (run?.name ?? run?.id);

  for (const row of rows) {
    row.run = runName;
    row.run_id = runId;
    row.series_key = runId;
    row.data_type = "original";
  }
  return { rows, xColumn, yCols };
}

export function applySmoothing(runs, factor) {
  const result = [];
  for (const { rows, yCols } of runs) {
    for (const row of rows) result.push(row);
    if (factor > 0) {
      for (const row of smoothData(rows, yCols, factor)) result.push(row);
    }
  }
  return result;
}

function smoothData(rows, cols, factor) {
  const radius = Math.ceil(factor / 2);
  const edgeWeight = 1 + factor / 2 - radius;
  const result = rows.map((row) => ({ ...row, data_type: "smoothed" }));

  for (const col of cols) {
    let origin = 0;
    let weightSum, sumX, sumY, sumXX, sumXY;

    const minima = [];
    const maxima = [];
    let minHead, maxHead;

    function update(index, weight, adjustOnly = false) {
      if (index < 0 || index >= rows.length) return;
      const y = rows[index][col];
      if (!Number.isFinite(y)) return;
      if (!adjustOnly && weight > 0) {
        while (minima.length > minHead && minima.at(-1) > y) minima.pop();
        while (maxima.length > maxHead && maxima.at(-1) < y) maxima.pop();
        minima.push(y);
        maxima.push(y);
      } else if (!adjustOnly) {
        if (minima[minHead] === y) minHead++;
        if (maxima[maxHead] === y) maxHead++;
      }

      const x = index - origin;
      weightSum += weight;
      sumX += weight * x;
      sumY += weight * y;
      sumXX += weight * x * x;
      sumXY += weight * x * y;
    }

    const rebaseInterval = 2 * radius + 1;
    for (let i = 0; i < rows.length; i++) {
      if (i % rebaseInterval === 0) {
        origin = i;
        minima.length = maxima.length = minHead = maxHead = 0;
        weightSum = sumX = sumY = sumXX = sumXY = 0;
        const end = Math.min(rows.length, i + radius + 1);
        for (let j = Math.max(0, i - radius); j < end; j++) {
          update(j, Math.abs(j - i) === radius ? edgeWeight : 1);
        }
      } else {
        update(i - radius - 1, -edgeWeight);
        if (edgeWeight < 1) {
          update(i - radius, edgeWeight - 1, true);
          update(i + radius - 1, 1 - edgeWeight, true);
        }
        update(i + radius, edgeWeight);
      }

      if (!Number.isFinite(rows[i][col]) || weightSum <= 1) continue;
      const offset = weightSum * (i - origin) - sumX;
      const variance = weightSum * sumXX - sumX * sumX;
      const slope = (weightSum * sumXY - sumX * sumY) / variance;
      const estimate = (sumY + slope * offset) / weightSum;
      result[i][col] = Math.max(minima[minHead], Math.min(maxima[maxHead], estimate));
    }
  }

  return result;
}

export function getNumericColumns(rows) {
  if (!rows || rows.length === 0) return [];
  const cols = new Set();
  rows.forEach((row) => {
    Object.keys(row).forEach((key) => {
      if (typeof row[key] === "number" && isFinite(row[key])) {
        cols.add(key);
      }
    });
  });
  return Array.from(cols);
}

export function getMetricColumns(rows) {
  return getNumericColumns(rows).filter((c) => !RESERVED_KEYS.includes(c));
}

export function computeMetricPlotData(masterData, xColumn, metric, xLim) {
  let relevant = masterData.filter(
    (r) => r[metric] != null && r[metric] !== undefined,
  );
  if (xLim) {
    const groups = new Map();
    for (const r of relevant) {
        const key = `${r.series_key || r.run || ""}\0${r.data_type || "original"}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    const filtered = [];
    for (const [, rows] of groups) {
      rows.sort((a, b) => a[xColumn] - b[xColumn]);
      let lo = 0;
      let hi = rows.length - 1;
      while (lo < rows.length && rows[lo][xColumn] < xLim[0]) lo++;
      while (hi >= 0 && rows[hi][xColumn] > xLim[1]) hi--;
      lo = Math.max(0, lo - 1);
      hi = Math.min(rows.length - 1, hi + 1);
      filtered.push(...rows.slice(lo, hi + 1));
    }
    relevant = filtered;
  }
  const originals = relevant.filter(
    (r) => r.data_type === "original" || !r.data_type,
  );
  let yExtent = undefined;
  if (originals.length > 0) {
    let yMin = Infinity;
    let yMax = -Infinity;
    for (const r of originals) {
      const v = r[metric];
      if (v != null) {
        if (v < yMin) yMin = v;
        if (v > yMax) yMax = v;
      }
    }
    if (yMin !== Infinity) yExtent = [yMin, yMax];
  }
  return {
    data: downsample(relevant, xColumn, metric, "series_key", xLim, [
      "run",
      "series_key",
    ]).data,
    yExtent,
  };
}

function downsampleImpl(data, x, y, colorField, xLim, extraFields = []) {
  const columns = [x, y];
  if (colorField && Object.hasOwn(data[0], colorField)) {
    columns.push(colorField);
  }
  columns.push(...extraFields);

  let filtered = data.map((r) => {
    const out = {};
    [...new Set(columns)].forEach((c) => (out[c] = r[c]));
    if (r.data_type) out.data_type = r.data_type;
    if (r.run) out.run = r.run;
    return out;
  });

  const dataXMin = Math.min(...filtered.map((r) => r[x]).filter((v) => v != null));
  const dataXMax = Math.max(...filtered.map((r) => r[x]).filter((v) => v != null));

  let updatedXLim = xLim;
  if (xLim) {
    const [xMin, xMax] = [xLim[0] ?? dataXMin, xLim[1] ?? dataXMax];
    updatedXLim = [xMin, xMax];
  }

  const groups = {};
  if (colorField) {
    filtered.forEach((r) => {
      const key = r[colorField] || "__default";
      if (!groups[key]) groups[key] = [];
      groups[key].push(r);
    });
  } else {
    groups["__default"] = filtered;
  }

  const result = [];
  const nBins = 100;

  Object.values(groups).forEach((groupData) => {
    groupData.sort((a, b) => (a[x] || 0) - (b[x] || 0));

    if (groupData.length < 500) {
      result.push(...groupData);
      return;
    }

    const gXMin = updatedXLim ? updatedXLim[0] : dataXMin;
    const gXMax = updatedXLim ? updatedXLim[1] : dataXMax;

    if (gXMin === gXMax) {
      result.push(...groupData);
      return;
    }

    const targetBinSize = (gXMax - gXMin) / nBins;
    const binSize = 2 ** Math.ceil(Math.log2(targetBinSize));
    if (!Number.isFinite(binSize) || binSize <= 0) {
      result.push(...groupData);
      return;
    }
    const bins = new Map();

    groupData.forEach((r) => {
      const val = r[x];
      if (val == null) return;
      const binIdx = Math.min(
        Math.floor((val - gXMin) / binSize),
        nBins - 1,
      );
      if (!bins.has(binIdx)) bins.set(binIdx, []);
      bins.get(binIdx).push(r);
    });

    bins.forEach((binData) => {
      if (binData.length === 0) return;
      let minRow = binData[0];
      let maxRow = binData[0];
      binData.forEach((r) => {
        if (r[y] < minRow[y]) minRow = r;
        if (r[y] > maxRow[y]) maxRow = r;
      });
      result.push(minRow);
      if (minRow !== maxRow) result.push(maxRow);
    });
  });

  result.sort((a, b) => (a[x] || 0) - (b[x] || 0));
  return { data: result, xLim: updatedXLim };
}

export function downsample(data, x, y, colorField, xLim, extraFields = []) {
  if (!data || data.length === 0) return { data, xLim };

  const splitByDataType =
    data.some((r) => r.data_type) &&
    colorField &&
    data[0] &&
    Object.hasOwn(data[0], colorField);

  if (splitByDataType) {
    const chunks = new Map();
    for (const r of data) {
      const key = `${r[colorField] ?? "__default"}\0${r.data_type ?? "original"}`;
      if (!chunks.has(key)) chunks.set(key, []);
      chunks.get(key).push(r);
    }
    const merged = [];
    let mergedXLim = xLim;
    for (const chunk of chunks.values()) {
      const out = downsampleImpl(chunk, x, y, colorField, xLim, extraFields);
      merged.push(...out.data);
      mergedXLim = out.xLim;
    }
    merged.sort((a, b) => (a[x] || 0) - (b[x] || 0));
    return { data: merged, xLim: mergedXLim };
  }

  return downsampleImpl(data, x, y, colorField, xLim, extraFields);
}

export function groupMetricsByPrefix(metrics, plotOrder = []) {
  const noPrefix = [];
  const withPrefix = {};

  metrics.forEach((m) => {
    if (m.includes("/")) {
      const parts = m.split("/");
      const prefix = parts[0];
      if (!withPrefix[prefix]) withPrefix[prefix] = { direct: [], subgroups: {} };
      if (parts.length === 2) {
        withPrefix[prefix].direct.push(m);
      } else {
        const sub = parts[1];
        if (!withPrefix[prefix].subgroups[sub])
          withPrefix[prefix].subgroups[sub] = [];
        withPrefix[prefix].subgroups[sub].push(m);
      }
    } else {
      noPrefix.push(m);
    }
  });

  function sortMetrics(items) {
    if (!plotOrder || plotOrder.length === 0) return items.sort();
    const ordered = [];
    const remaining = [...items];
    for (const pattern of plotOrder) {
      for (let i = remaining.length - 1; i >= 0; i--) {
        if (matchesPattern(remaining[i], pattern)) {
          ordered.push(remaining[i]);
          remaining.splice(i, 1);
        }
      }
    }
    remaining.sort();
    return [...ordered, ...remaining];
  }

  function matchesPattern(metric, pattern) {
    if (pattern === metric) return true;
    if (pattern.endsWith("/*") && metric.startsWith(pattern.slice(0, -1))) return true;
    if (pattern.includes("*")) {
      const re = new RegExp("^" + pattern.replace(/\*/g, ".*") + "$");
      return re.test(metric);
    }
    return false;
  }

  function getGroupPriority(groupName) {
    if (!plotOrder || plotOrder.length === 0) return Infinity;
    for (let i = 0; i < plotOrder.length; i++) {
      const patternGroup = plotOrder[i].includes("/") ? plotOrder[i].split("/")[0] : "charts";
      if (patternGroup === groupName) return i;
    }
    return Infinity;
  }

  const groups = {};
  if (noPrefix.length > 0) {
    groups["charts"] = { direct: sortMetrics(noPrefix), subgroups: {} };
  }

  const prefixKeys = Object.keys(withPrefix);
  prefixKeys.sort((a, b) => {
    const pa = getGroupPriority(a);
    const pb = getGroupPriority(b);
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });

  prefixKeys.forEach((prefix) => {
    const g = withPrefix[prefix];
    g.direct = sortMetrics(g.direct);
    Object.keys(g.subgroups).forEach((s) => {
      g.subgroups[s] = sortMetrics(g.subgroups[s]);
    });
    groups[prefix] = g;
  });

  if ("charts" in groups) {
    const chartsPriority = getGroupPriority("charts");
    if (chartsPriority < Infinity) {
      const entries = Object.entries(groups);
      entries.sort(([a], [b]) => {
        const pa = a === "charts" ? chartsPriority : getGroupPriority(a);
        const pb = b === "charts" ? chartsPriority : getGroupPriority(b);
        if (pa !== pb) return pa - pb;
        return a.localeCompare(b);
      });
      const sorted = {};
      entries.forEach(([k, v]) => { sorted[k] = v; });
      return sorted;
    }
  }

  return groups;
}

export function buildColorSpecKey(data, colorField, colorMap) {
  if (!colorField || !data || data.length === 0) return "";
  const seen = new Set();
  const parts = [];
  for (const d of data) {
    const name = d[colorField];
    if (name && !seen.has(name)) {
      seen.add(name);
      parts.push(`${name}:${colorMap[name] ?? "#999"}`);
    }
  }
  parts.sort();
  return parts.join("|");
}

function logMarker(log) {
  if (!log) return null;
  const step = typeof log.step === "number" ? log.step : null;
  const ts = log.timestamp ?? null;
  return { step, ts };
}

// Returns true when the freshly fetched `next` log array carries data the
// cached `prev` array doesn't. We can't use `next.length !== prev.length`
// because the backend caps each response at ~1500 points — once a run
// crosses that threshold, length stops changing and realtime charts freeze.
// Instead compare the last (step, timestamp) pair, which advances with every
// new log even when the returned slice is truncated.
export function logsHaveNewData(prev, next) {
  if (!prev || !next) return Boolean(next);
  if (next.length !== prev.length) return true;
  if (next.length === 0) return false;
  const a = logMarker(prev[prev.length - 1]);
  const b = logMarker(next[next.length - 1]);
  if (!a || !b) return true;
  return a.step !== b.step || a.ts !== b.ts;
}

export function filterMetricsByRegex(metrics, pattern) {
  if (!pattern || !pattern.trim()) return metrics;
  try {
    const re = new RegExp(pattern, "i");
    return metrics.filter((m) => re.test(m));
  } catch {
    return metrics.filter((m) => m.toLowerCase().includes(pattern.toLowerCase()));
  }
}
