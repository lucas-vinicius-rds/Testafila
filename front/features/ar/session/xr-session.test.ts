import assert from 'node:assert/strict';
import test from 'node:test';
import { detectArCapability } from './ar-capability.ts';
import { createHitStabilizer } from './hit-stabilizer.ts';
import { createXrSessionController, DomOverlayUnavailableError, type XrSessionOptions, type XrSessionRuntime, type XrTracking } from './xr-session.ts';

const FLOOR_ORIENTATION = { x: 0, y: 0, z: 0, w: 1 };
const WALL_ORIENTATION = { x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 };

function createHarness(overrides: Partial<XrSessionOptions> & { overlayNegotiated?: boolean } = {}) {
  const calls: string[] = [];
  const listeners = new Map<string, () => void>();
  const world = { pose: true, orientation: FLOOR_ORIENTATION, hit: true as boolean, cameraFinite: true, root: { x: 0, y: 0, z: 0, rotationY: 0 } };
  let loop: ((time: number, frame: XRFrame) => void) | null = null;

  const session = {
    visibilityState: 'visible' as XRVisibilityState,
    domOverlayState: overrides.overlayNegotiated === false ? undefined : { type: 'screen' },
    addEventListener(type: string, listener: () => void) { calls.push(`add:${type}`); listeners.set(type, listener); },
    removeEventListener(type: string) { calls.push(`remove:${type}`); listeners.delete(type); },
    async requestReferenceSpace(type: string) { calls.push(`space:${type}`); return { type }; },
    async requestHitTestSource() { calls.push('hit-source'); return { cancel() { calls.push('hit-cancel'); } }; },
    async end() { calls.push('end'); listeners.get('end')?.(); },
  };
  const frame = {
    getViewerPose() { return world.pose ? {} : null; },
    getHitTestResults() {
      return world.hit
        ? [{ getPose: () => ({ transform: { position: { x: 1, y: 0, z: 2 }, orientation: world.orientation } }) }]
        : [];
    },
  } as unknown as XRFrame;

  const reticle = { visible: false, position: { set() { calls.push('reticle'); } } };
  const runtime = {
    renderer: {
      xr: {
        isPresenting: true,
        async setSession() { calls.push('set-session'); },
        getReferenceSpace() { calls.push('floor-space'); return { type: 'local-floor' }; },
        getCamera() { return { matrixWorld: { elements: [world.cameraFinite ? 1 : Number.NaN] } }; },
      },
      setAnimationLoop(callback: typeof loop) { calls.push(callback ? 'loop:on' : 'loop:off'); loop = callback; },
      render() { calls.push('render'); },
    },
    scene: {},
    camera: {},
    reticle,
    worldRoot: {
      position: { set(x: number, y: number, z: number) { Object.assign(world.root, { x, y, z }); } },
      rotation: { set(_x: number, y: number) { world.root.rotationY = y; } },
    },
  } as unknown as XrSessionRuntime;

  const tracking: XrTracking[] = [];
  const controller = createXrSessionController({
    getXr: () => ({ requestSession: (async () => { calls.push('request'); return session; }) as unknown as XRSystem['requestSession'] }),
    getRuntime: () => runtime,
    getOverlayRoot: () => ({}) as Element,
    onTrackingChange: (next) => tracking.push(next),
    onActive: () => calls.push('active'),
    onFinished: () => calls.push('finished'),
    onSelect: () => calls.push('select'),
    ...overrides,
  });

  return {
    calls, controller, frame, listeners, reticle, session, tracking, world,
    tick(time = 0) { calls.length = 0; loop?.(time, frame); return [...calls]; },
    tickWithoutFrame() { calls.length = 0; if (loop) Reflect.apply(loop, undefined, [0]); return [...calls]; },
    setVisibility(state: XRVisibilityState) { session.visibilityState = state; listeners.get('visibilitychange')?.(); },
  };
}

const START_ORDER = ['request', 'add:end', 'add:visibilitychange', 'add:select', 'space:viewer', 'hit-source', 'set-session', 'floor-space', 'active', 'loop:on'];

