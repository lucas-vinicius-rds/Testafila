import type * as THREE from 'three';
import { horizontalHitPoint, type XrPoint } from '../xr-check/xr-check-logic.ts';
import { driftGap, NO_DRIFT, robustFitDrift, stepDrift, toRaw, toStable, type AnchorPair, type Drift } from './anchor-drift.ts';
import { createFloorGuidance, type XrFloorHint } from './floor-guidance.ts';
import type { HitStabilizer, XrRay } from './hit-stabilizer.ts';

export type XrTracking = 'inactive' | 'searching' | 'surface' | 'lost' | 'hidden';

export type XrSessionRuntime = Readonly<{
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.Camera;
  reticle: THREE.Object3D;
  /**
   * Parent of everything placed on the floor. With `anchors`, the controller moves
   * it to follow the device's map corrections; the reticle stays outside it.
   */
  worldRoot?: THREE.Object3D;
  /** Feedback on the reticle: 0..1 while the aim settles, `stable` once it can be marked. */
  setAim?: (progress: number, stable: boolean) => void;
}>;

/**
 * The start sequence is the same for every variant. They differ only where the
 * two original routes differed, and each route keeps its own behavior:
 *
 * - `project` (/projects/:id/ar): hidden frames skip rendering, session
 *   listeners stay attached, and a missing viewer pose is the only lost state.
 * - `check` (/xr-check): hidden frames still render, listeners are removed on
 *   finish, and the XR camera matrix must also be finite to count as tracked.
 */
export type XrSessionVariant = 'project' | 'check';

export type XrSessionOptions = Readonly<{
  getXr: () => Pick<XRSystem, 'requestSession'> | undefined;
  getRuntime: () => XrSessionRuntime | null;
  getOverlayRoot: () => Element | null;
  variant?: XrSessionVariant;
  /** Ends the session and rejects with DomOverlayUnavailableError when not negotiated. */
  requireDomOverlay?: boolean;
  onTrackingChange: (tracking: XrTracking) => void;
  /** Runs once the session is live, right before the render loop starts. */
  onActive?: () => void;
  /** Runs on every session finish, before `session.end()` when one is requested. */
  onFinished?: () => void;
  onSelect: () => void;
  /** Runs per frame with the point under the reticle: mutate objects or refs here, never React state. */
  onFrame?: (hit: XrPoint | null) => void;
  /**
   * Optional filter for the raw hit-test. With it, the reticle follows the smoothed
   * point and tracking reaches `surface` (and `currentHit` returns a point) only once
   * the point holds still on the locked floor.
   */
  stabilizer?: HitStabilizer;
  /**
   * Asks for the optional `anchors` feature. Where the device grants it, anchors
   * are dropped on stable floor points and the points reported by `currentHit`
   * and `onFrame` are expressed in a frame that follows the device's map
   * corrections, so marked work stays on the same physical spot. `worldRoot`
   * is kept in step. Without the feature nothing changes.
   */
  anchors?: boolean;
  /**
   * Asks for the optional `plane-detection` feature and feeds the stabilizer the
   * height of the lowest large horizontal plane, so a table is not taken for floor.
   */
  planes?: boolean;
  /** Needs `stabilizer`. Reports what to tell the user about finding the floor. */
  onFloorHintChange?: (hint: XrFloorHint) => void;
  /** Reports whether a `placeWhenStable` request is waiting for the aim to settle. */
  onPendingPlaceChange?: (pending: boolean) => void;
  /**
   * Points given to `anchorPoint` whose anchor the device moved, in the same
   * frame `currentHit` uses. Only the points that moved are reported.
   */
  onAnchoredPointsMoved?: (moved: ReadonlyMap<string, XrPoint>) => void;
}>;

