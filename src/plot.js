// Rolling motion plot on a <canvas> (vanilla 2D context, no dependencies).

export const PLOT_COLORS = { x: "#e57373", y: "#81c784", z: "#64b5f6" };

/** Nice symmetric range (in g) that keeps every sample of the window visible. */
export function computePlotRange(samples, { minRange = 0.05 } = {}) {
  let maxAbs = minRange;
  for (const s of samples) {
    maxAbs = Math.max(maxAbs, Math.abs(s.x) / 1024, Math.abs(s.y) / 1024, Math.abs(s.z) / 1024);
  }
  if (!Number.isFinite(maxAbs) || maxAbs <= 0) maxAbs = minRange;
  const magnitude = 10 ** Math.floor(Math.log10(maxAbs));
  const normalized = maxAbs / magnitude;
  const nice = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  return nice * magnitude;
}

/**
 * Draw the last maxPoints motion samples on the canvas.
 * Returns { range, points } or null when no 2D context is available.
 */
export function drawMotionPlot(canvas, samples, { maxPoints = 300 } = {}) {
  if (!canvas || typeof canvas.getContext !== "function") return null;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const dpr = globalThis.devicePixelRatio || 1;
  const cssWidth = canvas.clientWidth || 600;
  const cssHeight = canvas.clientHeight || 160;
  const pixelWidth = Math.max(1, Math.round(cssWidth * dpr));
  const pixelHeight = Math.max(1, Math.round(cssHeight * dpr));
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssWidth, cssHeight);

  const points = samples.slice(-maxPoints);
  const range = computePlotRange(points);
  const mid = cssHeight / 2;
  const scale = (cssHeight / 2) / range;

  // baseline
  ctx.strokeStyle = "rgba(128,128,128,0.35)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, mid);
  ctx.lineTo(cssWidth, mid);
  ctx.stroke();

  if (points.length < 2) return { range, points: points.length };

  const stepX = cssWidth / (maxPoints - 1);
  const startX = cssWidth - stepX * (points.length - 1);
  const drawLine = (key, color) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    points.forEach((s, i) => {
      const x = startX + i * stepX;
      const y = mid - (s[key] / 1024) * scale;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  };
  drawLine("x", PLOT_COLORS.x);
  drawLine("y", PLOT_COLORS.y);
  drawLine("z", PLOT_COLORS.z);
  return { range, points: points.length };
}
