'use client';

import { Canvas, type ThreeEvent, useFrame, useThree } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import { Component, createContext, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import * as THREE from 'three';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import type { Belt, PointXZ, ProjectScene, Stanchion } from '@testafila/core/contracts/project';
import type { EditorSelection } from '@testafila/core/contracts/queue-editor';
import { findQueueOf } from '@testafila/core/domain/queue';
import { AppendPersonButton, worldUnitsPerPixel } from './append-person-button';
import { calculateAreaDistances } from './area-distances';
import type { AreaWallDistances, CanvasTool, FloorProjector, GridStepMeters, InteractionMode, SceneViewerProps } from '@testafila/core/contracts/scene-viewer';

const palette = { floor: '#f8f6ef', wall: '#d8dcd4', green: '#355b48', dark: '#243c32', line: '#c8c5b8', area: '#e8ece4', person: '#606963', guide: '#1e382b', alert: '#9b3f31', multi: '#214b40' };

type ScenePointerEvent = ThreeEvent<PointerEvent>;
/** Canto de área sendo arrastado: um canto existente, ou um novo depois de `index` (ponto médio do lado). */
type VertexDrag = { index: number; insert: boolean };
type DragPreview = {
  selection: EditorSelection;
  delta: PointXZ;
  /** A posição atual não seria aceita pela planta: o item fica na cor de alerta. */
  invalid: boolean;
  vertex: (VertexDrag & { position: PointXZ }) | null;
};
type PointerCaptureTarget = { setPointerCapture: (pointerId: number) => void; releasePointerCapture: (pointerId: number) => void };
/**
 * Arraste de um item ou de um canto de área. Segue o ponteiro pela janela
 * inteira (sem captura de ponteiro), então continua mesmo se o mouse sair da
 * cena, e só começa depois de alguns pixels, para um clique não mover nada.
 */
type DragSession = {
  pointerId: number;
  selection: EditorSelection;
  vertex: VertexDrag | null;
  startClient: { x: number; y: number };
  startFloor: PointXZ;
  /** Ponto que vai para a grade: posição do item, primeiro canto da área ou o canto arrastado. */
  anchor: PointXZ;
  delta: PointXZ;
  started: boolean;
};
type FloorGesture = { pointerId: number; start: PointXZ; end: PointXZ; target: PointerCaptureTarget };
type PickTargetEntry = { sprite: THREE.Sprite | null; worldPosition: THREE.Vector3; maxWorldSize: number };
type EntityHandlers = {
  onPointerDown: (event: ScenePointerEvent) => void;
  onPointerMove: (event: ScenePointerEvent) => void;
  onPointerUp: (event: ScenePointerEvent) => void;
  onPointerOver: (event: ScenePointerEvent) => void;
  onPointerOut: (event: ScenePointerEvent) => void;
  onClick: (event: ThreeEvent<MouseEvent>) => void;
};
/** Distância em pixels que separa um clique de um arraste. */
const DRAG_START_PIXELS = 4;
interface SceneInteraction {
  selection: EditorSelection | null;
  preview: DragPreview | null;
  dragging: boolean;
  controlsRef: { current: OrbitControlsImpl | null };
  select: (selection: EditorSelection | null) => void;
  handlers: (selection: EditorSelection, draggable?: boolean) => EntityHandlers;
  vertexHandlers: (areaId: string, vertex: VertexDrag, anchor: PointXZ) => EntityHandlers;
  /** Arrastar itens e cantos está liberado no modo e na ferramenta atuais. */
  canDrag: boolean;
  tool: SceneViewerProps['tool'];
  interactionMode: InteractionMode;
  gridStep: GridStepMeters;
  areaGesture: FloorGesture | null;
  setAreaGesture: (gesture: FloorGesture | null) => void;
  onAreaDraw?: SceneViewerProps['onAreaDraw'];
  perimeterHandlers: (id: string, position: PointXZ) => Record<string, (event: ScenePointerEvent) => void>;
  perimeterPreview: { id: string; position: PointXZ } | null;
  onAppendPerson?: SceneViewerProps['onAppendPerson'];
  registerPickTarget: (entry: PickTargetEntry) => () => void;
  /** Ids destacados pela seleção múltipla. */
  multi: ReadonlySet<string>;
  onMarquee?: SceneViewerProps['onMarquee'];
}
const SceneInteractionContext = createContext<SceneInteraction | null>(null);

function releasePointerCapture(target: PointerCaptureTarget, pointerId: number) {
  try { target.releasePointerCapture(pointerId); }
  catch (error) {
    if (!(error instanceof Error && error.name === 'NotFoundError')) console.error('Falha ao liberar captura de ponteiro da cena.', error);
  }
}

function useSceneInteraction() {
  const value = useContext(SceneInteractionContext);
  if (!value) throw new Error('Scene interaction context missing');
  return value;
}

function useEntityHandlers(selection: EditorSelection, draggable = false) {
  return useSceneInteraction().handlers(selection, draggable);
}

function snapPoint(point: PointXZ, step: GridStepMeters): PointXZ {
  if (!step || step <= 0) return point;
  return {
    x: Math.round(point.x / step) * step,
    z: Math.round(point.z / step) * step,
  };
}

function boundsOf(scene: ProjectScene) {
  const points = [
    ...scene.environment.perimeter,
    ...scene.restrictedAreas.flatMap((area) => area.vertices),
    ...scene.posts.map((post) => post.position),
    ...scene.routes.flatMap((route) => route.points),
    ...scene.people.map((person) => person.position),
  ];
  if (!points.length) return { minX: -5, maxX: 5, minZ: -4, maxZ: 4 };
  const minX = Math.min(...points.map((p) => p.x)); const maxX = Math.max(...points.map((p) => p.x));
  const minZ = Math.min(...points.map((p) => p.z)); const maxZ = Math.max(...points.map((p) => p.z));
  const pad = Math.max(0.35, Math.max(maxX - minX, maxZ - minZ) * 0.06);
  return { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
}

function polygonGeometry(vertices: PointXZ[], y: number) {
  const contour = vertices.map((point) => new THREE.Vector2(point.x, point.z));
  const triangles = THREE.ShapeUtils.triangulateShape(contour, []);
  const positions = contour.flatMap((point) => [point.x, y, point.y]);
  const indices = triangles.flatMap(([a, b, c]) => [a, c, b]);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function pointInPolygon(point: PointXZ, vertices: PointXZ[]) {
  let inside = false;
  for (let i = 0, j = vertices.length - 1; i < vertices.length; j = i++) {
    const a = vertices[i]; const b = vertices[j];
    if ((a.z > point.z) !== (b.z > point.z) && point.x < ((b.x - a.x) * (point.z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
  }
  return inside;
}

function Floor({ scene, bounds, onFloorPoint, gridStep }: { scene: ProjectScene; bounds: ReturnType<typeof boundsOf>; onFloorPoint?: SceneViewerProps['onFloorPoint']; gridStep: GridStepMeters }) {
  const { select, tool, areaGesture, setAreaGesture, onAreaDraw, onMarquee } = useSceneInteraction();
  // Retângulo de área, retângulo de seleção e arraste do modelo usam o mesmo gesto no piso.
  const drawsOnFloor = tool === 'area' || tool === 'marquee' || tool === 'template';
  const geometry = useMemo(() => polygonGeometry(scene.environment.perimeter, 0), [scene.environment.perimeter]);
  useEffect(() => () => geometry.dispose(), [geometry]);
  const click = useCallback((event: ThreeEvent<MouseEvent>) => {
    event.stopPropagation();
    if (tool && tool !== 'post' && tool !== 'person' && tool !== 'belt') return;
    select(null);
    const pt = snapPoint({ x: event.point.x, z: event.point.z }, gridStep);
    onFloorPoint?.(pt);
  }, [gridStep, onFloorPoint, select, tool]);
  const areaPointerDown = (event: ScenePointerEvent) => {
    if (!drawsOnFloor) return;
    event.stopPropagation(); event.nativeEvent.stopImmediatePropagation();
    const target = event.target as unknown as PointerCaptureTarget;
    try { target.setPointerCapture(event.pointerId); } catch (error) {
      releasePointerCapture(target, event.pointerId);
      if (!(error instanceof Error && error.name === 'NotFoundError')) console.error('O navegador recusou a captura do desenho da área.', error);
      return;
    }
    const point = snapPoint({ x: event.point.x, z: event.point.z }, gridStep);
    setAreaGesture({ pointerId: event.pointerId, start: point, end: point, target });
    if (tool === 'template') onFloorPoint?.(point);
  };
  const areaPointerMove = (event: ScenePointerEvent) => {
    const gesture = areaGesture;
    if (!drawsOnFloor || !gesture || gesture.pointerId !== event.pointerId) return;
    event.stopPropagation();
    const end = snapPoint({ x: event.point.x, z: event.point.z }, gridStep);
    if (!pointInPolygon(end, scene.environment.perimeter)) return;
    if (tool === 'template') { if (end.x !== gesture.end.x || end.z !== gesture.end.z) onFloorPoint?.(end); }
    setAreaGesture({ ...gesture, end });
  };
  const areaFinish = (event: ScenePointerEvent, commit: boolean) => {
    const gesture = areaGesture;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    event.stopPropagation(); event.nativeEvent.stopImmediatePropagation();
    const end = snapPoint({ x: event.point.x, z: event.point.z }, gridStep);
    setAreaGesture(null);
    releasePointerCapture(gesture.target, event.pointerId);
    if (!commit || tool === 'template') return;
    const inside = pointInPolygon(end, scene.environment.perimeter);
    const dragged = Math.hypot(end.x - gesture.start.x, end.z - gesture.start.z) > 0.05;
    if (tool === 'marquee') {
      // Arrastou: seleciona o retângulo. Só tocou: o toque vale como toque no piso.
      if (dragged) onMarquee?.(gesture.start, end);
      else onFloorPoint?.(gesture.start);
      return;
    }
    if (inside && dragged) onAreaDraw?.(gesture.start, end);
  };
  const grid = useMemo(() => {
    if (gridStep === null) return null;
    const step = gridStep;
    const vertices: number[] = [];
    const startX = Math.floor(bounds.minX / step) * step;
    const endX = Math.ceil(bounds.maxX / step) * step;
    const startZ = Math.floor(bounds.minZ / step) * step;
    const endZ = Math.ceil(bounds.maxZ / step) * step;
    for (let x = startX; x <= endX + 1e-6; x += step) vertices.push(x, 0.006, startZ, x, 0.006, endZ);
    for (let z = startZ; z <= endZ + 1e-6; z += step) vertices.push(startX, 0.006, z, endX, 0.006, z);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    return geo;
  }, [bounds.maxX, bounds.maxZ, bounds.minX, bounds.minZ, gridStep]);
  useEffect(() => () => { grid?.dispose(); }, [grid]);
  return <group>
    <mesh onClick={click} onPointerDown={areaPointerDown} onPointerMove={areaPointerMove} onPointerUp={(event) => areaFinish(event, true)} onPointerCancel={(event) => areaFinish(event, false)} onLostPointerCapture={(event) => areaFinish(event, false)}>
      <primitive object={geometry} attach="geometry" />
      <meshStandardMaterial color={palette.floor} side={THREE.DoubleSide} />
    </mesh>
    {grid && <lineSegments raycast={() => null}><primitive object={grid} attach="geometry" /><lineBasicMaterial color={palette.line} transparent opacity={0.5} /></lineSegments>}
  </group>;
}

function FloorProjectorRegistration({ scene, register }: { scene: ProjectScene; register?: SceneViewerProps['onRegisterFloorProjector'] }) {
  const { camera, gl, raycaster } = useThree();
  const projector = useMemo<FloorProjector>(() => (clientX, clientY) => {
    const rect = gl.domElement.getBoundingClientRect();
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom || !rect.width || !rect.height) return null;
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc as never, camera);
    const direction = raycaster.ray.direction;
    if (Math.abs(direction.y) < 1e-8) return null;
    const distance = -raycaster.ray.origin.y / direction.y;
    if (distance < 0) return null;
    const xz = { x: raycaster.ray.origin.x + direction.x * distance, z: raycaster.ray.origin.z + direction.z * distance };
    return pointInPolygon(xz, scene.environment.perimeter) ? xz : null;
  }, [camera, gl.domElement, raycaster, scene.environment.perimeter]);
  useEffect(() => { register?.(projector); return () => register?.(null); }, [projector, register]);
  return null;
}

function DraftArea({ vertices }: { vertices: PointXZ[] }) {
  const geometry = useMemo(() => vertices.length >= 3 ? polygonGeometry(vertices, 0.025) : null, [vertices]);
  useEffect(() => () => geometry?.dispose(), [geometry]);
  const outline = useMemo(() => { const g = new THREE.BufferGeometry(); if (vertices.length) g.setFromPoints(vertices.map((p) => new THREE.Vector3(p.x, 0.04, p.z))); return g; }, [vertices]);
  useEffect(() => () => outline.dispose(), [outline]);
  return <group raycast={() => null}>
    {geometry && <mesh raycast={() => null}><primitive object={geometry} attach="geometry" /><meshBasicMaterial color={palette.alert} transparent opacity={0.3} side={THREE.DoubleSide} depthWrite={false} /></mesh>}
    {vertices.length > 1 && <lineLoop raycast={() => null}><primitive object={outline} attach="geometry" /><lineBasicMaterial color={palette.alert} /></lineLoop>}
  </group>;
}

/** Medida de cada fita, logo acima dela: a distância real entre os dois postes. */
const BELT_LABEL_LIFT_METERS = 0.14;

function DraftBelt({ from, to }: { from: Stanchion; to: Stanchion }) {
  const dx = to.position.x - from.position.x; const dz = to.position.z - from.position.z;
  const length = Math.hypot(dx, dz);
  const center: [number, number, number] = [(from.position.x + to.position.x) / 2, 0.72, (from.position.z + to.position.z) / 2];
  return <group>
    <mesh position={center} rotation={[0, -Math.atan2(dz, dx), 0]} raycast={() => null}>
      <boxGeometry args={[length, 0.035, 0.025]} /><meshBasicMaterial color={palette.green} transparent opacity={0.52} />
    </mesh>
    {length > 0 && <SceneLabel kind="dimension" text={`${length.toFixed(2)} m`} position={[center[0], center[1] + BELT_LABEL_LIFT_METERS, center[2]]} />}
  </group>;
}

function PlacementPreview({ preview, scene }: { preview: NonNullable<SceneViewerProps['placementPreview']>; scene: ProjectScene }) {
  if (preview.kind === 'post') return <group position={[preview.point.x, 0, preview.point.z]} raycast={() => null}>
    <mesh position={[0, 0.04, 0]}><cylinderGeometry args={[0.08, 0.08, 0.08, 20]} /><meshBasicMaterial color={palette.dark} transparent opacity={0.45} /></mesh>
    <mesh position={[0, 0.515, 0]}><cylinderGeometry args={[0.025, 0.03, 0.95, 12]} /><meshBasicMaterial color={palette.green} transparent opacity={0.48} /></mesh>
  </group>;
  return <mesh position={[preview.point.x, scene.simulation.personHeightMeters / 2, preview.point.z]} raycast={() => null}>
    <capsuleGeometry args={[scene.simulation.personRadiusMeters, Math.max(0.01, scene.simulation.personHeightMeters - scene.simulation.personRadiusMeters * 2), 6, 10]} />
    <meshBasicMaterial color={palette.person} transparent opacity={0.42} />
  </mesh>;
}

function createLabelTexture(text: string, kind: 'dimension' | 'area', selected: boolean) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Não foi possível criar o contexto 2D dos rótulos da cena.');
  const fontSize = 40;
  const paddingX = 18;
  const paddingY = 12;
  context.font = `${selected ? 700 : 400} ${fontSize}px Arial, sans-serif`;
  const textWidth = Math.ceil(context.measureText(text).width);
  canvas.width = textWidth + paddingX * 2;
  canvas.height = fontSize + paddingY * 2;
  context.font = `${selected ? 700 : 400} ${fontSize}px Arial, sans-serif`;
  context.textBaseline = 'middle';
  context.fillStyle = '#f8f6ef';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.strokeStyle = selected ? palette.dark : kind === 'dimension' ? palette.green : palette.alert;
  context.lineWidth = selected ? 6 : 3;
  context.strokeRect(context.lineWidth / 2, context.lineWidth / 2, canvas.width - context.lineWidth, canvas.height - context.lineWidth);
  context.fillStyle = palette.dark;
  context.fillText(text, paddingX, canvas.height / 2);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

function SceneLabel({ text, kind, selected = false, position }: { text: string; kind: 'dimension' | 'area'; selected?: boolean; position: [number, number, number] }) {
  const spriteRef = useRef<THREE.Sprite | null>(null);
  const worldPosition = useRef(new THREE.Vector3());
  const texture = useMemo(() => createLabelTexture(text, kind, selected), [kind, selected, text]);
  const material = useMemo(() => new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false, toneMapped: false }), [texture]);
  useEffect(() => () => { material.dispose(); texture.dispose(); }, [material, texture]);
  useFrame(({ camera: activeCamera, size: activeSize }) => {
    const sprite = spriteRef.current;
    if (!sprite) return;
    const height = worldUnitsPerPixel(activeCamera, activeSize.height, sprite.getWorldPosition(worldPosition.current)) * 19;
    const width = height * (texture.image.width / texture.image.height);
    if (Math.abs(sprite.scale.x - width) > 1e-4 || Math.abs(sprite.scale.y - height) > 1e-4) sprite.scale.set(width, height, 1);
  });
  return <sprite ref={spriteRef} position={position} raycast={() => null}>
    <primitive object={material} attach="material" />
  </sprite>;
}

function Walls({ scene, view }: { scene: ProjectScene; view: SceneViewerProps['view'] }) {
  const vertices = scene.environment.perimeter; const height = scene.environment.wallHeightMeters;
  const opacity = view === 'top' ? 0.16 : 0.26;
  return <group>{vertices.map((a, index) => {
    const b = vertices[(index + 1) % vertices.length]; const dx = b.x - a.x; const dz = b.z - a.z; const length = Math.hypot(dx, dz);
    if (!length) return null;
    return <mesh key={`wall-${index}`} position={[(a.x + b.x) / 2, height / 2, (a.z + b.z) / 2]} rotation={[0, -Math.atan2(dz, dx), 0]}>
      <boxGeometry args={[length, height, 0.12]} /><meshStandardMaterial color={palette.wall} transparent opacity={opacity} depthWrite={false} side={THREE.DoubleSide} />
    </mesh>;
  })}</group>;
}

function Dimensions({ scene }: { scene: ProjectScene }) {
  const vertices = scene.environment.perimeter;
  return <group>{vertices.map((a, index) => {
    const b = vertices[(index + 1) % vertices.length]; const length = Math.hypot(b.x - a.x, b.z - a.z);
    if (!length) return null;
    return <SceneLabel key={`dimension-${index}`} kind="dimension" text={`${length.toFixed(2)} m`} position={[(a.x + b.x) / 2, 0.045, (a.z + b.z) / 2]} />;
  })}</group>;
}

/** Cantos como aparecem durante o arraste de um canto (movido ou recém-inserido). */
function displayedAreaVertices(area: ProjectScene['restrictedAreas'][number], preview: DragPreview | null): PointXZ[] {
  const drag = preview?.selection.kind === 'area' && preview.selection.id === area.id ? preview.vertex : null;
  if (!drag) return area.vertices;
  if (drag.insert) return [...area.vertices.slice(0, drag.index + 1), drag.position, ...area.vertices.slice(drag.index + 1)];
  return area.vertices.map((vertex, index) => index === drag.index ? drag.position : vertex);
}

function AreaPolygon({ area, perimeter }: { area: ProjectScene['restrictedAreas'][number]; perimeter: PointXZ[] }) {
  const { selection, preview, multi, canDrag } = useSceneInteraction();
  const handlers = useEntityHandlers({ kind: 'area', id: area.id }, true);
  const singleSelected = selection?.kind === 'area' && selection.id === area.id;
  const selected = singleSelected || multi.has(area.id);
  const ownPreview = preview?.selection.kind === 'area' && preview.selection.id === area.id ? preview : null;
  const delta = ownPreview && !ownPreview.vertex ? ownPreview.delta : { x: 0, z: 0 };
  const vertices = useMemo(() => displayedAreaVertices(area, preview), [area, preview]);
  const geometry = useMemo(() => polygonGeometry(vertices, 0.018), [vertices]);
  useEffect(() => () => geometry.dispose(), [geometry]);
  const outline = useMemo(() => {
    const outlineGeometry = new THREE.BufferGeometry();
    outlineGeometry.setFromPoints(vertices.map((vertex) => new THREE.Vector3(vertex.x, 0.035, vertex.z)));
    return outlineGeometry;
  }, [vertices]);
  useEffect(() => () => outline.dispose(), [outline]);
  const label: [number, number, number] = [vertices.reduce((s, p) => s + p.x, 0) / vertices.length, 0.04, vertices.reduce((s, p) => s + p.z, 0) / vertices.length];

  // Distâncias externas até as paredes em planta ortogonal/retangular
  const distances = useMemo(() => selected ? calculateAreaDistances(vertices, perimeter) : null, [vertices, perimeter, selected]);

  const guideLines = useMemo(() => {
    if (!selected || !distances) return null;
    let minX = Infinity; let maxX = -Infinity;
    let minZ = Infinity; let maxZ = -Infinity;
    for (const v of vertices) {
      if (v.x < minX) minX = v.x;
      if (v.x > maxX) maxX = v.x;
      if (v.z < minZ) minZ = v.z;
      if (v.z > maxZ) maxZ = v.z;
    }
    const midX = (minX + maxX) / 2;
    const midZ = (minZ + maxZ) / 2;
    let perimMinX = Infinity; let perimMaxX = -Infinity;
    let perimMinZ = Infinity; let perimMaxZ = -Infinity;
    for (const v of perimeter) {
      if (v.x < perimMinX) perimMinX = v.x;
      if (v.x > perimMaxX) perimMaxX = v.x;
      if (v.z < perimMinZ) perimMinZ = v.z;
      if (v.z > perimMaxZ) perimMaxZ = v.z;
    }
    // Segmentos: midX de maxZ até perimMaxZ (norte), midX de minZ até perimMinZ (sul), midZ de maxX até perimMaxX (leste), midZ de minX até perimMinX (oeste)
    const pts = [
      new THREE.Vector3(midX, 0.03, maxZ), new THREE.Vector3(midX, 0.03, perimMaxZ),
      new THREE.Vector3(midX, 0.03, minZ), new THREE.Vector3(midX, 0.03, perimMinZ),
      new THREE.Vector3(maxX, 0.03, midZ), new THREE.Vector3(perimMaxX, 0.03, midZ),
      new THREE.Vector3(minX, 0.03, midZ), new THREE.Vector3(perimMinX, 0.03, midZ),
    ];
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    return {
      geo,
      northLabelPos: [midX, 0.05, (maxZ + perimMaxZ) / 2] as [number, number, number],
      southLabelPos: [midX, 0.05, (minZ + perimMinZ) / 2] as [number, number, number],
      eastLabelPos: [(maxX + perimMaxX) / 2, 0.05, midZ] as [number, number, number],
      westLabelPos: [(minX + perimMinX) / 2, 0.05, midZ] as [number, number, number],
    };
  }, [vertices, distances, perimeter, selected]);

  useEffect(() => () => { guideLines?.geo.dispose(); }, [guideLines]);

  return <group position={[delta.x, 0, delta.z]}>
    <mesh {...handlers}>
      <primitive object={geometry} attach="geometry" />
      {/* Vermelho translúcido; a posição recusada no arraste fica quase opaca. */}
      <meshBasicMaterial color={palette.alert} transparent opacity={ownPreview?.invalid ? 0.85 : selected ? 0.5 : 0.34} side={THREE.DoubleSide} depthWrite={false} />
    </mesh>
    <lineLoop raycast={() => null}><primitive object={outline} attach="geometry" /><lineBasicMaterial color={selected ? palette.dark : palette.alert} /></lineLoop>
    {singleSelected && canDrag && !multi.size && <AreaVertexHandles area={area} vertices={vertices} />}
    <SceneLabel kind="area" text={area.name} selected={selected} position={label} />
    {selected && guideLines && distances && (
      <group raycast={() => null}>
        <lineSegments raycast={() => null}><primitive object={guideLines.geo} attach="geometry" /><lineBasicMaterial color={palette.green} transparent opacity={0.65} /></lineSegments>
        <SceneLabel kind="dimension" text={`${distances.north.toFixed(2)} m`} position={guideLines.northLabelPos} />
        <SceneLabel kind="dimension" text={`${distances.south.toFixed(2)} m`} position={guideLines.southLabelPos} />
        <SceneLabel kind="dimension" text={`${distances.east.toFixed(2)} m`} position={guideLines.eastLabelPos} />
        <SceneLabel kind="dimension" text={`${distances.west.toFixed(2)} m`} position={guideLines.westLabelPos} />
      </group>
    )}
  </group>;
}

/** Alça com tamanho constante na tela; a esfera invisível maior facilita acertar o clique. */
function ScreenSizedHandle({ position, pixels, color, ring, handlers }: { position: PointXZ; pixels: number; color: string; ring: boolean; handlers: EntityHandlers }) {
  const groupRef = useRef<THREE.Group | null>(null);
  const worldPosition = useRef(new THREE.Vector3());
  useFrame(({ camera, size }) => {
    const group = groupRef.current;
    if (!group) return;
    const scale = worldUnitsPerPixel(camera, size.height, group.getWorldPosition(worldPosition.current)) * pixels;
    if (Math.abs(group.scale.x - scale) > 1e-5) group.scale.setScalar(scale);
  });
  return <group ref={groupRef} position={[position.x, 0.06, position.z]} {...handlers}>
    <mesh><sphereGeometry args={[1.9, 10, 8]} /><meshBasicMaterial transparent opacity={0} depthWrite={false} /></mesh>
    {ring
      ? <mesh rotation={[-Math.PI / 2, 0, 0]} raycast={() => null}><ringGeometry args={[0.55, 1, 20]} /><meshBasicMaterial color={color} side={THREE.DoubleSide} depthTest={false} /></mesh>
      : <mesh raycast={() => null}><sphereGeometry args={[1, 14, 10]} /><meshBasicMaterial color={color} depthTest={false} /></mesh>}
  </group>;
}

/** Cantos da área selecionada: arrastar um canto muda a forma; arrastar o círculo do meio de um lado cria um canto novo. */
function AreaVertexHandles({ area, vertices }: { area: ProjectScene['restrictedAreas'][number]; vertices: PointXZ[] }) {
  const { vertexHandlers } = useSceneInteraction();
  const original = area.vertices;
  return <group>
    {vertices.map((vertex, index) => <ScreenSizedHandle key={`corner-${index}`} position={vertex} pixels={7} color={palette.dark} ring={false}
      handlers={vertexHandlers(area.id, { index, insert: false }, original[index] ?? vertex)} />)}
    {vertices.length === original.length && original.map((vertex, index) => {
      const next = original[(index + 1) % original.length];
      const middle = { x: (vertex.x + next.x) / 2, z: (vertex.z + next.z) / 2 };
      return <ScreenSizedHandle key={`middle-${index}`} position={middle} pixels={6} color={palette.green} ring
        handlers={vertexHandlers(area.id, { index, insert: true }, middle)} />;
    })}
  </group>;
}

function Areas({ scene }: { scene: ProjectScene }) {
  return <group>{scene.restrictedAreas.map((area) => <AreaPolygon key={area.id} area={area} perimeter={scene.environment.perimeter} />)}</group>;
}

function ScreenPickTarget({ position, maxWorldSize }: { position: [number, number, number]; maxWorldSize: number }) {
  const { registerPickTarget } = useSceneInteraction();
  const spriteRef = useRef<THREE.Sprite | null>(null);
  const entry = useRef<PickTargetEntry>({ sprite: null, worldPosition: new THREE.Vector3(), maxWorldSize });
  entry.current.maxWorldSize = maxWorldSize;
  const setSprite = useCallback((sprite: THREE.Sprite | null) => { entry.current.sprite = sprite; }, []);
  useEffect(() => registerPickTarget(entry.current), [registerPickTarget]);
  return <sprite ref={setSprite} position={position} scale={[0.04, 0.04, 1]}>
    <spriteMaterial color="#ffffff" transparent opacity={0} depthWrite={false} />
  </sprite>;
}

function PostObject({ post, maxPickWorldSize }: { post: Stanchion; maxPickWorldSize: number }) {
  const { selection, preview, multi } = useSceneInteraction();
  const handlers = useEntityHandlers({ kind: 'post', id: post.id }, true);
  const selected = (selection?.kind === 'post' && selection.id === post.id) || multi.has(post.id);
  const own = preview?.selection.kind === 'post' && preview.selection.id === post.id ? preview : null;
  const delta = own ? own.delta : { x: 0, z: 0 };
  return <group position={[post.position.x + delta.x, 0, post.position.z + delta.z]} {...handlers}>
    <ScreenPickTarget position={[0, post.heightMeters / 2, 0]} maxWorldSize={maxPickWorldSize} />
    <mesh position={[0, 0.035, 0]}><cylinderGeometry args={[post.baseRadiusMeters, post.baseRadiusMeters, 0.07, 20]} /><meshStandardMaterial color={own?.invalid ? palette.alert : palette.dark} /></mesh>
    <mesh position={[0, post.heightMeters / 2, 0]}><cylinderGeometry args={[0.035, 0.045, post.heightMeters, 12]} /><meshStandardMaterial color={own?.invalid ? palette.alert : palette.green} /></mesh>
    {selected && <>
      <mesh position={[0, 0.085, 0]} rotation={[-Math.PI / 2, 0, 0]} raycast={() => null}><torusGeometry args={[post.baseRadiusMeters + 0.055, 0.025, 8, 24]} /><meshBasicMaterial color={palette.dark} /></mesh>
      <mesh position={[0, post.heightMeters + 0.13, 0]} raycast={() => null}><sphereGeometry args={[0.07, 12, 10]} /><meshBasicMaterial color={palette.dark} /></mesh>
    </>}
  </group>;
}

function BeltObject({ belt, from, to }: { belt: Belt; from: Stanchion; to: Stanchion }) {
  const { selection, multi } = useSceneInteraction();
  const handlers = useEntityHandlers({ kind: 'belt', id: belt.id });
  const selected = (selection?.kind === 'belt' && selection.id === belt.id) || multi.has(belt.id);
  const dx = to.position.x - from.position.x; const dz = to.position.z - from.position.z;
  const length = Math.hypot(dx, dz);
  const position: [number, number, number] = [(from.position.x + to.position.x) / 2, belt.heightMeters, (from.position.z + to.position.z) / 2];
  const rotation: [number, number, number] = [0, -Math.atan2(dz, dx), 0];
  return <group>
    <mesh {...handlers} position={position} rotation={rotation}>
      <boxGeometry args={[length, 0.035, 0.018]} /><meshStandardMaterial color={palette.green} />
      <mesh scale={[1, 4, 10]}><boxGeometry args={[length, 0.035, 0.018]} /><meshBasicMaterial transparent opacity={0} depthWrite={false} /></mesh>
      {selected && <mesh scale={[1.08, 1.8, 3]} raycast={() => null}><boxGeometry args={[length, 0.035, 0.018]} /><meshBasicMaterial color={palette.dark} wireframe depthTest={false} /></mesh>}
    </mesh>
    {length > 0 && <SceneLabel kind="dimension" selected={selected} text={`${length.toFixed(2)} m`} position={[position[0], belt.heightMeters + BELT_LABEL_LIFT_METERS, position[2]]} />}
  </group>;
}

function RouteObject({ route }: { route: ProjectScene['routes'][number] }) {
  const { selection } = useSceneInteraction();
  const handlers = useEntityHandlers({ kind: 'route', id: route.id });
  const selected = selection?.kind === 'route' && selection.id === route.id;
  return <group>{route.points.slice(1).map((point, index) => {
    const from = route.points[index]; const length = Math.hypot(point.x - from.x, point.z - from.z);
    const position: [number, number, number] = [(from.x + point.x) / 2, 0.025, (from.z + point.z) / 2];
    const rotation: [number, number, number] = [-Math.PI / 2, 0, Math.atan2(point.z - from.z, point.x - from.x)];
    return <group key={`${route.id}-${index}`} {...handlers} position={position} rotation={rotation}>
      {selected && <mesh raycast={() => null}><planeGeometry args={[length, 0.14]} /><meshBasicMaterial color={palette.dark} side={THREE.DoubleSide} /></mesh>}
      <mesh><planeGeometry args={[length, selected ? 0.07 : 0.055]} /><meshBasicMaterial color={palette.person} side={THREE.DoubleSide} /></mesh>
    </group>;
  })}
    {selected && route.points.map((point) => <group key={`route-handle-${route.id}-${point.id}`} {...handlers} position={[point.x, 0.05, point.z]} raycast={() => null}>
      <mesh><sphereGeometry args={[0.075, 12, 10]} /><meshBasicMaterial color={palette.dark} /></mesh>
      <mesh rotation={[-Math.PI / 2, 0, 0]}><ringGeometry args={[0.09, 0.115, 20]} /><meshBasicMaterial color={palette.dark} side={THREE.DoubleSide} /></mesh>
    </group>)}
  </group>;
}

// Mesma regra do domínio, para o arraste mostrar onde a pessoa vai parar:
// a primeira leva a fila; as demais ficam à distância do espaçamento da anterior.
/** Fila da pessoa e a posição dela nessa fila. */
function chainSlot(scene: ProjectScene, personId: string) {
  const queue = findQueueOf(scene, personId);
  return queue ? { queue, index: queue.personIds.indexOf(personId) } : null;
}

function personPreviewDelta(person: ProjectScene['people'][number], scene: ProjectScene, previous: ProjectScene['people'][number] | undefined, preview: DragPreview | null): PointXZ {
  if (preview?.selection.kind !== 'person') return { x: 0, z: 0 };
  const slot = chainSlot(scene, person.id);
  // Arrastar a primeira pessoa leva a fila dela inteira, e só ela.
  if (slot && preview.selection.id === slot.queue.personIds[0]) return preview.delta;
  if (preview.selection.id !== person.id) return { x: 0, z: 0 };
  if (!previous) return preview.delta;
  const dx = person.position.x + preview.delta.x - previous.position.x;
  const dz = person.position.z + preview.delta.z - previous.position.z;
  const distance = Math.hypot(dx, dz);
  if (distance < 1e-6) return { x: 0, z: 0 };
  const spacing = slot?.queue.spacingMeters ?? scene.simulation.spacingMeters;
  return { x: previous.position.x + (dx / distance) * spacing - person.position.x, z: previous.position.z + (dz / distance) * spacing - person.position.z };
}

function ChainGuide({ scene }: { scene: ProjectScene }) {
  const { selection } = useSceneInteraction();
  if (selection?.kind !== 'person') return null;
  const slot = chainSlot(scene, selection.id);
  if (!slot || slot.index < 1) return null;
  const previous = scene.people.find((item) => item.id === slot.queue.personIds[slot.index - 1]);
  if (!previous) return null;
  const radius = slot.queue.spacingMeters;
  return <mesh position={[previous.position.x, 0.03, previous.position.z]} rotation={[-Math.PI / 2, 0, 0]} raycast={() => null}>
    <ringGeometry args={[radius - 0.012, radius + 0.012, 64]} /><meshBasicMaterial color={palette.green} transparent opacity={0.6} side={THREE.DoubleSide} depthWrite={false} />
  </mesh>;
}

function PersonObject({ person, scene, maxPickWorldSize }: { person: ProjectScene['people'][number]; scene: ProjectScene; maxPickWorldSize: number }) {
  const { selection, onAppendPerson, preview, multi } = useSceneInteraction();
  const handlers = useEntityHandlers({ kind: 'person', id: person.id }, true);
  const selected = (selection?.kind === 'person' && selection.id === person.id) || multi.has(person.id);
  const slot = chainSlot(scene, person.id);
  const previous = slot && slot.index > 0 ? scene.people.find((item) => item.id === slot.queue.personIds[slot.index - 1]) : undefined;
  const delta = personPreviewDelta(person, scene, previous, preview);
  const invalid = preview?.invalid === true && preview.selection.kind === 'person' && (preview.selection.id === person.id || preview.selection.id === slot?.queue.personIds[0]);
  const spacing = slot?.queue.spacingMeters ?? scene.simulation.spacingMeters;
  const bodyColor = invalid ? palette.alert : palette.person;
  const height = scene.simulation.personHeightMeters;
  const radius = scene.simulation.personRadiusMeters;
  const headRadius = Math.min(radius * 0.38, height * 0.085);
  const legLength = height * 0.31;
  const legRadius = radius * 0.2;
  return <group position={[person.position.x + delta.x, 0, person.position.z + delta.z]} rotation={[0, person.yawRadians, 0]} {...handlers}>
    <ScreenPickTarget position={[0, height * 0.55, 0]} maxWorldSize={maxPickWorldSize} />
    {selected && <>
      <mesh position={[0, 0.035, 0]} rotation={[-Math.PI / 2, 0, 0]} raycast={() => null}><ringGeometry args={[scene.simulation.personRadiusMeters + 0.035, scene.simulation.personRadiusMeters + 0.075, 24]} /><meshBasicMaterial color={palette.dark} side={THREE.DoubleSide} /></mesh>
      <mesh position={[0, scene.simulation.personHeightMeters + 0.1, 0]} raycast={() => null}><sphereGeometry args={[0.07, 12, 10]} /><meshBasicMaterial color={palette.dark} /></mesh>
    </>}
    <mesh position={[0, height * 0.6, 0]} scale={[radius * 0.66, height * 0.19, radius * 0.46]}><sphereGeometry args={[1, 16, 12]} /><meshStandardMaterial color={bodyColor} /></mesh>
    <mesh position={[0, height * 0.385, 0]} scale={[radius * 0.48, height * 0.11, radius * 0.38]}><sphereGeometry args={[1, 14, 10]} /><meshStandardMaterial color={bodyColor} /></mesh>
    {[-1, 1].map((side) => <group key={`leg-${side}`}>
      <mesh position={[side * radius * 0.28, height * 0.23, 0]}><cylinderGeometry args={[legRadius, legRadius * 0.9, legLength, 10]} /><meshStandardMaterial color={palette.dark} /></mesh>
      <mesh position={[side * radius * 0.28, height * 0.045, radius * 0.18]}><boxGeometry args={[radius * 0.34, height * 0.07, radius * 0.42]} /><meshStandardMaterial color={palette.dark} /></mesh>
    </group>)}
    <mesh position={[0, height * 0.88, radius * 0.025]}><sphereGeometry args={[headRadius, 16, 12]} /><meshStandardMaterial color={palette.dark} /></mesh>
    <mesh position={[0, height * 0.61, radius * 0.455]}><boxGeometry args={[radius * 0.38, height * 0.035, radius * 0.025]} /><meshStandardMaterial color={palette.green} /></mesh>
    {slot?.index === 0 && scene.queues.length > 1 && <SceneLabel kind="dimension" selected={selected} text={slot.queue.name} position={[0, height + 0.35, 0]} />}
    {selected && onAppendPerson && <AppendPersonButton spacingMeters={spacing} heightMeters={height} onAppend={() => onAppendPerson(person.id)} />}
  </group>;
}

function QueueObjects({ scene }: { scene: ProjectScene }) {
  const { selection, onAppendPerson, preview } = useSceneInteraction();
  // As fitas seguem o poste que está sendo arrastado.
  const posts = useMemo(() => new Map<string, Stanchion>(scene.posts.map((post) => {
    const moving = preview?.selection.kind === 'post' && preview.selection.id === post.id;
    return [post.id, moving ? { ...post, position: { x: post.position.x + preview.delta.x, z: post.position.z + preview.delta.z } } : post];
  })), [preview, scene.posts]);
  const pickSizes = useMemo(() => {
    type PickPoint = { kind: 'post' | 'person' | 'append'; id: string; position: PointXZ };
    const cellSize = 1;
    const points: PickPoint[] = [];
    for (const post of scene.posts) points.push({ kind: 'post', id: post.id, position: post.position });
    for (const person of scene.people) {
      points.push({ kind: 'person', id: person.id, position: person.position });
      if (onAppendPerson && selection?.kind === 'person' && selection.id === person.id) {
        const spacing = findQueueOf(scene, person.id)?.spacingMeters ?? scene.simulation.spacingMeters;
        points.push({ kind: 'append', id: person.id, position: { x: person.position.x - Math.sin(person.yawRadians) * spacing, z: person.position.z - Math.cos(person.yawRadians) * spacing } });
      }
    }
    const grid = new Map<string, PickPoint[]>();
    for (const point of points) {
      const key = `${Math.floor(point.position.x / cellSize)},${Math.floor(point.position.z / cellSize)}`;
      const bucket = grid.get(key);
      if (bucket) bucket.push(point); else grid.set(key, [point]);
    }
    const postSizes = new Map<string, number>();
    const personSizes = new Map<string, number>();
    for (const point of points) {
      if (point.kind === 'append') continue;
      const cellX = Math.floor(point.position.x / cellSize);
      const cellZ = Math.floor(point.position.z / cellSize);
      let nearest = Infinity;
      let nearestAppend = Infinity;
      for (let dx = -1; dx <= 1; dx += 1) for (let dz = -1; dz <= 1; dz += 1) {
        const bucket = grid.get(`${cellX + dx},${cellZ + dz}`);
        if (!bucket) continue;
        for (const other of bucket) {
          if (other.kind === point.kind && other.id === point.id) continue;
          const distance = Math.hypot(other.position.x - point.position.x, other.position.z - point.position.z);
          nearest = Math.min(nearest, distance);
          if (other.kind === 'append') nearestAppend = Math.min(nearestAppend, distance);
        }
      }
      let maxSize = Number.isFinite(nearest) ? Math.min(0.85, nearest * 0.65) : 0.85;
      if (point.kind === 'person') maxSize = Math.min(maxSize, (findQueueOf(scene, point.id)?.spacingMeters ?? scene.simulation.spacingMeters) * 0.65);
      if (Number.isFinite(nearestAppend)) maxSize = Math.min(maxSize, Math.max(0, 2 * (nearestAppend - 0.21)));
      if (point.kind === 'post') postSizes.set(point.id, maxSize); else personSizes.set(point.id, maxSize);
    }
    return { posts: postSizes, people: personSizes };
  }, [onAppendPerson, scene, selection]);
  return <group>
    {scene.posts.map((post) => <PostObject key={post.id} post={post} maxPickWorldSize={pickSizes.posts.get(post.id) ?? 0.4} />)}
    {scene.belts.map((belt) => { const from = posts.get(belt.fromPostId); const to = posts.get(belt.toPostId); return from && to ? <BeltObject key={belt.id} belt={belt} from={from} to={to} /> : null; })}
    {scene.routes.map((route) => <RouteObject key={route.id} route={route} />)}
    <ChainGuide scene={scene} />
    {scene.people.map((person) => <PersonObject key={person.id} person={person} scene={scene} maxPickWorldSize={pickSizes.people.get(person.id) ?? 0.4} />)}
  </group>;
}

function PerimeterHandles({ scene }: { scene: ProjectScene }) {
  const { tool, perimeterHandlers, perimeterPreview } = useSceneInteraction();
  if (tool !== 'perimeter') return null;
  return <group>{scene.environment.perimeter.map((vertex) => {
    const handlers = perimeterHandlers(vertex.id, vertex);
    const position = perimeterPreview?.id === vertex.id ? perimeterPreview.position : vertex;
    return <mesh key={vertex.id} position={[position.x, 0.08, position.z]} {...handlers}>
      <sphereGeometry args={[0.12, 16, 12]} /><meshStandardMaterial color={palette.dark} />
      <mesh position={[0, 0.04, 0]} raycast={() => null}><sphereGeometry args={[0.17, 12, 10]} /><meshBasicMaterial color={palette.green} wireframe /></mesh>
    </mesh>;
  })}</group>;
}

function ViewControls({ view, center, width, depth, wallHeight, disabled, controlsRef, cameraAction, selectedPosition }: { view: SceneViewerProps['view']; center: [number, number, number]; width: number; depth: number; wallHeight: number; disabled: boolean; controlsRef: { current: OrbitControlsImpl | null }; cameraAction?: SceneViewerProps['cameraAction']; selectedPosition?: PointXZ | null }) {
  const { camera, size, invalidate } = useThree();
  const lastCameraActionId = useRef<number | null>(null);
  const lastFraming = useRef<string | null>(null);
  useEffect(() => {
    // Só a altura mudou (bandeja do mobile): mantém a vista que a pessoa escolheu.
    const framing = [view, ...center, width, depth, wallHeight, size.width].join('|');
    if (lastFraming.current === framing) return;
    lastFraming.current = framing;
    const aspect = Math.max(0.2, size.width / Math.max(size.height, 1));
    const verticalHalfFov = THREE.MathUtils.degToRad((camera instanceof THREE.PerspectiveCamera ? camera.fov : 42) / 2);
    const horizontalHalfFov = Math.atan(Math.tan(verticalHalfFov) * aspect);
    const diagonal = Math.hypot(width, depth);
    const distance = view === 'top'
      ? Math.max(depth / (2 * Math.tan(verticalHalfFov)), width / (2 * Math.tan(horizontalHalfFov))) * 1.2
      : Math.max(diagonal / (2 * Math.tan(horizontalHalfFov)), (diagonal * 0.55 + wallHeight) / (2 * Math.tan(verticalHalfFov))) * 1.25;
    if (view === 'top') camera.up.set(0, 0, -1);
    else camera.up.set(0, 1, 0);
    camera.position.set(center[0] + (view === 'top' ? 0 : distance * 0.58), center[1] + (view === 'top' ? distance : distance * 0.58), center[2] + (view === 'top' ? 0.001 : distance * 0.58));
    camera.lookAt(...center);
    camera.updateProjectionMatrix();
    controlsRef.current?.target.set(...center);
    controlsRef.current?.update();
    invalidate();
  }, [camera, center, depth, invalidate, size.height, size.width, view, wallHeight, width]);
  useEffect(() => {
    if (!cameraAction) return;
    const controls = controlsRef.current;
    if (!controls) return;
    if (lastCameraActionId.current === cameraAction.id) return;
    lastCameraActionId.current = cameraAction.id;
    const offset = camera.position.clone().sub(controls.target);
    const target = controls.target;
    const unit = Math.max(width, depth, 1) * 0.08;
    switch (cameraAction.type) {
      case 'rotate-left': if (view === 'top') camera.up.applyAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 12); else offset.applyAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 12); break;
      case 'rotate-right': if (view === 'top') camera.up.applyAxisAngle(new THREE.Vector3(0, 1, 0), -Math.PI / 12); else offset.applyAxisAngle(new THREE.Vector3(0, 1, 0), -Math.PI / 12); break;
      case 'tilt-up': offset.applyAxisAngle(new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion), -Math.PI / 36); break;
      case 'tilt-down': offset.applyAxisAngle(new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion), Math.PI / 36); break;
      case 'zoom-in': offset.multiplyScalar(0.86); break;
      case 'zoom-out': offset.multiplyScalar(1.16); break;
      case 'pan-left': target.add(new THREE.Vector3(-1, 0, 0).applyQuaternion(camera.quaternion).setY(0).normalize().multiplyScalar(unit)); break;
      case 'pan-right': target.add(new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion).setY(0).normalize().multiplyScalar(unit)); break;
      case 'pan-up': target.add(new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion).setY(0).normalize().multiplyScalar(unit)); break;
      case 'pan-down': target.add(new THREE.Vector3(0, -1, 0).applyQuaternion(camera.quaternion).setY(0).normalize().multiplyScalar(unit)); break;
      case 'center-selection':
        if (selectedPosition) {
          const shift = new THREE.Vector3(selectedPosition.x - target.x, 0, selectedPosition.z - target.z);
          target.add(shift);
          camera.position.add(shift);
        }
        break;
      case 'center-bounds':
      case 'reset':
        if (view === 'top') camera.up.set(0, 0, -1); else camera.up.set(0, 1, 0);
        {
          const aspect = Math.max(0.2, size.width / Math.max(size.height, 1));
          const verticalHalfFov = THREE.MathUtils.degToRad((camera instanceof THREE.PerspectiveCamera ? camera.fov : 42) / 2);
          const horizontalHalfFov = Math.atan(Math.tan(verticalHalfFov) * aspect);
          const diagonal = Math.hypot(width, depth);
          const distance = view === 'top'
            ? Math.max(depth / (2 * Math.tan(verticalHalfFov)), width / (2 * Math.tan(horizontalHalfFov))) * 1.2
            : Math.max(diagonal / (2 * Math.tan(horizontalHalfFov)), (diagonal * 0.55 + wallHeight) / (2 * Math.tan(verticalHalfFov))) * 1.25;
          camera.position.set(center[0] + (view === 'top' ? 0 : distance * 0.58), center[1] + (view === 'top' ? distance : distance * 0.58), center[2] + (view === 'top' ? 0.001 : distance * 0.58));
        }
        target.set(...center);
        break;
    }
    if (cameraAction.type !== 'reset' && cameraAction.type !== 'center-bounds' && cameraAction.type !== 'center-selection') {
      camera.position.copy(target).add(offset);
    }
    camera.lookAt(target);
    camera.updateProjectionMatrix();
    controls.update();
    invalidate();
  }, [camera, cameraAction?.id, cameraAction?.type, center, controlsRef, depth, invalidate, selectedPosition, size.height, size.width, view, wallHeight, width]);
  const span = Math.max(width, depth, wallHeight, 1);
  return <OrbitControls ref={controlsRef} target={center} makeDefault enabled={!disabled} enableRotate={view !== 'top'} enableDamping={false} minDistance={Math.max(0.5, span * 0.12)} maxDistance={span * 10} />;
}