test('animation callback without an XR frame is a no-op and preserves session call order', async () => {
  for (const variant of ['project', 'check'] as const) {
    const hits: unknown[] = [];
    const harness = createHarness({ variant, onFrame: (hit) => hits.push(hit) });
    await harness.controller.start();
    assert.deepEqual(harness.calls, START_ORDER);
    assert.deepEqual(harness.tick(), ['reticle', 'render']);
    const snapshot = {
      hit: harness.controller.currentHit(), reticle: harness.reticle.visible,
      tracking: [...harness.tracking], hits: [...hits], visible: harness.controller.isVisible(),
    };
    assert.doesNotThrow(() => assert.deepEqual(harness.tickWithoutFrame(), []));
    assert.deepEqual({
      hit: harness.controller.currentHit(), reticle: harness.reticle.visible,
      tracking: [...harness.tracking], hits: [...hits], visible: harness.controller.isVisible(),
    }, snapshot);
    assert.deepEqual(harness.tick(), ['reticle', 'render']);
    assert.equal(hits.length, 2, 'only real XR frames reach onFrame');
  }
});

test('start keeps the order recorded from the routes before the extraction', async () => {
  for (const variant of ['project', 'check'] as const) {
    const harness = createHarness({ variant });
    await harness.controller.start();
    assert.deepEqual(harness.calls, START_ORDER);
    assert.deepEqual(harness.tracking, ['searching']);
  }
});

test('requestSession runs synchronously, inside the click activation', () => {
  const harness = createHarness();
  void harness.controller.start();
  assert.deepEqual(harness.calls, ['request']);
});

test('the request keeps dom-overlay optional, even when the flow requires it', async () => {
  let init: XRSessionInit | undefined;
  const harness = createHarness({
    requireDomOverlay: true,
    getXr: () => ({ requestSession: (async (_mode: string, options: XRSessionInit) => { init = options; return harness.session; }) as unknown as XRSystem['requestSession'] }),
  });
  await harness.controller.start();
  assert.deepEqual(init?.requiredFeatures, ['hit-test', 'local-floor']);
  assert.deepEqual(init?.optionalFeatures, ['dom-overlay']);
});

test('project finish cancels before ending and keeps the listeners', async () => {
  const harness = createHarness();
  await harness.controller.start();
  harness.calls.length = 0;
  await harness.controller.finish(true);
  assert.deepEqual(harness.calls, ['hit-cancel', 'loop:off', 'finished', 'end']);
  assert.deepEqual(harness.tracking, ['searching', 'inactive']);
});

test('check stop ends first, then cleans up from the end event', async () => {
  const harness = createHarness({ variant: 'check' });
  await harness.controller.start();
  harness.calls.length = 0;
  await harness.controller.stop();
  assert.deepEqual(harness.calls, ['end', 'remove:end', 'remove:visibilitychange', 'remove:select', 'hit-cancel', 'loop:off', 'finished']);
});

test('a source already canceled by the browser does not stop the cleanup', async () => {
  const harness = createHarness();
  harness.session.requestHitTestSource = async () => ({ cancel() { throw new Error('InvalidStateError'); } });
  await harness.controller.start();
  harness.calls.length = 0;
  await harness.controller.finish(false);
  assert.deepEqual(harness.calls, ['loop:off', 'finished']);
});

test('a session without dom-overlay ends when the flow requires it', async () => {
  const harness = createHarness({ requireDomOverlay: true, overlayNegotiated: false });
  await assert.rejects(harness.controller.start(), DomOverlayUnavailableError);
  assert.deepEqual(harness.calls, ['request', 'loop:off', 'finished', 'end']);
  assert.equal(harness.controller.isVisible(), false);
});

test('a route that does not require dom-overlay still starts without it', async () => {
  const harness = createHarness({ overlayNegotiated: false });
  await harness.controller.start();
  assert.deepEqual(harness.calls, START_ORDER);
});