export type XrSessionController = Readonly<{
  /**
   * Must be called synchronously from the click handler: `requestSession` is
   * the first browser call and needs the user activation. Rejects when the
   * session cannot start, after cleaning up.
   */
  start: () => Promise<void>;
  /** Cleans up first, then asks the browser to end the session when `requestEnd`. */
  finish: (requestEnd: boolean) => Promise<void> | undefined;
  /** Asks the browser to end the session; cleanup follows from the `end` event. */
  stop: () => Promise<void> | undefined;
  isVisible: () => boolean;
  tracking: () => XrTracking;
  /** Latest floor hit, or null while tracking is lost or the session is hidden. */
  currentHit: () => XrPoint | null;
  /**
   * Places now when the aim is stable; otherwise waits up to `timeoutMs` for it to
   * settle and places then. The point is the same stable one either way, so the
   * user can tap early without losing precision. A new request replaces the old one.
   */
  placeWhenStable: (place: (hit: XrPoint) => void, timeoutMs?: number) => void;
  /**
   * Pins a marked point to its own anchor, so it follows the physical spot
   * when the device corrects its map (a turn away can shift the map by meters;
   * the anchor comes back once the device recognizes the place). A new point
   * under the same key replaces the old anchor. Needs `anchors`; does nothing
   * where the device has no free-space anchors.
   */
  anchorPoint: (key: string, point: XrPoint) => void;
}>;

const PENDING_PLACE_TIMEOUT_MS = 2500;

export class DomOverlayUnavailableError extends Error {
  constructor() {
    super('A sessão não negociou dom-overlay.');
    this.name = 'DomOverlayUnavailableError';
  }
}

const RETICLE_LIFT_METERS = 0.008;
const MAX_ANCHORS = 6;
const ANCHOR_SPACING_METERS = 2;
/**
 * One anchor cannot tell a map correction from the anchor moving by itself, so
 * the work moves only when at least this many anchors agree.
 */
const MIN_ANCHORS_TO_CORRECT = 2;
/**
 * A new anchor joins the fit only after the device has kept it within
 * ANCHOR_SETTLE_METERS for this long. Right after the user turns to a part of
 * the room the device is still mapping, a fresh anchor keeps moving.
 */
const ANCHOR_SETTLE_MS = 1500;
const ANCHOR_SETTLE_METERS = 0.02;
/**
 * Corrections smaller than this are tracking noise: following them makes the
 * marked work swim on the floor. Slow real drift still adds up past it.
 */
const DRIFT_DEADBAND_METERS = 0.02;
const DRIFT_DEADBAND_RADIANS = 0.005;
/** Fastest a correction moves the marked work, so it glides instead of jumping. */
const DRIFT_METERS_PER_SECOND = 0.25;
const DRIFT_RADIANS_PER_SECOND = 0.09;
/**
 * A correction larger than this is accepted only after it holds, within the
 * tolerance below, for DRIFT_CONFIRM_MS: a lone glitch never moves the work.
 */
const DRIFT_BIG_METERS = 0.3;
const DRIFT_BIG_RADIANS = 0.1;
const DRIFT_CONFIRM_MS = 1000;
const DRIFT_CONFIRM_TOLERANCE_METERS = 0.08;
const DRIFT_CONFIRM_TOLERANCE_RADIANS = 0.03;
/** A pinned point is reported again only after its anchor moved this much. */
const POINT_ANCHOR_MOVE_METERS = 0.02;
const FLOOR_PLANE_MIN_AREA_M2 = 1.5;
const PLANE_SCAN_EVERY_FRAMES = 15;

type PointAnchor = { anchor: XRAnchor | null; reported: XrPoint };
type TrackedAnchor = { anchor: XRAnchor; base: XrPoint | null; settling: { since: number; at: XrPoint } | null };

function polygonArea(polygon: readonly DOMPointReadOnly[]): number {
  let twice = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    twice += a.x * b.z - b.x * a.z;
  }
  return Math.abs(twice) / 2;
}