/** Modelo em prévia: translúcido, não recebe toques (o piso embaixo recebe o arraste). */
function GhostLayout({ ghost, scene }: { ghost: NonNullable<SceneViewerProps['ghost']>; scene: ProjectScene }) {
  const color = ghost.invalid ? palette.alert : palette.green;
  const posts = new Map(ghost.posts.map((post) => [post.id, post]));
  const height = scene.simulation.personHeightMeters;
  const radius = scene.simulation.personRadiusMeters;
  return <group raycast={() => null}>
    {ghost.posts.map((post) => <group key={post.id} position={[post.position.x, 0, post.position.z]}>
      <mesh position={[0, 0.035, 0]} raycast={() => null}><cylinderGeometry args={[post.baseRadiusMeters, post.baseRadiusMeters, 0.07, 16]} /><meshBasicMaterial color={color} transparent opacity={0.55} depthWrite={false} /></mesh>
      <mesh position={[0, post.heightMeters / 2, 0]} raycast={() => null}><cylinderGeometry args={[0.035, 0.045, post.heightMeters, 10]} /><meshBasicMaterial color={color} transparent opacity={0.55} depthWrite={false} /></mesh>
    </group>)}
    {ghost.belts.map((belt) => {
      const from = posts.get(belt.fromPostId); const to = posts.get(belt.toPostId);
      if (!from || !to) return null;
      const dx = to.position.x - from.position.x; const dz = to.position.z - from.position.z;
      return <mesh key={belt.id} position={[(from.position.x + to.position.x) / 2, belt.heightMeters, (from.position.z + to.position.z) / 2]} rotation={[0, -Math.atan2(dz, dx), 0]} raycast={() => null}>
        <boxGeometry args={[Math.hypot(dx, dz), 0.04, 0.025]} /><meshBasicMaterial color={color} transparent opacity={0.6} depthWrite={false} />
      </mesh>;
    })}
    {ghost.people.map((person) => <mesh key={person.id} position={[person.position.x, height / 2, person.position.z]} raycast={() => null}>
      <cylinderGeometry args={[radius * 0.6, radius * 0.6, height, 12]} /><meshBasicMaterial color={palette.person} transparent opacity={0.35} depthWrite={false} />
    </mesh>)}
  </group>;
}