test('a failure during start cleans up and reaches the caller', async () => {
  const harness = createHarness();
  harness.session.requestReferenceSpace = async () => { throw new Error('sem espaço'); };
  await assert.rejects(harness.controller.start(), /sem espaço/);
  assert.deepEqual(harness.calls.slice(-2), ['finished', 'end']);
});

test('a floor hit shows the reticle and is available for marking', async () => {
  const harness = createHarness();
  await harness.controller.start();
  assert.deepEqual(harness.tick(), ['reticle', 'render']);
  assert.equal(harness.reticle.visible, true);
  assert.equal(harness.controller.tracking(), 'surface');
  assert.deepEqual(harness.controller.currentHit(), { x: 1, y: 0, z: 2 });
});

test('a wall hit is ignored', async () => {
  const harness = createHarness();
  await harness.controller.start();
  harness.world.orientation = WALL_ORIENTATION;
  harness.tick();
  assert.equal(harness.controller.currentHit(), null);
  assert.equal(harness.controller.tracking(), 'searching');
});

test('losing the pose clears the hit and the reticle', async () => {
  const harness = createHarness();
  await harness.controller.start();
  harness.tick();
  harness.world.pose = false;
  assert.deepEqual(harness.tick(), ['render']);
  assert.equal(harness.controller.currentHit(), null);
  assert.equal(harness.reticle.visible, false);
  assert.equal(harness.controller.tracking(), 'lost');
});

test('only the check variant requires a finite camera matrix', async () => {
  for (const [variant, expected] of [['project', 'surface'], ['check', 'lost']] as const) {
    const harness = createHarness({ variant });
    await harness.controller.start();
    harness.world.cameraFinite = false;
    harness.tick();
    assert.equal(harness.controller.tracking(), expected);
  }
});

test('hiding the session clears the hit; only check keeps rendering', async () => {
  for (const [variant, frameCalls] of [['project', []], ['check', ['render']]] as const) {
    const harness = createHarness({ variant });
    await harness.controller.start();
    harness.tick();
    harness.setVisibility('hidden');
    assert.equal(harness.controller.currentHit(), null);
    assert.equal(harness.controller.isVisible(), false);
    assert.equal(harness.controller.tracking(), 'hidden');
    assert.deepEqual(harness.tick(), frameCalls);
    harness.setVisibility('visible');
    assert.equal(harness.controller.tracking(), 'searching');
  }
});

test('repeated frames report a tracking change only once', async () => {
  const harness = createHarness();
  await harness.controller.start();
  harness.tick(); harness.tick(); harness.tick();
  assert.deepEqual(harness.tracking, ['searching', 'surface']);
});

test('frames report the hit to onFrame', async () => {
  const seen: unknown[] = [];
  const harness = createHarness({ onFrame: (hit) => seen.push(hit) });
  await harness.controller.start();
  harness.tick();
  harness.world.pose = false;
  harness.tick();
  assert.deepEqual(seen, [{ x: 1, y: 0, z: 2 }, null]);
});

test('capability comes only from the secure context and isSessionSupported', async () => {
  const xr = (result: boolean | Error) => ({
    isSessionSupported: async () => { if (result instanceof Error) throw result; return result; },
  });
  assert.deepEqual(await detectArCapability({ isSecureContext: false, xr: xr(true) }), { status: 'insecure' });
  assert.deepEqual(await detectArCapability({ isSecureContext: true }), { status: 'no-webxr' });
  assert.deepEqual(await detectArCapability({ isSecureContext: true, xr: xr(false) }), { status: 'unsupported' });
  assert.deepEqual(await detectArCapability({ isSecureContext: true, xr: xr(true) }), { status: 'supported' });
  assert.deepEqual(await detectArCapability({ isSecureContext: true, xr: xr(new Error('falhou')) }), { status: 'error', reason: 'falhou' });
});