/** Height of the lowest horizontal plane large enough to be a floor, or null. */
function lowestFloorPlaneY(frame: XRFrame, space: XRReferenceSpace): number | null {
  const planes = frame.detectedPlanes;
  if (!planes) return null;
  let lowest: number | null = null;
  for (const plane of planes) {
    if (plane.orientation !== 'horizontal' || polygonArea(plane.polygon) < FLOOR_PLANE_MIN_AREA_M2) continue;
    let y: number | undefined;
    try { y = frame.getPose(plane.planeSpace, space)?.transform.position.y; } catch { continue; }
    if (y === undefined || !Number.isFinite(y)) continue;
    if (lowest === null || y < lowest) lowest = y;
  }
  return lowest;
}

/** Keeps taps on overlay controls from also firing the session `select`. */
export function preventXrSelectOn(element: Element): () => void {
  const prevent = (event: Event) => event.preventDefault();
  element.addEventListener('beforexrselect', prevent);
  return () => element.removeEventListener('beforexrselect', prevent);
}

/** Camera forward ray (-Z of the viewer pose) in the floor space. */
function viewerRay(pose: XRViewerPose): XrRay | null {
  const transform = pose.transform;
  if (!transform) return null;
  const { position: p, orientation: q } = transform;
  // Rotate (0, 0, -1) by the quaternion.
  const direction = {
    x: -2 * (q.x * q.z + q.w * q.y),
    y: -2 * (q.y * q.z - q.w * q.x),
    z: -(1 - 2 * (q.x * q.x + q.y * q.y)),
  };
  return { origin: { x: p.x, y: p.y, z: p.z }, direction };
}