function SceneContents({
  scene,
  view,
  interactionMode = 'edit',
  gridStep = 0.25,
  onFloorPoint,
  selection: controlledSelection,
  onSelectEntity,
  onMoveEntity,
  tool,
  cameraAction,
  onRegisterFloorProjector,
  placementPreview,
  draftArea,
  draftBelt,
  onAreaDraw,
  onMovePerimeterVertex,
  onAppendPerson,
  onAreaDistancesChange,
  showWalls = false,
  onMarquee,
  multiSelection,
  ghost,
  canMoveEntity,
  onEditAreaVertex,
  canEditAreaVertex,
}: SceneViewerProps) {
  const multi = useMemo(() => new Set(multiSelection ? [...multiSelection.posts, ...multiSelection.belts, ...multiSelection.areas, ...multiSelection.people] : []), [multiSelection]);
  const connected = useThree((state) => state.events.connected);
  const camera = useThree((state) => state.camera);
  const canvasElement = useThree((state) => state.gl.domElement);
  const [localSelection, setLocalSelection] = useState<EditorSelection | null>(null);
  const [preview, setPreview] = useState<DragPreview | null>(null);
  const [dragging, setDragging] = useState(false);
  const [areaGesture, setAreaGestureState] = useState<FloorGesture | null>(null);
  const [perimeterPreview, setPerimeterPreview] = useState<{ id: string; position: PointXZ } | null>(null);
  const dragSession = useRef<DragSession | null>(null);
  const perimeterSession = useRef<{ id: string; start: PointXZ; target: PointerCaptureTarget; pointerId: number } | null>(null);
  const areaGestureRef = useRef<FloorGesture | null>(null);
  const dragPointerIds = useRef(new Set<number>());
  const suppressedClickPointerIds = useRef(new Set<number>());
  const pickTargets = useRef(new Set<PickTargetEntry>());
  const controlsRef = useRef<OrbitControlsImpl | null>(null);
  const registerPickTarget = useCallback((entry: PickTargetEntry) => {
    pickTargets.current.add(entry);
    return () => { pickTargets.current.delete(entry); };
  }, []);
  const setAreaGesture = useCallback((gesture: FloorGesture | null) => {
    const previous = areaGestureRef.current;
    areaGestureRef.current = gesture;
    setAreaGestureState(gesture);
    if (gesture) { dragPointerIds.current.add(gesture.pointerId); setDragging(true); if (controlsRef.current) controlsRef.current.enabled = false; }
    else if (previous) { dragPointerIds.current.delete(previous.pointerId); suppressedClickPointerIds.current.add(previous.pointerId); setDragging(false); if (controlsRef.current) controlsRef.current.enabled = true; }
  }, []);
  const cancelDrag = useCallback((pointerId: number, releaseCapture: boolean) => {
    const wasDragPointer = dragPointerIds.current.delete(pointerId);
    if (wasDragPointer) suppressedClickPointerIds.current.add(pointerId);
    const session = dragSession.current;
    if (!session || session.pointerId !== pointerId) return wasDragPointer;

    // O arraste não usa captura de ponteiro; cancelar nunca grava.
    void releaseCapture;
    dragSession.current = null;
    setPreview(null);
    setDragging(false);
    canvasElement.style.cursor = '';
    if (controlsRef.current) controlsRef.current.enabled = true;
    return true;
  }, [canvasElement]);
  const cancelOtherGesture = useCallback((pointerId: number, releaseCapture: boolean) => {
    const area = areaGestureRef.current;
    if (area?.pointerId === pointerId) {
      areaGestureRef.current = null; setAreaGestureState(null); dragPointerIds.current.delete(pointerId); suppressedClickPointerIds.current.add(pointerId);
      setDragging(false);
      if (controlsRef.current) controlsRef.current.enabled = true;
      if (releaseCapture) releasePointerCapture(area.target, pointerId);
      return;
    }
    const perimeter = perimeterSession.current;
    if (perimeter?.pointerId === pointerId) {
      perimeterSession.current = null; setPerimeterPreview(null); dragPointerIds.current.delete(pointerId); suppressedClickPointerIds.current.add(pointerId);
      setDragging(false); if (controlsRef.current) controlsRef.current.enabled = true;
      if (releaseCapture) releasePointerCapture(perimeter.target, pointerId);
    }
  }, []);
  useEffect(() => {
    if (!connected) return;
    const onPointerDown = (event: PointerEvent) => {
      // A new physical sequence makes any missed compatibility click stale.
      suppressedClickPointerIds.current.delete(event.pointerId);
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (!dragPointerIds.current.has(event.pointerId)) return;
      // OrbitControls did not receive pointerdown for this drag. Keep its
      // unconditional pointercancel release from touching an unrelated gesture.
      event.stopImmediatePropagation();
      cancelDrag(event.pointerId, true); cancelOtherGesture(event.pointerId, true);
    };
    const onLostPointerCapture = (event: PointerEvent) => {
      cancelDrag(event.pointerId, false); cancelOtherGesture(event.pointerId, false);
    };
    const onPointerUp = (event: PointerEvent) => {
      if (!suppressedClickPointerIds.current.has(event.pointerId)) return;
      event.stopImmediatePropagation();
    };
    const onClick = (event: MouseEvent) => {
      const pointerId = 'pointerId' in event && typeof event.pointerId === 'number' ? event.pointerId : null;
      const suppressedId = pointerId !== null && suppressedClickPointerIds.current.has(pointerId)
        ? pointerId
        : pointerId === null && suppressedClickPointerIds.current.size === 1
          ? suppressedClickPointerIds.current.values().next().value ?? null
          : null;
      if (suppressedId === null) return;
      event.stopImmediatePropagation();
      suppressedClickPointerIds.current.delete(suppressedId);
    };
    connected.addEventListener('pointerdown', onPointerDown, true);
    connected.addEventListener('pointercancel', onPointerCancel, true);
    connected.addEventListener('lostpointercapture', onLostPointerCapture, true);
    connected.addEventListener('pointerup', onPointerUp, true);
    connected.addEventListener('click', onClick, true);
    return () => {
      connected.removeEventListener('pointerdown', onPointerDown, true);
      connected.removeEventListener('pointercancel', onPointerCancel, true);
      connected.removeEventListener('lostpointercapture', onLostPointerCapture, true);
      connected.removeEventListener('pointerup', onPointerUp, true);
      connected.removeEventListener('click', onClick, true);
    };
  }, [cancelDrag, cancelOtherGesture, connected]);
  const selection = controlledSelection !== undefined ? controlledSelection : localSelection;
  const select = useCallback((next: EditorSelection | null) => {
    setLocalSelection(next);
    onSelectEntity?.(next);
  }, [onSelectEntity]);
  const sceneRef = useRef(scene); sceneRef.current = scene;
  const latest = useRef({ gridStep, onMoveEntity, canMoveEntity, onEditAreaVertex, canEditAreaVertex });
  latest.current = { gridStep, onMoveEntity, canMoveEntity, onEditAreaVertex, canEditAreaVertex };
  const canDrag = interactionMode !== 'navigate' && tool !== 'belt' && tool !== 'marquee' && tool !== 'template' && tool !== 'perimeter';

  /** Ponto do piso (y = 0) sob o ponteiro, mesmo fora da planta. */
  const floorAt = useCallback((clientX: number, clientY: number): PointXZ | null => {
    const rect = canvasElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1), camera);
    const { origin, direction } = ray.ray;
    if (Math.abs(direction.y) < 1e-8) return null;
    const distance = -origin.y / direction.y;
    if (distance < 0) return null;
    return { x: origin.x + direction.x * distance, z: origin.z + direction.z * distance };
  }, [camera, canvasElement]);

  const isValidDrag = useCallback((session: DragSession, target: PointXZ, delta: PointXZ): boolean => {
    const { canMoveEntity: canMove, canEditAreaVertex: canEdit } = latest.current;
    if (session.vertex) return canEdit ? canEdit(session.selection.id, session.vertex.index, session.vertex.insert, target) : true;
    return canMove ? canMove(session.selection, delta) : true;
  }, []);

  const endDrag = useCallback((pointerId: number, commit: boolean) => {
    const session = dragSession.current;
    if (!session || session.pointerId !== pointerId) return;
    dragSession.current = null;
    dragPointerIds.current.delete(pointerId);
    // Um arraste não vira clique no piso (que desmarcaria ou criaria um poste).
    if (session.started) suppressedClickPointerIds.current.add(pointerId);
    setPreview(null);
    setDragging(false);
    canvasElement.style.cursor = '';
    if (controlsRef.current) controlsRef.current.enabled = true;
    if (!commit || !session.started) return;
    const moved = Math.abs(session.delta.x) > 1e-6 || Math.abs(session.delta.z) > 1e-6;
    if (!moved && !session.vertex?.insert) return;
    if (session.vertex) {
      const position = { x: session.anchor.x + session.delta.x, z: session.anchor.z + session.delta.z };
      latest.current.onEditAreaVertex?.(session.selection.id, session.vertex.index, session.vertex.insert, position);
    } else latest.current.onMoveEntity?.(session.selection, session.delta);
  }, [canvasElement]);

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const session = dragSession.current;
      if (!session || session.pointerId !== event.pointerId) return;
      if (!session.started) {
        if (Math.hypot(event.clientX - session.startClient.x, event.clientY - session.startClient.y) < DRAG_START_PIXELS) return;
        session.started = true;
        setDragging(true);
        canvasElement.style.cursor = 'grabbing';
      }
      const hit = floorAt(event.clientX, event.clientY);
      if (!hit) return;
      // Segue o ponteiro e encaixa na grade a posição final, não o deslocamento.
      const target = snapPoint({ x: session.anchor.x + hit.x - session.startFloor.x, z: session.anchor.z + hit.z - session.startFloor.z }, latest.current.gridStep ?? null);
      const delta = { x: target.x - session.anchor.x, z: target.z - session.anchor.z };
      session.delta = delta;
      setPreview((current) => current && current.selection.id === session.selection.id && current.delta.x === delta.x && current.delta.z === delta.z
        ? current
        : { selection: session.selection, delta, invalid: !isValidDrag(session, target, delta), vertex: session.vertex ? { ...session.vertex, position: target } : null });
    };
    const onUp = (event: PointerEvent) => endDrag(event.pointerId, true);
    const onCancel = (event: PointerEvent) => endDrag(event.pointerId, false);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !dragSession.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      endDrag(dragSession.current.pointerId, false);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [canvasElement, endDrag, floorAt, isValidDrag]);

  const beginDrag = useCallback((event: ScenePointerEvent, selection: EditorSelection, vertex: VertexDrag | null, anchor: PointXZ) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // OrbitControls escuta o mesmo elemento depois do R3F: este ponteiro não é dele.
    event.nativeEvent.stopImmediatePropagation();
    const startFloor = floorAt(event.clientX, event.clientY);
    if (!startFloor) return;
    dragPointerIds.current.add(event.pointerId);
    dragSession.current = { pointerId: event.pointerId, selection, vertex, startClient: { x: event.clientX, y: event.clientY }, startFloor, anchor, delta: { x: 0, z: 0 }, started: false };
    if (controlsRef.current) controlsRef.current.enabled = false;
  }, [floorAt]);

  /** Ponto que vai para a grade quando o item é arrastado. */
  const anchorOf = useCallback((entity: EditorSelection): PointXZ | null => {
    const current = sceneRef.current;
    if (entity.kind === 'post') return current.posts.find((post) => post.id === entity.id)?.position ?? null;
    if (entity.kind === 'person') return current.people.find((person) => person.id === entity.id)?.position ?? null;
    if (entity.kind === 'area') return current.restrictedAreas.find((area) => area.id === entity.id)?.vertices[0] ?? null;
    return null;
  }, []);

  const hover = useCallback((on: boolean) => {
    if (dragSession.current?.started) return;
    canvasElement.style.cursor = on ? 'grab' : '';
  }, [canvasElement]);

  const handlers = useCallback((entity: EditorSelection, draggable = false): EntityHandlers => {
    const stop = (event: ScenePointerEvent) => event.stopPropagation();
    const movable = draggable && canDrag;
    return {
      onPointerDown: (event: ScenePointerEvent) => {
        suppressedClickPointerIds.current.delete(event.pointerId);
        stop(event);
        select(entity);
        if (!movable) return;
        const anchor = anchorOf(entity);
        if (anchor) beginDrag(event, entity, null, anchor);
      },
      onPointerMove: stop,
      onPointerUp: stop,
      onPointerOver: (event: ScenePointerEvent) => { stop(event); if (movable) hover(true); },
      onPointerOut: () => { if (movable) hover(false); },
      onClick: (event: ThreeEvent<MouseEvent>) => event.stopPropagation(),
    };
  }, [anchorOf, beginDrag, canDrag, hover, select]);

  const vertexHandlers = useCallback((areaId: string, vertex: VertexDrag, anchor: PointXZ): EntityHandlers => {
    const stop = (event: ScenePointerEvent) => event.stopPropagation();
    const area: EditorSelection = { kind: 'area', id: areaId };
    return {
      onPointerDown: (event: ScenePointerEvent) => {
        suppressedClickPointerIds.current.delete(event.pointerId);
        stop(event);
        beginDrag(event, area, vertex, anchor);
      },
      onPointerMove: stop,
      onPointerUp: stop,
      onPointerOver: (event: ScenePointerEvent) => { stop(event); hover(true); },
      onPointerOut: () => hover(false),
      onClick: (event: ThreeEvent<MouseEvent>) => event.stopPropagation(),
    };
  }, [beginDrag, hover]);

  // Trocar para Navegar ou outra ferramenta no meio do arraste cancela.
  useEffect(() => {
    if (!canDrag && dragSession.current) endDrag(dragSession.current.pointerId, false);
    if (!canDrag) canvasElement.style.cursor = '';
  }, [canDrag, canvasElement, endDrag]);
  const perimeterHandlers = useCallback((id: string, original: PointXZ) => {
    const positionOnPlane = (event: ScenePointerEvent): PointXZ | null => {
      const { origin, direction } = event.ray;
      if (Math.abs(direction.y) < 1e-8) return null;
      const t = -origin.y / direction.y; if (t < 0) return null;
      return { x: origin.x + direction.x * t, z: origin.z + direction.z * t };
    };
    return {
      onPointerDown: (event: ScenePointerEvent) => {
        event.stopPropagation(); event.nativeEvent.stopImmediatePropagation();
        const target = event.target as unknown as PointerCaptureTarget;
        try { target.setPointerCapture(event.pointerId); } catch (error) {
          releasePointerCapture(target, event.pointerId);
          if (!(error instanceof Error && error.name === 'NotFoundError')) console.error('O navegador recusou a captura do canto da planta.', error);
          return;
        }
        perimeterSession.current = { id, start: original, target, pointerId: event.pointerId };
        dragPointerIds.current.add(event.pointerId); setDragging(true); if (controlsRef.current) controlsRef.current.enabled = false;
      },
      onPointerMove: (event: ScenePointerEvent) => {
        const active = perimeterSession.current; if (!active || active.pointerId !== event.pointerId) return;
        event.stopPropagation(); const point = positionOnPlane(event); if (point) setPerimeterPreview({ id, position: point });
      },
      onPointerUp: (event: ScenePointerEvent) => {
        const active = perimeterSession.current; if (!active || active.pointerId !== event.pointerId) return;
        event.stopPropagation(); event.nativeEvent.stopImmediatePropagation();
        const point = positionOnPlane(event); perimeterSession.current = null; setPerimeterPreview(null); dragPointerIds.current.delete(event.pointerId); suppressedClickPointerIds.current.add(event.pointerId); setDragging(false); if (controlsRef.current) controlsRef.current.enabled = true;
        releasePointerCapture(active.target, event.pointerId);
        if (point && Math.hypot(point.x - active.start.x, point.z - active.start.z) > 1e-5) onMovePerimeterVertex?.(id, point);
      },
      onPointerCancel: (event: ScenePointerEvent) => cancelOtherGesture(event.pointerId, true),
      onLostPointerCapture: (event: ScenePointerEvent) => cancelOtherGesture(event.pointerId, false),
    };
  }, [cancelOtherGesture, onMovePerimeterVertex]);
  const selectedPosition = useMemo<PointXZ | null>(() => {
    if (!selection) return null;
    if (selection.kind === 'post') {
      const p = scene.posts.find((post) => post.id === selection.id);
      return p ? p.position : null;
    }
    if (selection.kind === 'person') {
      const p = scene.people.find((person) => person.id === selection.id);
      return p ? p.position : null;
    }
    if (selection.kind === 'area') {
      const a = scene.restrictedAreas.find((area) => area.id === selection.id);
      if (!a || !a.vertices.length) return null;
      return {
        x: a.vertices.reduce((s, v) => s + v.x, 0) / a.vertices.length,
        z: a.vertices.reduce((s, v) => s + v.z, 0) / a.vertices.length,
      };
    }
    return null;
  }, [scene.people, scene.posts, scene.restrictedAreas, selection]);

  useEffect(() => {
    if (!onAreaDistancesChange) return;
    if (selection?.kind === 'area') {
      const a = scene.restrictedAreas.find((area) => area.id === selection.id);
      if (a) {
        const d = calculateAreaDistances(a.vertices, scene.environment.perimeter);
        if (d) {
          onAreaDistancesChange({ areaId: a.id, ...d });
          return;
        }
      }
    }
    onAreaDistancesChange(null);
  }, [onAreaDistancesChange, scene.environment.perimeter, scene.restrictedAreas, selection]);

  const interaction = useMemo<SceneInteraction>(
    () => ({
      selection,
      preview,
      dragging,
      controlsRef,
      select,
      handlers,
      vertexHandlers,
      canDrag,
      tool,
      interactionMode,
      gridStep,
      areaGesture,
      setAreaGesture,
      onAreaDraw,
      perimeterHandlers,
      perimeterPreview,
      onAppendPerson,
      registerPickTarget,
      multi,
      onMarquee,
    }),
    [
      selection,
      preview,
      dragging,
      controlsRef,
      select,
      handlers,
      vertexHandlers,
      canDrag,
      tool,
      interactionMode,
      gridStep,
      areaGesture,
      setAreaGesture,
      onAreaDraw,
      perimeterHandlers,
      perimeterPreview,
      onAppendPerson,
      registerPickTarget,
      multi,
      onMarquee,
    ],
  );
  useFrame(({ camera, size }) => {
    for (const target of pickTargets.current) {
      const sprite = target.sprite;
      if (!sprite) continue;
      const worldSize = Math.min(44 * worldUnitsPerPixel(camera, size.height, sprite.getWorldPosition(target.worldPosition)), target.maxWorldSize);
      if (Math.abs(sprite.scale.x - worldSize) > 1e-4 || Math.abs(sprite.scale.y - worldSize) > 1e-4) sprite.scale.set(worldSize, worldSize, 1);
    }
  });
  useEffect(() => () => {
    dragSession.current = null;
    dragPointerIds.current.clear();
    suppressedClickPointerIds.current.clear();
    const area = areaGestureRef.current; areaGestureRef.current = null;
    if (area) releasePointerCapture(area.target, area.pointerId);
    const perimeter = perimeterSession.current; perimeterSession.current = null;
    if (perimeter) releasePointerCapture(perimeter.target, perimeter.pointerId);
    if (controlsRef.current) controlsRef.current.enabled = true;
  }, []);
  const bounds = useMemo(() => boundsOf(scene), [scene]);
  const center = useMemo<[number, number, number]>(() => [(bounds.minX + bounds.maxX) / 2, 0, (bounds.minZ + bounds.maxZ) / 2], [bounds.maxX, bounds.maxZ, bounds.minX, bounds.minZ]);
  const width = bounds.maxX - bounds.minX; const depth = bounds.maxZ - bounds.minZ;
  const rectangleDraft = areaGesture && tool !== 'template' ? [areaGesture.start, { x: areaGesture.end.x, z: areaGesture.start.z }, areaGesture.end, { x: areaGesture.start.x, z: areaGesture.end.z }] : null;
  const selectedScenePosts = useMemo(() => new Map(scene.posts.map((post) => [post.id, post])), [scene.posts]);
  return <SceneInteractionContext.Provider value={interaction}>
    <color attach="background" args={['#f8f6ef']} />
    <ambientLight intensity={1.8} /><directionalLight position={[center[0] + width * 0.5, Math.max(width, depth), center[2] + depth * 0.5]} intensity={0.9} />
    <FloorProjectorRegistration scene={scene} register={onRegisterFloorProjector} />
    <Floor scene={scene} bounds={bounds} onFloorPoint={onFloorPoint} gridStep={gridStep} />{showWalls && <Walls scene={scene} view={view} />}<Dimensions scene={scene} /><Areas scene={scene} /><QueueObjects scene={scene} />
    <PerimeterHandles scene={scene} />
    {placementPreview && <PlacementPreview preview={placementPreview} scene={scene} />}
    {ghost && <GhostLayout ghost={ghost} scene={scene} />}
    {draftArea && <DraftArea vertices={draftArea} />}{rectangleDraft && <DraftArea vertices={rectangleDraft} />}
    {draftBelt && selectedScenePosts.has(draftBelt.fromPostId) && selectedScenePosts.has(draftBelt.toPostId) && <DraftBelt from={selectedScenePosts.get(draftBelt.fromPostId)!} to={selectedScenePosts.get(draftBelt.toPostId)!} />}
    <ViewControls view={view ?? 'perspective'} center={center} width={width} depth={depth} wallHeight={scene.environment.wallHeightMeters} disabled={dragging} controlsRef={controlsRef} cameraAction={cameraAction} selectedPosition={selectedPosition} />
  </SceneInteractionContext.Provider>;
}

class CanvasErrorBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Falha ao renderizar a cena 3D.', error, info.componentStack);
  }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

function WebGLFallback() { return <div role="status" style={{ display: 'grid', placeItems: 'center', minHeight: 0, height: '100%', padding: 24, color: palette.dark, background: palette.floor, border: '1px solid #c8c5b8', font: '14px Arial, sans-serif', textAlign: 'center' }}>Este navegador não conseguiu iniciar o WebGL. Abra a planta em um navegador com aceleração gráfica habilitada.</div>; }

export default function SceneViewer({ scene, view = 'perspective', className, ...sceneProps }: SceneViewerProps) {
  const ratio = typeof window === 'undefined' ? 1 : Math.min(window.devicePixelRatio || 1, 1.5);
  return <div className={className} style={{ width: '100%', height: '100%', minWidth: 0, minHeight: sceneProps.tool ? 0 : 300, position: 'relative', overflow: 'hidden', background: '#f8f6ef', touchAction: 'none' }}>
    <CanvasErrorBoundary fallback={<WebGLFallback />}>
    <Canvas dpr={ratio} frameloop="demand" camera={{ position: [0, 12, 12], fov: 42, near: 0.01, far: 10000 }} gl={{ antialias: true, alpha: false }} fallback="WebGL indisponível neste navegador.">
        <Suspense fallback={null}><SceneContents scene={scene} view={view} {...sceneProps} /></Suspense>
      </Canvas>
    </CanvasErrorBoundary>
  </div>;
}