test('with a stabilizer, marking waits until the floor is learned and the aim holds still', async () => {
  const harness = createHarness({ stabilizer: createHitStabilizer() });
  await harness.controller.start();
  harness.tick(0);
  assert.equal(harness.reticle.visible, true);
  assert.equal(harness.controller.tracking(), 'searching');
  assert.equal(harness.controller.currentHit(), null);
  for (let i = 1; i <= 60; i += 1) harness.tick(i * 1000 / 60);
  assert.equal(harness.controller.tracking(), 'surface');
  const hit = harness.controller.currentHit();
  assert.ok(hit && Math.abs(hit.x - 1) < 1e-9 && hit.y === 0 && Math.abs(hit.z - 2) < 1e-9);
});

test('anchors and plane detection are requested as optional features only when asked', async () => {
  let init: XRSessionInit | undefined;
  const harness = createHarness({
    anchors: true,
    planes: true,
    getXr: () => ({ requestSession: (async (_mode: string, options: XRSessionInit) => { init = options; return harness.session; }) as unknown as XRSystem['requestSession'] }),
  });
  await harness.controller.start();
  assert.deepEqual(init?.requiredFeatures, ['hit-test', 'local-floor']);
  assert.deepEqual(init?.optionalFeatures, ['dom-overlay', 'anchors', 'plane-detection']);
});

function anchorHarness(overrides: Partial<XrSessionOptions> = {}) {
  const harness = createHarness({ anchors: true, ...overrides });
  const anchors: { anchorSpace: object; at: { x: number; y: number; z: number }; delete(): void }[] = [];
  let created = 0;
  let aim = { x: 1, y: 0, z: 2 };
  const frame = harness.frame as unknown as Record<string, unknown>;
  frame.getHitTestResults = () => [{
    getPose: () => ({ transform: { position: aim, orientation: FLOOR_ORIENTATION } }),
    createAnchor: async () => {
      created += 1;
      const anchor = { anchorSpace: {}, at: { ...aim }, delete() { harness.calls.push('anchor-delete'); } };
      anchors.push(anchor);
      return anchor;
    },
  }];
  frame.getPose = (space: unknown) => {
    const anchor = anchors.find((item) => item.anchorSpace === space);
    return anchor ? { transform: { position: anchor.at } } : undefined;
  };
  let time = 0;
  return {
    harness, anchors, frame,
    created: () => created,
    aimAt(point: { x: number; y: number; z: number }) { aim = point; },
    /** Runs frames for `ms` at 60 Hz. */
    async run(ms: number) {
      const end = time + ms;
      while (time < end) { time += 1000 / 60; harness.tick(time); await Promise.resolve(); }
    },
  };
}

const close = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;

/** Two anchors 3 m apart, both settled. */
async function twoAnchors(rig: ReturnType<typeof anchorHarness>) {
  await rig.harness.controller.start();
  rig.aimAt({ x: 1, y: 0, z: 2 });
  await rig.run(2000);
  rig.aimAt({ x: 4, y: 0, z: 2 });
  await rig.run(2000);
  assert.equal(rig.created(), 2);
}

function shiftAnchors(rig: ReturnType<typeof anchorHarness>, dx: number) {
  rig.anchors[0].at.x = 1 + dx;
  rig.anchors[1].at.x = 4 + dx;
}

test('a single anchor never moves the work: it cannot tell a correction from moving by itself', async () => {
  const rig = anchorHarness();
  await rig.harness.controller.start();
  await rig.run(1000);
  assert.equal(rig.created(), 1);
  rig.anchors[0].at.x = 1.2;
  await rig.run(2000);
  assert.deepEqual(rig.harness.world.root, { x: 0, y: 0, z: 0, rotationY: -0 });
  assert.deepEqual(rig.harness.controller.currentHit(), { x: 1, y: 0, z: 2 });
});

