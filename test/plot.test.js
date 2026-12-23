import test from "node:test";
import assert from "node:assert/strict";
import { computePlotRange, drawMotionPlot, PLOT_COLORS } from "../src/plot.js";

test("computePlotRange picks a nice symmetric range that covers the samples", () => {
  const range = computePlotRange([
    { x: 1024, y: 0, z: 0 },
    { x: 0, y: -2048, z: 0 },
  ]);
  assert.equal(range, 2);
  assert.equal(computePlotRange([]), 0.05);
  assert.equal(computePlotRange([{ x: 0, y: 0, z: 0 }]), 0.05);
  assert.equal(computePlotRange([{ x: 10240, y: 0, z: 0 }]), 10);
});

test("drawMotionPlot returns null without a 2D context", () => {
  const canvas = { getContext: () => null };
  assert.equal(drawMotionPlot(canvas, []), null);
  assert.equal(drawMotionPlot(null, []), null);
});

function fakeCanvas() {
  const calls = [];
  const ctx = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "setTransform" || prop === "clearRect" || prop === "beginPath") {
          return (...args) => calls.push([prop, ...args]);
        }
        if (prop === "moveTo" || prop === "lineTo" || prop === "stroke") {
          return (...args) => calls.push([prop, ...args]);
        }
        if (prop === "strokeStyle" || prop === "lineWidth") return undefined;
        return undefined;
      },
      set() {
        return true;
      },
    },
  );
  const canvas = {
    clientWidth: 600,
    clientHeight: 160,
    width: 0,
    height: 0,
    getContext: () => ctx,
    calls,
  };
  return canvas;
}

test("drawMotionPlot draws all three axes and returns range and point count", () => {
  const canvas = fakeCanvas();
  const samples = Array.from({ length: 5 }, (_, i) => ({ x: 100 * i, y: -50 * i, z: 0 }));
  const res = drawMotionPlot(canvas, samples);
  assert.equal(res.points, 5);
  assert.ok(res.range >= 0.05);
  assert.ok(canvas.calls.some((c) => c[0] === "stroke"));
  assert.equal(Object.keys(PLOT_COLORS).length, 3);
});

test("drawMotionPlot with fewer than two points draws only the baseline", () => {
  const canvas = fakeCanvas();
  const res = drawMotionPlot(canvas, [{ x: 1, y: 2, z: 3 }]);
  assert.equal(res.points, 1);
  assert.equal(canvas.calls.filter((c) => c[0] === "stroke").length, 1);
});
