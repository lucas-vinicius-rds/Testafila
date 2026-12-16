import * as THREE from 'three';
import type { PointXZ } from '@testafila/core/contracts/project';
import { projectRootPose } from '../floorplan/floorplan-capture-logic.ts';
import { projectColors } from '../scene/project-objects.ts';
import { createSceneLayers, type SceneLayersView } from '../scene/scene-layers.ts';
import type { XrSessionRuntime } from '../session/xr-session.ts';
import type { SessionAlignmentState } from './assembly-state.ts';
import { createMeasureLabels, type Segment } from './measure-labels.ts';

const FLOOR_LIFT_METERS = 0.012;
const PREVIEW_LIFT_METERS = 0.012;
const RETICLE_SETTLING_OPACITY = 0.4;
const BELT_LABEL_LIFT_METERS = 0.1;

export type AssemblyScene = XrSessionRuntime & Readonly<{
  sync: (view: SceneLayersView, alignment: SessionAlignmentState | null) => void;
  /**
   * Line and live measure from the last marked point to the reticle, in project
   * coordinates. While the reticle is shown, the line ends exactly at its center.
   */
  setPreview: (from: PointXZ | null, to: PointXZ | null) => void;
  highlightPosts: (ids: readonly string[]) => void;
  dispose: () => void;
}>;

function consecutive(points: readonly PointXZ[], closed: boolean): Segment[] {
  const segments: Segment[] = [];
  for (let index = 0; index + 1 < points.length; index += 1) segments.push([points[index], points[index + 1]]);
  if (closed && points.length > 2) segments.push([points[points.length - 1], points[0]]);
  return segments;
}

/** One measure per belt, just above it: the real distance between its two posts. */
function beltSegments(scene: SceneLayersView['scene']): Segment[] {
  if (!scene) return [];
  const posts = new Map(scene.posts.map((post) => [post.id, post.position]));
  const segments: Segment[] = [];
  for (const belt of scene.belts) {
    const from = posts.get(belt.fromPostId);
    const to = posts.get(belt.toPostId);
    if (from && to && Math.hypot(to.x - from.x, to.z - from.z) > 0) segments.push([from, to, belt.heightMeters + BELT_LABEL_LIFT_METERS]);
  }
  return segments;
}

/** Same renderer setup as the routes that already ran on a phone. */
export function createAssemblyScene(canvas: HTMLCanvasElement): AssemblyScene {
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType('local-floor');
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(65, 1, 0.01, 40);
  const reticle = new THREE.Mesh(
    new THREE.RingGeometry(0.075, 0.11, 32),
    new THREE.MeshBasicMaterial({ color: projectColors.line, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: RETICLE_SETTLING_OPACITY }),
  );
  reticle.rotation.x = -Math.PI / 2;
  reticle.visible = false;
  scene.add(reticle);
  // Center dot: shown only when the aim is firm enough to mark.
  const aimDot = new THREE.Mesh(
    new THREE.CircleGeometry(0.028, 24),
    new THREE.MeshBasicMaterial({ color: projectColors.line, side: THREE.DoubleSide, depthTest: false }),
  );
  aimDot.visible = false;
  reticle.add(aimDot);

  // The session moves this group to follow the device's map corrections.
  const worldRoot = new THREE.Group();
  scene.add(worldRoot);
  const layers = createSceneLayers();
  layers.root.visible = false;
  worldRoot.add(layers.root);

  const previewPositions = new THREE.BufferAttribute(new Float32Array(6), 3);
  const previewGeometry = new THREE.BufferGeometry().setAttribute('position', previewPositions);
  const previewMaterial = new THREE.LineBasicMaterial({ color: projectColors.line });
  const preview = new THREE.Line(previewGeometry, previewMaterial);
  preview.frustumCulled = false;
  preview.visible = false;
  layers.root.add(preview);
  const labels = createMeasureLabels(layers.root);
  const reticleLocal = new THREE.Vector3();

  const resize = () => {
    if (renderer.xr.isPresenting) return;
    const width = Math.max(canvas.clientWidth, 1);
    const height = Math.max(canvas.clientHeight, 1);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  };
  resize();
  window.addEventListener('resize', resize);

  return {
    renderer,
    scene,
    camera,
    reticle,
    worldRoot,
    setAim: (progress, stable) => {
      reticle.material.opacity = stable ? 1 : RETICLE_SETTLING_OPACITY + (0.9 - RETICLE_SETTLING_OPACITY) * Math.min(Math.max(progress, 0), 1);
      aimDot.visible = stable;
    },
    sync: (view, alignment) => {
      layers.sync(view);
      labels.setSegments([...consecutive(view.scene?.environment.perimeter ?? [], true), ...consecutive(view.draft, false), ...beltSegments(view.scene)]);
      layers.root.visible = alignment !== null;
      if (!alignment) return;
      // Marks stay at the height they were made at: seen from where the user
      // stands, each one then stays on the line of sight it was marked on.
      const pose = projectRootPose(alignment.transform, alignment.floorY + FLOOR_LIFT_METERS);
      layers.root.position.set(pose.position.x, pose.position.y, pose.position.z);
      layers.root.rotation.set(0, pose.rotationY, 0);
    },
    setPreview: (from, to) => {
      preview.visible = Boolean(from && to);
      labels.setLive(from, to);
      if (!from || !to) return;
      // The reticle and the plan go through different transforms, and the floor
      // under the reticle may have been refined since the first mark. Ending the
      // line at the reticle's own position, height included, keeps it on the center.
      let end = { x: to.x, y: PREVIEW_LIFT_METERS, z: to.z };
      if (reticle.visible) {
        layers.root.updateWorldMatrix(true, false);
        layers.root.worldToLocal(reticleLocal.copy(reticle.position));
        if ([reticleLocal.x, reticleLocal.y, reticleLocal.z].every(Number.isFinite)) end = { x: reticleLocal.x, y: reticleLocal.y, z: reticleLocal.z };
      }
      previewPositions.setXYZ(0, from.x, PREVIEW_LIFT_METERS, from.z);
      previewPositions.setXYZ(1, end.x, end.y, end.z);
      previewPositions.needsUpdate = true;
    },
    highlightPosts: layers.highlightPosts,
    dispose: () => {
      window.removeEventListener('resize', resize);
      renderer.setAnimationLoop(null);
      labels.dispose();
      layers.dispose();
      reticle.geometry.dispose();
      reticle.material.dispose();
      aimDot.geometry.dispose();
      aimDot.material.dispose();
      previewGeometry.dispose();
      previewMaterial.dispose();
      renderer.dispose();
    },
  };
}