test('when two anchors agree on a map correction, the world root glides and hits stay in the stable frame', async () => {
  const rig = anchorHarness();
  await twoAnchors(rig);
  assert.deepEqual(rig.harness.world.root, { x: 0, y: 0, z: 0, rotationY: -0 });

  // The device shifts its map 20 cm: the anchors and the same physical floor point move together.
  shiftAnchors(rig, 0.2);
  rig.aimAt({ x: 4.2, y: 0, z: 2 });
  await rig.run(50);
  // It glides instead of snapping.
  assert.ok(rig.harness.world.root.x > 0 && rig.harness.world.root.x < 0.2, `root ${rig.harness.world.root.x}`);
  await rig.run(1500);
  assert.ok(close(rig.harness.world.root.x, 0.2), `root ${rig.harness.world.root.x}`);
  const hit = rig.harness.controller.currentHit();
  assert.ok(hit && close(hit.x, 4) && close(hit.z, 2));
  assert.equal(rig.created(), 2);

  await rig.harness.controller.finish(true);
  assert.ok(rig.harness.calls.includes('anchor-delete'));
  assert.equal(rig.harness.world.root.x, 0);
});

test('a brief big jump of the anchors does not move the work; a lasting one does, slowly', async () => {
  const rig = anchorHarness();
  await twoAnchors(rig);
  shiftAnchors(rig, 1.5);
  await rig.run(500);
  shiftAnchors(rig, 0);
  await rig.run(1000);
  assert.ok(Math.abs(rig.harness.world.root.x) < 1e-9, `root ${rig.harness.world.root.x}`);
  shiftAnchors(rig, 1.5);
  await rig.run(1200);
  const partial = rig.harness.world.root.x;
  assert.ok(partial > 0 && partial < 1.5, `root ${partial}`);
  await rig.run(8000);
  assert.ok(close(rig.harness.world.root.x, 1.5), `root ${rig.harness.world.root.x}`);
});

test('a fresh anchor waits to settle before it can move anything', async () => {
  const rig = anchorHarness();
  await rig.harness.controller.start();
  await rig.run(100);
  assert.equal(rig.created(), 1);
  // The device still adjusts the new anchor during its first moments.
  rig.anchors[0].at.x = 1.4;
  await rig.run(300);
  rig.anchors[0].at.x = 1;
  await rig.run(1500);
  assert.equal(rig.harness.world.root.x, 0);
});

test('an anchor that moves on its own is outvoted by the others', async () => {
  const rig = anchorHarness();
  await rig.harness.controller.start();
  for (const point of [{ x: 1, y: 0, z: 2 }, { x: 4, y: 0, z: 2 }, { x: 1, y: 0, z: 5 }]) {
    rig.aimAt(point);
    await rig.run(2000);
  }
  assert.equal(rig.created(), 3);
  rig.aimAt({ x: 2, y: 0, z: 3 });
  // Its plane got merged: only the second anchor slides 60 cm.
  rig.anchors[1].at.x = 4.6;
  await rig.run(3000);
  assert.deepEqual(rig.harness.world.root, { x: 0, y: 0, z: 0, rotationY: -0 });
  const hit = rig.harness.controller.currentHit();
  assert.ok(hit && close(hit.x, 2) && close(hit.z, 3));
});

test('with two anchors, one sliding sideways never swings the work around the other', async () => {
  const rig = anchorHarness();
  await twoAnchors(rig);
  // The user turned away: the newer anchor, in a region the device is still
  // mapping, slides 40 cm sideways. Their distance barely changes.
  rig.anchors[1].at.z = 2.4;
  rig.aimAt({ x: 1, y: 0, z: 2 });
  await rig.run(3000);
  assert.deepEqual(rig.harness.world.root, { x: 0, y: 0, z: 0, rotationY: -0 });
  const hit = rig.harness.controller.currentHit();
  assert.ok(hit && close(hit.x, 1) && close(hit.z, 2));
});

test('tracking noise below a couple of centimeters does not move the work', async () => {
  const rig = anchorHarness();
  await twoAnchors(rig);
  for (let i = 0; i < 20; i += 1) {
    shiftAnchors(rig, i % 2 ? 0.012 : -0.012);
    await rig.run(100);
  }
  assert.deepEqual(rig.harness.world.root, { x: 0, y: 0, z: 0, rotationY: -0 });
});

