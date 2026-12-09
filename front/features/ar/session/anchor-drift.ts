import type { XrPoint } from '../xr-check/xr-check-logic.ts';

/**
 * How the device's floor space moved since the anchors were created, as a rigid
 * transform on the floor: raw = rotate(stable, rotationRadians) + (dx, dy, dz).
 * Rotation follows x' = x·cos − z·sin, z' = x·sin + z·cos. Scale is never touched.
 */
export type Drift = Readonly<{ dx: number; dy: number; dz: number; rotationRadians: number }>;

export const NO_DRIFT: Drift = { dx: 0, dy: 0, dz: 0, rotationRadians: 0 };

export type AnchorPair = Readonly<{
  /** Where the anchor was first seen, in the stable frame. */
  base: XrPoint;
  /** Where the device reports it now, in the raw floor space. */
  current: XrPoint;
}>;

/** Anchors closer together than this cannot tell a rotation from position noise. */
export const MIN_ROTATION_SPREAD_METERS = 1;

function rotate(x: number, z: number, radians: number): { x: number; z: number } {
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return { x: x * cos - z * sin, z: x * sin + z * cos };
}

/**
 * Least-squares rigid fit of the anchors' first positions to their current ones.
 * One anchor, or anchors bunched together, give translation only: the yaw comes
 * from the spread between anchor positions, never from one anchor's own
 * orientation, whose noise would be amplified by the distance to the content.
 */
export function fitDrift(pairs: readonly AnchorPair[], minSpreadMeters = MIN_ROTATION_SPREAD_METERS): Drift {
  const n = pairs.length;
  if (n === 0) return NO_DRIFT;
  let bx = 0; let bz = 0; let cx = 0; let cz = 0; let dy = 0;
  for (const { base, current } of pairs) {
    bx += base.x / n; bz += base.z / n; cx += current.x / n; cz += current.z / n;
    dy += (current.y - base.y) / n;
  }

  let rotationRadians = 0;
  let spread = 0;
  let cross = 0;
  let dot = 0;
  for (const { base, current } of pairs) {
    const ux = base.x - bx; const uz = base.z - bz;
    const vx = current.x - cx; const vz = current.z - cz;
    spread = Math.max(spread, Math.hypot(ux, uz));
    cross += ux * vz - uz * vx;
    dot += ux * vx + uz * vz;
  }
  if (n >= 2 && spread * 2 >= minSpreadMeters && (cross !== 0 || dot !== 0)) rotationRadians = Math.atan2(cross, dot);

  const turned = rotate(bx, bz, rotationRadians);
  return { dx: cx - turned.x, dy, dz: cz - turned.z, rotationRadians };
}

/** Raw floor-space point to the stable frame the work is stored in. */
export function toStable(drift: Drift, point: XrPoint): XrPoint {
  const p = rotate(point.x - drift.dx, point.z - drift.dz, -drift.rotationRadians);
  return { x: p.x, y: point.y - drift.dy, z: p.z };
}

/** Stable-frame point to where the device sees it now. */
export function toRaw(drift: Drift, point: XrPoint): XrPoint {
  const p = rotate(point.x, point.z, drift.rotationRadians);
  return { x: p.x + drift.dx, y: point.y + drift.dy, z: p.z + drift.dz };
}

/** An anchor that sits farther than this from where the others put it has moved on its own. */
export const ANCHOR_OUTLIER_METERS = 0.1;

function horizontalGap(a: XrPoint, b: XrPoint): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/**
 * `fitDrift` that does not trust any single anchor. A device may move one anchor
 * by itself (it was attached to a plane that got refined or merged, or it was
 * made in a region the device had just started to map); that anchor then
 * disagrees with the rest and is left out.
 *
 * Rotation needs three or more anchors that agree. With two, a sideways slide of
 * one of them keeps their distance and would read as a turn of the whole floor,
 * swinging the work marked next to the other one. So two anchors give a
 * translation only, and only when both moved the same way; when they did not,
 * there is no way to tell which one moved and the result is null, so the caller
 * keeps what it had.
 */
export function robustFitDrift(pairs: readonly AnchorPair[], outlierMeters = ANCHOR_OUTLIER_METERS, minSpreadMeters = MIN_ROTATION_SPREAD_METERS): Drift | null {
  const inliers = [...pairs];
  for (;;) {
    const drift = fitDrift(inliers, inliers.length >= 3 ? minSpreadMeters : Number.POSITIVE_INFINITY);
    // Two anchors split their disagreement evenly: each residual is half of it.
    const limit = inliers.length === 2 ? outlierMeters / 2 : outlierMeters;
    let worst = -1;
    let worstGap = 0;
    inliers.forEach((pair, index) => {
      const gap = horizontalGap(toRaw(drift, pair.base), pair.current);
      if (gap > worstGap) { worst = index; worstGap = gap; }
    });
    if (worstGap <= limit) return drift;
    if (inliers.length <= 2) return null;
    inliers.splice(worst, 1);
  }
}

function wrapRadians(radians: number): number {
  return Math.atan2(Math.sin(radians), Math.cos(radians));
}

/** How far apart two drifts are: floor translation and turn. */
export function driftGap(a: Drift, b: Drift): Readonly<{ meters: number; radians: number }> {
  return { meters: Math.hypot(b.dx - a.dx, b.dy - a.dy, b.dz - a.dz), radians: Math.abs(wrapRadians(b.rotationRadians - a.rotationRadians)) };
}

/**
 * Moves `from` toward `to`, at most `maxMeters` and `maxRadians` in this step, so a
 * correction glides instead of snapping the marked work across the floor.
 */
export function stepDrift(from: Drift, to: Drift, maxMeters: number, maxRadians: number): Drift {
  const ddx = to.dx - from.dx; const ddy = to.dy - from.dy; const ddz = to.dz - from.dz;
  const length = Math.hypot(ddx, ddy, ddz);
  const scale = length > maxMeters && length > 0 ? maxMeters / length : 1;
  const turn = wrapRadians(to.rotationRadians - from.rotationRadians);
  const clampedTurn = Math.max(-maxRadians, Math.min(maxRadians, turn));
  return {
    dx: from.dx + ddx * scale,
    dy: from.dy + ddy * scale,
    dz: from.dz + ddz * scale,
    rotationRadians: from.rotationRadians + clampedTurn,
  };
}