export function createXrSessionController(options: XrSessionOptions): XrSessionController {
  const variant = options.variant ?? 'project';
  let activeSession: XRSession | null = null;
  let hitTestSource: XRHitTestSource | null = null;
  let floorSpace: XRReferenceSpace | null = null;
  let latestHit: XrPoint | null = null;
  let tracking: XrTracking = 'inactive';
  let removeListeners: (() => void) | null = null;
  const guidance = options.stabilizer && options.onFloorHintChange ? createFloorGuidance() : null;
  let floorHint: XrFloorHint = 'none';
  let anchors: TrackedAnchor[] = [];
  let anchorPending = false;
  let anchorsUnavailable = false;
  /** Correction in use: everything shown and stored goes through this one. */
  let drift: Drift = NO_DRIFT;
  /** Correction the anchors agree on; `drift` glides toward it. */
  let targetDrift: Drift = NO_DRIFT;
  let bigChange: { drift: Drift; since: number } | null = null;
  let lastFrameMs: number | null = null;
  let planeY: number | null = null;
  let frameCount = 0;
  let pendingPlace: { place: (hit: XrPoint) => void; until: number } | null = null;
  const pointAnchors = new Map<string, PointAnchor>();
  let pointRequests: { key: string; point: XrPoint }[] = [];

  const setPendingPlace = (next: typeof pendingPlace) => {
    const changed = Boolean(pendingPlace) !== Boolean(next);
    pendingPlace = next;
    if (changed) options.onPendingPlaceChange?.(Boolean(next));
  };

  const setFloorHint = (next: XrFloorHint) => {
    if (floorHint === next) return;
    floorHint = next;
    options.onFloorHintChange?.(next);
  };

  const applyDrift = (next: Drift) => {
    drift = next;
    const root = options.getRuntime()?.worldRoot;
    if (!root) return;
    root.position.set(next.dx, next.dy, next.dz);
    // Three turns +X toward −Z for a positive rotation.y; the drift turns it toward +Z.
    root.rotation.set(0, -next.rotationRadians, 0);
  };

  const dropAnchors = () => {
    for (const { anchor } of anchors) { try { anchor.delete(); } catch { /* already gone with the session */ } }
    for (const { anchor } of pointAnchors.values()) { try { anchor?.delete(); } catch { /* already gone with the session */ } }
    pointAnchors.clear();
    pointRequests = [];
    anchors = [];
    anchorPending = false;
    anchorsUnavailable = false;
    planeY = null;
    frameCount = 0;
    targetDrift = NO_DRIFT;
    bigChange = null;
    lastFrameMs = null;
    applyDrift(NO_DRIFT);
  };

  /** Accepts a small correction at once and a large one only once it has held still for a while. */
  const proposeDrift = (candidate: Drift, timeMs: number) => {
    const gap = driftGap(targetDrift, candidate);
    if (gap.meters < DRIFT_DEADBAND_METERS && gap.radians < DRIFT_DEADBAND_RADIANS) { bigChange = null; return; }
    if (gap.meters <= DRIFT_BIG_METERS && gap.radians <= DRIFT_BIG_RADIANS) {
      targetDrift = candidate;
      bigChange = null;
      return;
    }
    const held = bigChange && driftGap(bigChange.drift, candidate);
    if (!bigChange || !held || held.meters > DRIFT_CONFIRM_TOLERANCE_METERS || held.radians > DRIFT_CONFIRM_TOLERANCE_RADIANS) {
      bigChange = { drift: candidate, since: timeMs };
      return;
    }
    if (timeMs - bigChange.since >= DRIFT_CONFIRM_MS) {
      targetDrift = candidate;
      bigChange = null;
    }
  };

  /**
   * Refits the correction from the anchors the device still tracks and glides the
   * one in use toward it. Anchors that disagree with the rest are left out; when
   * nothing can be trusted the last correction stays.
   */
  const updateDrift = (frame: XRFrame, space: XRReferenceSpace, timeMs: number) => {
    const elapsed = lastFrameMs === null ? 0 : Math.min(Math.max(timeMs - lastFrameMs, 0), 100);
    lastFrameMs = timeMs;
    if (!anchors.length) return;
    const pairs: AnchorPair[] = [];
    for (const entry of anchors) {
      if (frame.trackedAnchors && !frame.trackedAnchors.has(entry.anchor)) { entry.settling = null; continue; }
      let pose: XRPose | undefined;
      try { pose = frame.getPose(entry.anchor.anchorSpace, space); } catch { continue; }
      if (!pose) { entry.settling = null; continue; }
      const { x, y, z } = pose.transform.position;
      if (![x, y, z].every(Number.isFinite)) continue;
      const current = { x, y, z };
      if (!entry.base) {
        // A fresh anchor must hold still first; then it joins in the frame the others define.
        const settling = entry.settling;
        if (!settling || Math.hypot(current.x - settling.at.x, current.y - settling.at.y, current.z - settling.at.z) > ANCHOR_SETTLE_METERS) {
          entry.settling = { since: timeMs, at: current };
          continue;
        }
        if (timeMs - settling.since < ANCHOR_SETTLE_MS) continue;
        entry.base = toStable(targetDrift, current);
      }
      pairs.push({ base: entry.base, current });
    }
    const candidate = pairs.length >= MIN_ANCHORS_TO_CORRECT ? robustFitDrift(pairs) : null;
    if (candidate) proposeDrift(candidate, timeMs);
    const seconds = elapsed / 1000;
    const next = stepDrift(drift, targetDrift, DRIFT_METERS_PER_SECOND * seconds, DRIFT_RADIANS_PER_SECOND * seconds);
    if (next.dx !== drift.dx || next.dy !== drift.dy || next.dz !== drift.dz || next.rotationRadians !== drift.rotationRadians) applyDrift(next);
  };

  /**
   * Anchors spread over the floor: each new one at least ANCHOR_SPACING_METERS from the rest.
   * A free-space anchor is preferred: one made from a hit result is tied to the
   * detected plane and moves whenever the device refines or merges that plane.
   */
  const maybeAnchor = (session: XRSession, frame: XRFrame, space: XRReferenceSpace, result: XRHitTestResult | null, point: XrPoint) => {
    if (!options.anchors || anchorsUnavailable || anchorPending || anchors.length >= MAX_ANCHORS) return;
    const freeSpace = typeof frame.createAnchor === 'function' && typeof XRRigidTransform === 'function';
    if (!freeSpace && !result?.createAnchor) return;
    for (const { base } of anchors) {
      if (!base) return;
      const at = toRaw(drift, base);
      if (Math.hypot(at.x - point.x, at.z - point.z) < ANCHOR_SPACING_METERS) return;
    }
    anchorPending = true;
    let created: Promise<XRAnchor> | undefined;
    try {
      created = freeSpace
        ? frame.createAnchor?.(new XRRigidTransform({ x: point.x, y: point.y, z: point.z }), space)
        : result?.createAnchor?.();
    } catch { created = undefined; }
    if (!created) { anchorPending = false; anchorsUnavailable = true; return; }
    created.then((anchor) => {
      anchorPending = false;
      if (activeSession !== session) { try { anchor.delete(); } catch { /* session gone */ } return; }
      anchors.push({ anchor, base: null, settling: null });
    }, () => {
      // Feature not granted or not supported: stop asking for this session.
      anchorPending = false;
      anchorsUnavailable = true;
    });
  };

  /** Creates the anchors asked for since the last frame: they need an XRFrame. */
  const createPointAnchors = (session: XRSession, frame: XRFrame, space: XRReferenceSpace) => {
    if (!pointRequests.length) return;
    const requests = pointRequests;
    pointRequests = [];
    if (typeof frame.createAnchor !== 'function' || typeof XRRigidTransform !== 'function') return;
    for (const { key, point } of requests) {
      try { pointAnchors.get(key)?.anchor?.delete(); } catch { /* already gone */ }
      const entry: PointAnchor = { anchor: null, reported: point };
      pointAnchors.set(key, entry);
      const raw = toRaw(drift, point);
      let created: Promise<XRAnchor> | undefined;
      try { created = frame.createAnchor(new XRRigidTransform({ x: raw.x, y: raw.y, z: raw.z }), space); } catch { created = undefined; }
      if (!created) { pointAnchors.delete(key); continue; }
      created.then((anchor) => {
        if (activeSession !== session || pointAnchors.get(key) !== entry) { try { anchor.delete(); } catch { /* gone */ } return; }
        entry.anchor = anchor;
      }, () => { if (pointAnchors.get(key) === entry) pointAnchors.delete(key); });
    }
  };

  /** Reports the pinned points whose anchor the device moved. */
  const trackPointAnchors = (frame: XRFrame, space: XRReferenceSpace) => {
    if (!pointAnchors.size || !options.onAnchoredPointsMoved) return;
    let moved: Map<string, XrPoint> | null = null;
    for (const [key, entry] of pointAnchors) {
      if (!entry.anchor) continue;
      if (frame.trackedAnchors && !frame.trackedAnchors.has(entry.anchor)) continue;
      let pose: XRPose | undefined;
      try { pose = frame.getPose(entry.anchor.anchorSpace, space); } catch { continue; }
      if (!pose) continue;
      const { x, y, z } = pose.transform.position;
      if (![x, y, z].every(Number.isFinite)) continue;
      const now = toStable(drift, { x, y, z });
      const last = entry.reported;
      if (Math.hypot(now.x - last.x, now.y - last.y, now.z - last.z) < POINT_ANCHOR_MOVE_METERS) continue;
      entry.reported = now;
      (moved ??= new Map()).set(key, now);
    }
    if (moved) options.onAnchoredPointsMoved(moved);
  };

  const setTracking = (next: XrTracking) => {
    if (tracking === next) return;
    tracking = next;
    options.onTrackingChange(next);
  };

  const hideReticle = () => {
    latestHit = null;
    setPendingPlace(null);
    options.stabilizer?.interrupt();
    guidance?.reset();
    setFloorHint('none');
    const runtime = options.getRuntime();
    if (runtime) runtime.reticle.visible = false;
  };

  const finishSession = (session: XRSession, requestEnd: boolean): Promise<void> | undefined => {
    if (activeSession !== session) return undefined;
    removeListeners?.();
    removeListeners = null;
    // The browser may already have canceled the source while tearing the session down.
    try { hitTestSource?.cancel(); } catch { /* already canceled */ }
    hitTestSource = null;
    floorSpace = null;
    options.stabilizer?.reset();
    guidance?.reset();
    setFloorHint('none');
    dropAnchors();
    setPendingPlace(null);
    latestHit = null;
    activeSession = null;
    const runtime = options.getRuntime();
    if (runtime) {
      runtime.renderer.setAnimationLoop(null);
      runtime.reticle.visible = false;
    }
    options.onFinished?.();
    setTracking('inactive');
    if (!requestEnd) return undefined;
    try { return session.end().catch(() => undefined); } catch { return Promise.resolve(); }
  };

  const isCameraTracked = (runtime: XrSessionRuntime) => {
    if (variant !== 'check') return true;
    return runtime.renderer.xr.isPresenting && runtime.renderer.xr.getCamera().matrixWorld.elements.every(Number.isFinite);
  };

  const renderFrame = (session: XRSession, frame: XRFrame, timeMs: number) => {
    const runtime = options.getRuntime();
    const space = floorSpace;
    const source = hitTestSource;
    if (!runtime || !space || !source || activeSession !== session) return;
    const draw = () => runtime.renderer.render(runtime.scene, runtime.camera);

    if (session.visibilityState !== 'visible') {
      if (variant !== 'check') return;
      hideReticle();
      setTracking('hidden');
      options.onFrame?.(null);
      draw();
      return;
    }

    const viewerPose = frame.getViewerPose(space);
    // An emulated position means the device is only guessing where it is (it
    // lost its map, or never built one): hits then land in the wrong place.
    if (!viewerPose || viewerPose.emulatedPosition || !isCameraTracked(runtime)) {
      hideReticle();
      setTracking('lost');
      options.onFrame?.(null);
      draw();
      return;
    }

    if (options.anchors) {
      updateDrift(frame, space, timeMs);
      createPointAnchors(session, frame, space);
      trackPointAnchors(frame, space);
    }
    if (options.planes && frameCount % PLANE_SCAN_EVERY_FRAMES === 0) planeY = lowestFloorPlaneY(frame, space);
    frameCount += 1;

    let hit: XrPoint | null = null;
    let hitResult: XRHitTestResult | null = null;
    for (const result of frame.getHitTestResults(source)) {
      hit = horizontalHitPoint(result.getPose(space));
      if (hit) { hitResult = result; break; }
    }
    let ready = Boolean(hit);
    let shown = hit;
    if (options.stabilizer) {
      const result = options.stabilizer.update(hit, viewerRay(viewerPose), timeMs, planeY);
      runtime.reticle.visible = Boolean(result.point);
      if (result.point) runtime.reticle.position.set(result.point.x, result.point.y + RETICLE_LIFT_METERS, result.point.z);
      runtime.setAim?.(result.progress, result.stable);
      if (guidance) setFloorHint(guidance.update({ floorLocked: result.floorY !== null, hasPoint: Boolean(result.point), timeMs }));
      // The preview follows the smoothed point; marking waits for a stable one.
      shown = result.point;
      hit = result.stable ? result.point : null;
      ready = result.stable;
    } else {
      runtime.reticle.visible = Boolean(hit);
      if (hit) runtime.reticle.position.set(hit.x, hit.y + RETICLE_LIFT_METERS, hit.z);
    }
    if (hit) maybeAnchor(session, frame, space, hitResult, hit);
    if (options.anchors) {
      // The reticle is drawn where the device sees it; the work is stored in the stable frame.
      if (hit) hit = toStable(drift, hit);
      if (shown) shown = toStable(drift, shown);
    }
    latestHit = hit;
    if (ready) {
      setTracking('surface');
    } else {
      setTracking('searching');
    }
    // After the tracking update, so the placement sees the same state as a tap would.
    if (pendingPlace) {
      const request = pendingPlace;
      if (hit) { setPendingPlace(null); request.place(hit); }
      else if (performance.now() > request.until) setPendingPlace(null);
    }
    options.onFrame?.(shown);
    draw();
  };

  const start = async () => {
    const xr = options.getXr();
    if (!xr) throw new Error('O navegador não expõe WebXR.');

    // Keep this before any await: it is the call that consumes the user activation.
    const init: XRSessionInit = { requiredFeatures: ['hit-test', 'local-floor'] };
    const overlayRoot = options.getOverlayRoot();
    const optional = [
      ...(overlayRoot ? ['dom-overlay'] : []),
      ...(options.anchors ? ['anchors'] : []),
      ...(options.planes ? ['plane-detection'] : []),
    ];
    if (optional.length) init.optionalFeatures = optional;
    if (overlayRoot) init.domOverlay = { root: overlayRoot };
    const request = xr.requestSession('immersive-ar', init);

    try {
      const session = await request;
      if (!options.getRuntime()) {
        await session.end().catch(() => undefined);
        return;
      }
      activeSession = session;

      // dom-overlay stays optional in the request so negotiation matches the routes;
      // a required feature would fail with the same error as hit-test and local-floor.
      if (options.requireDomOverlay && !session.domOverlayState) {
        await finishSession(session, true);
        throw new DomOverlayUnavailableError();
      }

      const onEnd = () => { finishSession(session, false); };
      const onVisibilityChange = () => {
        if (session.visibilityState !== 'visible') {
          hideReticle();
          setTracking('hidden');
        } else {
          setTracking('searching');
        }
      };
      const onSelect = () => options.onSelect();
      session.addEventListener('end', onEnd);
      session.addEventListener('visibilitychange', onVisibilityChange);
      session.addEventListener('select', onSelect);
      if (variant === 'check') {
        removeListeners = () => {
          session.removeEventListener('end', onEnd);
          session.removeEventListener('visibilitychange', onVisibilityChange);
          session.removeEventListener('select', onSelect);
        };
      }

      const viewerSpace = await session.requestReferenceSpace('viewer');
      if (activeSession !== session) return;
      const hitTestRequest = session.requestHitTestSource?.({ space: viewerSpace });
      if (!hitTestRequest) throw new Error('O navegador não implementa requestHitTestSource.');
      const source = await hitTestRequest;
      if (!source) throw new Error('O navegador não retornou uma fonte de hit-test.');
      if (activeSession !== session) {
        source.cancel();
        return;
      }
      hitTestSource = source;

      const runtime = options.getRuntime();
      if (!runtime) throw new Error('Renderizador não está disponível.');
      await runtime.renderer.xr.setSession(session);
      if (activeSession !== session) return;
      const space = runtime.renderer.xr.getReferenceSpace();
      if (!space) throw new Error('O navegador não forneceu o espaço local do piso.');
      floorSpace = space;

      setTracking('searching');
      options.onActive?.();
      options.stabilizer?.reset();
      dropAnchors();
      runtime.renderer.setAnimationLoop((time, frame) => {
        if (!frame) return;
        renderFrame(session, frame, time);
      });
    } catch (cause) {
      if (activeSession) finishSession(activeSession, true);
      throw cause;
    }
  };

  return {
    start,
    finish: (requestEnd) => (activeSession ? finishSession(activeSession, requestEnd) : undefined),
    stop: () => activeSession?.end(),
    isVisible: () => activeSession?.visibilityState === 'visible',
    tracking: () => tracking,
    currentHit: () => latestHit,
    placeWhenStable: (place, timeoutMs = PENDING_PLACE_TIMEOUT_MS) => {
      if (!activeSession) return;
      if (latestHit && tracking === 'surface') { setPendingPlace(null); place(latestHit); return; }
      setPendingPlace({ place, until: performance.now() + timeoutMs });
    },
    anchorPoint: (key, point) => {
      if (!options.anchors || !activeSession) return;
      pointRequests.push({ key, point });
    },
  };
}