test('a fresh anchor that keeps moving never joins until it holds still', async () => {
  const rig = anchorHarness();
  await twoAnchors(rig);
  rig.aimAt({ x: 1, y: 0, z: 5 });
  await rig.run(100);
  assert.equal(rig.created(), 3);
  // While it wobbles it cannot vote, so a slide of it moves nothing.
  for (let i = 0; i < 30; i += 1) {
    rig.anchors[2].at.x = 1 + (i % 2 ? 0.05 : -0.05);
    await rig.run(100);
  }
  assert.deepEqual(rig.harness.world.root, { x: 0, y: 0, z: 0, rotationY: -0 });
});

test('a marked point follows its own anchor when the map shifts, and ignores noise', async () => {
  const moved: Map<string, { x: number; y: number; z: number }>[] = [];
  const rig = anchorHarness({ onAnchoredPointsMoved: (points) => moved.push(new Map(points)) });
  const pinned: { anchorSpace: object; at: { x: number; y: number; z: number }; deleted: boolean; delete(): void }[] = [];
  class FakeRigidTransform { position: { x: number; y: number; z: number }; constructor(position: { x: number; y: number; z: number }) { this.position = position; } }
  const globals = globalThis as Record<string, unknown>;
  const previous = globals.XRRigidTransform;
  globals.XRRigidTransform = FakeRigidTransform;
  try {
    rig.frame.createAnchor = (pose: FakeRigidTransform) => {
      const anchor = { anchorSpace: {}, at: { ...pose.position }, deleted: false, delete() { anchor.deleted = true; } };
      pinned.push(anchor);
      return Promise.resolve(anchor);
    };
    const findPose = rig.frame.getPose as (space: unknown) => unknown;
    rig.frame.getPose = (space: unknown) => {
      const anchor = pinned.find((item) => item.anchorSpace === space);
      return anchor ? { transform: { position: anchor.at } } : findPose(space);
    };
    await rig.harness.controller.start();
    await rig.run(100);
    // The aim already dropped a free-space anchor of its own here; the pinned one comes next.
    const before = pinned.length;
    rig.harness.controller.anchorPoint('corner:0', { x: 1, y: 0, z: 2 });
    await rig.run(100);
    assert.equal(pinned.length, before + 1);
    const corner = pinned[before];
    assert.ok(corner.at.x === 1 && corner.at.z === 2);
    assert.ok(corner, 'the point got its own anchor where it was marked');

    corner.at.x = 1.01;
    await rig.run(200);
    assert.equal(moved.length, 0, 'a centimeter of noise is not reported');

    // The user turned away and the device shifted its map; once it recognizes the
    // place again, the anchor goes back to the physical spot, 2.5 m from where
    // the map had drawn it.
    corner.at.x = 3.5; corner.at.z = 0.5;
    await rig.run(50);
    assert.equal(moved.length, 1);
    assert.deepEqual(moved[0].get('corner:0'), { x: 3.5, y: 0, z: 0.5 });

    // Marking the same key again replaces the anchor.
    rig.harness.controller.anchorPoint('corner:0', { x: 5, y: 0, z: 5 });
    await rig.run(50);
    assert.ok(corner.deleted, 'the old anchor is released');
    await rig.harness.controller.finish(true);
  } finally {
    globals.XRRigidTransform = previous;
  }
});

test('free-space anchors are preferred over anchors tied to the hit plane', async () => {
  const rig = anchorHarness();
  const made: unknown[] = [];
  class FakeRigidTransform { position: unknown; constructor(position: unknown) { this.position = position; } }
  const globals = globalThis as Record<string, unknown>;
  const previous = globals.XRRigidTransform;
  globals.XRRigidTransform = FakeRigidTransform;
  try {
    rig.frame.createAnchor = (pose: FakeRigidTransform, space: unknown) => {
      made.push({ position: pose.position, space });
      return Promise.resolve({ anchorSpace: {}, delete() {} });
    };
    await rig.harness.controller.start();
    await rig.run(500);
    assert.equal(made.length, 1);
    assert.equal(rig.created(), 0);
    assert.deepEqual(made[0], { position: { x: 1, y: 0, z: 2 }, space: { type: 'local-floor' } });
  } finally {
    globals.XRRigidTransform = previous;
  }
});

test('a guessed (emulated) position is treated as lost and never marks', async () => {
  const harness = createHarness({ stabilizer: createHitStabilizer() });
  await harness.controller.start();
  for (let i = 0; i <= 60; i += 1) harness.tick(i * 1000 / 60);
  assert.equal(harness.controller.tracking(), 'surface');
  (harness.frame as unknown as Record<string, unknown>).getViewerPose = () => ({ emulatedPosition: true });
  harness.tick(1100);
  assert.equal(harness.controller.tracking(), 'lost');
  assert.equal(harness.controller.currentHit(), null);
  assert.equal(harness.reticle.visible, false);
});

test('a device that refuses anchors keeps working without them', async () => {
  const harness = createHarness({ anchors: true });
  let attempts = 0;
  const frame = harness.frame as unknown as Record<string, unknown>;
  frame.getHitTestResults = () => [{
    getPose: () => ({ transform: { position: { x: 1, y: 0, z: 2 }, orientation: FLOOR_ORIENTATION } }),
    createAnchor: async () => { attempts += 1; throw new Error('not supported'); },
  }];
  await harness.controller.start();
  harness.tick();
  await Promise.resolve(); await Promise.resolve();
  harness.tick(); harness.tick();
  assert.equal(attempts, 1);
  assert.deepEqual(harness.controller.currentHit(), { x: 1, y: 0, z: 2 });
});

test('floor hints follow the stabilizer and clear when tracking is lost', async () => {
  const hints: string[] = [];
  const harness = createHarness({ stabilizer: createHitStabilizer(), onFloorHintChange: (hint) => hints.push(hint) });
  await harness.controller.start();
  harness.tick(0);
  assert.deepEqual(hints, ['scan']);
  for (let i = 1; i <= 60; i += 1) harness.tick(i * 1000 / 60);
  assert.deepEqual(hints, ['scan', 'none']);
  harness.world.hit = false;
  for (let i = 61; i <= 200; i += 1) harness.tick(i * 1000 / 60);
  assert.deepEqual(hints, ['scan', 'none', 'aim-floor']);
  harness.world.pose = false;
  harness.tick(4000);
  assert.deepEqual(hints, ['scan', 'none', 'aim-floor', 'none']);
});

test('a placement asked before the aim settles happens once it is stable, at the stable point', async () => {
  const pending: boolean[] = [];
  const harness = createHarness({ stabilizer: createHitStabilizer(), onPendingPlaceChange: (value) => pending.push(value) });
  await harness.controller.start();
  harness.tick(0);
  const placed: { x: number; z: number }[] = [];
  harness.controller.placeWhenStable((hit) => placed.push(hit));
  assert.equal(placed.length, 0);
  assert.deepEqual(pending, [true]);
  for (let i = 1; i <= 60 && !placed.length; i += 1) harness.tick(i * 1000 / 60);
  assert.equal(placed.length, 1);
  assert.ok(Math.abs(placed[0].x - 1) < 1e-9 && Math.abs(placed[0].z - 2) < 1e-9);
  assert.deepEqual(pending, [true, false]);
  for (let i = 61; i <= 70; i += 1) harness.tick(i * 1000 / 60);
  assert.equal(placed.length, 1);
});

test('a stable aim places immediately and finishing drops a waiting placement', async () => {
  const harness = createHarness({ stabilizer: createHitStabilizer() });
  await harness.controller.start();
  for (let i = 0; i <= 60; i += 1) harness.tick(i * 1000 / 60);
  let count = 0;
  harness.controller.placeWhenStable(() => { count += 1; });
  assert.equal(count, 1);
  const fresh = createHarness({ stabilizer: createHitStabilizer() });
  await fresh.controller.start();
  fresh.tick(0);
  fresh.controller.placeWhenStable(() => { count += 1; });
  await fresh.controller.finish(true);
  for (let i = 1; i <= 60; i += 1) fresh.tick(i * 1000 / 60);
  assert.equal(count, 1);
});
