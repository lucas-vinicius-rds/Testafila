"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { Belt, PointXZ, ProjectScene, PersonPlacement, QueueChain, RestrictedArea, Stanchion, Vertex } from "@testafila/core/contracts/project";
import type { EditorSelection, GroupIds, QueueCommand, QueueHistory } from "@testafila/core/contracts/queue-editor";
import type {
  SceneViewerProps,
  CameraActionType,
  CanvasTool,
  FloorProjector,
  GridStepMeters,
  InteractionMode,
  AreaWallDistances
} from "@testafila/core/contracts/scene-viewer";
import {
  applyQueueCommand,
  createQueueHistory,
  executeQueueCommand,
  findQueueOf,
  getQueueMode,
  getQueueStats,
  redoQueue,
  undoQueue,
  validateQueueScene
} from "@testafila/core/domain/queue";
import { buildQueueTemplate, defaultQueueTemplate, type QueueTemplateParams } from "@testafila/core/domain/queue/templates";
import { queueErrorsForUser } from "./queue-errors";
import { QueueTemplatePanel } from "./queue-template-panel";
import { QueueList } from "./queue-list";
import { ScenePreview } from "./scene-preview";
import { UndoRedoBar } from "./undo-redo-bar";
import { ItemThumbnail } from "./item-thumbnail";
import { AreaInspector, BeltInspector, PersonInspector, PostInspector, RouteInspector } from "./selection-inspector";
import { defaultEditorPreferences, readEditorPreferences, saveEditorPreferences } from "../../shared/editor-preferences";
import { Check, Compass, HandPointing } from "@phosphor-icons/react/dist/ssr";

type EditorMode = "create" | "edit";
type Props = {
  initialScene: ProjectScene;
  mode: EditorMode;
  onSceneChange: (scene: ProjectScene) => void;
  onBack?: () => void;
  onContinue?: (scene: ProjectScene) => void;
  onSave?: (scene: ProjectScene) => void | Promise<void>;
};
type AreaDraft = { start: PointXZ; end: PointXZ };
/** Modelo em ajuste: aparece só como prévia translúcida até "Usar modelo". */
type TemplateDraft = { params: QueueTemplateParams; fill: boolean };
type TemplatePreview = { scene: ProjectScene | null; ghost: NonNullable<SceneViewerProps["ghost"]>; error: string };

function sceneCenter(scene: ProjectScene): PointXZ {
  const points = scene.environment.perimeter;
  const minX = Math.min(...points.map((p) => p.x)); const maxX = Math.max(...points.map((p) => p.x));
  const minZ = Math.min(...points.map((p) => p.z)); const maxZ = Math.max(...points.map((p) => p.z));
  return { x: (minX + maxX) / 2, z: (minZ + maxZ) / 2 };
}

/**
 * Calcula o modelo sobre a planta atual sem gravá-lo: devolve a cena resultante
 * (para "Usar modelo"), o que desenhar como prévia e, se não couber, o motivo.
 */
function previewTemplate(base: ProjectScene, draft: TemplateDraft): TemplatePreview {
  const layout = buildQueueTemplate(draft.params, newId);
  const added = applyQueueCommand(base, { type: "layout:add", posts: layout.posts, belts: layout.belts });
  if (!added.valid) {
    return {
      scene: null,
      ghost: { posts: layout.posts, belts: layout.belts, people: [], invalid: true },
      error: `O modelo não cabe aqui. ${queueErrorsForUser(added.errors, "").join(" ")} Arraste para outro lugar, gire ou diminua as medidas.`.trim(),
    };
  }
  let scene = added.scene;
  // O modelo com pessoas abre uma fila nova, ao lado das que já existem.
  if (draft.fill && getQueueMode(scene) !== "legacy") {
    const head: PersonPlacement = { id: newId("person"), routeId: null, distanceAlongRouteMeters: null, ...layout.head };
    const withHead = applyQueueCommand(scene, { type: "person:add", person: head });
    if (withHead.valid) {
      scene = withHead.scene;
      const filled = applyQueueCommand(scene, { type: "queue:fill", idPrefix: `${newId("person")}-` });
      if (filled.valid) scene = filled.scene;
    }
  }
  const existing = new Set(base.people.map((person) => person.id));
  return { scene, ghost: { posts: layout.posts, belts: layout.belts, people: scene.people.filter((person) => !existing.has(person.id)), invalid: false }, error: "" };
}

const selectionLabels: Record<EditorSelection["kind"], string> = { post: "Poste", person: "Pessoa", belt: "Fita", area: "Área restrita", route: "Percurso" };
const movedText: Record<EditorSelection["kind"], string> = { post: "Poste movido.", person: "Pessoa movida.", belt: "Fita movida.", area: "Área movida.", route: "Percurso movido." };

function newId(prefix: string): string { return `${prefix}-${crypto.randomUUID()}`; }
function groupSize(ids: GroupIds): number { return ids.posts.length + ids.belts.length + ids.areas.length + ids.people.length; }
function groupSummary(ids: GroupIds): string {
  const parts = [
    [ids.posts.length, "poste", "postes"], [ids.belts.length, "fita", "fitas"],
    [ids.areas.length, "área", "áreas"], [ids.people.length, "pessoa", "pessoas"],
  ] as const;
  return parts.filter(([count]) => count > 0).map(([count, one, many]) => `${count} ${count === 1 ? one : many}`).join(", ");
}
function formatMeters(value: number): string { return new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 }).format(value); }
function makeAreaVertices(start: PointXZ, end: PointXZ): Vertex[] {
  const minX = Math.min(start.x, end.x); const maxX = Math.max(start.x, end.x);
  const minZ = Math.min(start.z, end.z); const maxZ = Math.max(start.z, end.z);
  return [
    { id: newId("vertex"), x: minX, z: minZ }, { id: newId("vertex"), x: maxX, z: minZ },
    { id: newId("vertex"), x: maxX, z: maxZ }, { id: newId("vertex"), x: minX, z: maxZ },
  ];
}

export function QueueEditor({ initialScene, mode, onSceneChange, onBack, onContinue, onSave }: Props) {
  const [history, setHistory] = useState<QueueHistory>(() => createQueueHistory(initialScene));
  const [tool, setTool] = useState<CanvasTool>("post");
  const [interactionMode, setInteractionMode] = useState<InteractionMode>(defaultEditorPreferences.navigationMode);
  const [gridStep, setGridStep] = useState<GridStepMeters>(defaultEditorPreferences.gridStep);
  const [compactLayout, setCompactLayout] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [view, setView] = useState<"top" | "perspective">("top");
  const [selection, setSelection] = useState<EditorSelection | null>(null);
  /** Poste de onde sai a próxima fita; cada ligação passa a partir do poste recém-ligado. */
  const [pendingBelt, setPendingBelt] = useState<{ fromPostId: string } | null>(null);
  const [multiSelection, setMultiSelection] = useState<GroupIds | null>(null);
  const [groupMoveMode, setGroupMoveMode] = useState(false);
  const [areaDraft, setAreaDraft] = useState<AreaDraft | null>(null);
  const [areaName, setAreaName] = useState("Área restrita");
  const [areaDistances, setAreaDistances] = useState<AreaWallDistances | null>(null);
  const [projector, setProjector] = useState<FloorProjector | null>(null);
  const [placementPreview, setPlacementPreview] = useState<{ kind: "post" | "person"; point: PointXZ } | null>(null);
  const [moveSelectedMode, setMoveSelectedMode] = useState(false);
  const [templateDraft, setTemplateDraft] = useState<TemplateDraft | null>(null);
  /** Fila que recebe +1 e Preencher quando nenhuma pessoa está selecionada. */
  const [activeQueueId, setActiveQueueId] = useState<string | null>(null);
  const [cameraAction, setCameraAction] = useState<{ id: number; type: CameraActionType }>();
  const cameraActionId = useRef(0);
  const lastAppendAt = useRef(0);
  const palettePointer = useRef<{ pointerId: number; kind: "post" | "person"; x: number; y: number; moved: boolean } | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const scene = history.present;
  const validation = useMemo(() => validateQueueScene(scene), [scene]);
  const stats = useMemo(() => getQueueStats(scene), [scene]);
  const queueMode = useMemo(() => getQueueMode(scene), [scene]);
  const selectedPost = selection?.kind === "post" ? scene.posts.find((post) => post.id === selection.id) : undefined;
  const selectedPerson = selection?.kind === "person" ? scene.people.find((person) => person.id === selection.id) : undefined;
  const selectedArea = selection?.kind === "area" ? scene.restrictedAreas.find((area) => area.id === selection.id) : undefined;
  const selectedBelt = selection?.kind === "belt" ? scene.belts.find((belt) => belt.id === selection.id) : undefined;
  // A pessoa selecionada decide a fila; sem seleção vale a escolhida na lista, senão a última criada.
  const activeQueue: QueueChain | null = (selectedPerson ? findQueueOf(scene, selectedPerson.id) : undefined)
    ?? scene.queues.find((queue) => queue.id === activeQueueId)
    ?? scene.queues.at(-1)
    ?? null;
  const lastPersonId = activeQueue?.personIds.at(-1) ?? null;
  const showInspector = !compactLayout || inspectorOpen;

  useEffect(() => {
    const query = window.matchMedia("(max-width: 760px)");
    const update = () => setCompactLayout(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  // Lido depois da montagem para o HTML do servidor e o do cliente coincidirem.
  useEffect(() => {
    const preferences = readEditorPreferences();
    setGridStep(preferences.gridStep);
    setInteractionMode(preferences.navigationMode);
  }, []);

  useEffect(() => {
    if (tool !== "belt") setPendingBelt(null);
    if (tool !== "marquee") { setMultiSelection(null); setGroupMoveMode(false); }
  }, [tool]);

  useEffect(() => {
    setMoveSelectedMode(false);
  }, [selection]);

  const run = useCallback((command: QueueCommand, successText?: string): boolean => {
    const result = executeQueueCommand(history, command);
    if (!result.valid) {
      setError(queueErrorsForUser(result.errors, "Não foi possível aplicar essa alteração. Confira o espaço livre e tente novamente.").join(" "));
      setMessage("");
      return false;
    }
    if (result.history.present === history.present) {
      setError("A alteração não mudou a planta.");
      setMessage("");
      return false;
    }
    setHistory(result.history);
    setError("");
    setMessage(successText ?? "Alteração aplicada.");
    onSceneChange(result.history.present);
    return true;
  }, [history, onSceneChange]);

  const placePost = useCallback((point: PointXZ) => {
    const post: Stanchion = { id: newId("post"), position: point, heightMeters: 0.95, baseRadiusMeters: 0.08 };
    if (run({ type: "post:add", post }, "Poste adicionado.")) {
      setSelection({ kind: "post", id: post.id });
      setInspectorOpen(true);
    }
  }, [run]);

  const placePerson = useCallback((point: PointXZ) => {
    if (getQueueMode(scene) === "legacy") return;
    const first = scene.queues.length === 0;
    const person: PersonPlacement = {
      id: newId("person"),
      routeId: null,
      distanceAlongRouteMeters: null,
      position: point,
      yawRadians: 0,
    };
    if (run({ type: "person:add", person }, first ? "Início da fila definido. Gire se precisar e use +1." : "Nova fila criada. Gire se precisar e use +1 ou Preencher.")) {
      setSelection({ kind: "person", id: person.id });
      setActiveQueueId(null);
      setInspectorOpen(true);
      setTool("select");
    }
  }, [run, scene]);

  const templatePreview = useMemo(() => templateDraft ? previewTemplate(scene, templateDraft) : null, [scene, templateDraft]);

  const openTemplates = useCallback(() => {
    setSelection(null);
    setMultiSelection(null);
    setTool("template");
    setInteractionMode("edit");
    setInspectorOpen(true);
    setError("");
    setMessage("Arraste no piso para posicionar o modelo. Ele só entra na planta ao usar.");
    setTemplateDraft({ params: defaultQueueTemplate("zigzag", sceneCenter(scene)), fill: getQueueMode(scene) !== "legacy" });
  }, [scene]);

  const cancelTemplate = useCallback(() => {
    setTemplateDraft(null);
    setTool("select");
    setMessage("Modelo descartado.");
  }, []);

  const confirmTemplate = useCallback(() => {
    if (!templatePreview?.scene) return;
    const next: QueueHistory = { past: [...history.past, history.present], present: templatePreview.scene, future: [] };
    setHistory(next);
    onSceneChange(next.present);
    setTemplateDraft(null);
    setTool("select");
    setMessage("Modelo aplicado. Ajuste postes e fitas se precisar; desfazer remove o modelo inteiro.");
  }, [history, onSceneChange, templatePreview]);

  const selectInRectangle = useCallback((start: PointXZ, end: PointXZ) => {
    const minX = Math.min(start.x, end.x); const maxX = Math.max(start.x, end.x);
    const minZ = Math.min(start.z, end.z); const maxZ = Math.max(start.z, end.z);
    const inside = (p: PointXZ) => p.x >= minX && p.x <= maxX && p.z >= minZ && p.z <= maxZ;
    const postsById = new Map(scene.posts.map((post) => [post.id, post.position]));
    const posts = scene.posts.filter((post) => inside(post.position)).map((post) => post.id);
    const chosen = new Set(posts);
    const belts = scene.belts.filter((belt) => {
      if (chosen.has(belt.fromPostId) && chosen.has(belt.toPostId)) return true;
      const a = postsById.get(belt.fromPostId); const b = postsById.get(belt.toPostId);
      return Boolean(a && b && inside({ x: (a.x + b.x) / 2, z: (a.z + b.z) / 2 }));
    }).map((belt) => belt.id);
    const areas = scene.restrictedAreas.filter((area) => area.vertices.every(inside)).map((area) => area.id);
    const people = scene.people.filter((person) => inside(person.position)).map((person) => person.id);
    const ids = { posts, belts, areas, people };
    setSelection(null);
    setGroupMoveMode(false);
    if (!groupSize(ids)) { setMultiSelection(null); setMessage("Nenhum item dentro do retângulo."); return; }
    setMultiSelection(ids);
    setInspectorOpen(true);
    setError("");
    setMessage(`Selecionado: ${groupSummary(ids)}.`);
  }, [scene]);

  const handleFloorPoint = useCallback((point: PointXZ) => {
    if (interactionMode === "navigate") return;

    if (templateDraft) {
      setTemplateDraft({ ...templateDraft, params: { ...templateDraft.params, center: point } });
      return;
    }

    if (moveSelectedMode && selection) {
      if (selectedPost) run({ type: "post:move", id: selectedPost.id, position: point }, "Poste movido.");
      else if (selectedPerson) run({ type: "person:move", id: selectedPerson.id, position: point }, "Pessoa movida.");
      else if (selectedArea) {
        const count = selectedArea.vertices.length;
        const delta = {
          x: point.x - selectedArea.vertices.reduce((sum, vertex) => sum + vertex.x, 0) / count,
          z: point.z - selectedArea.vertices.reduce((sum, vertex) => sum + vertex.z, 0) / count,
        };
        run({ type: "area:move", id: selectedArea.id, delta }, "Área movida.");
      }
      setMoveSelectedMode(false);
      setSelection(selection); // o toque no piso desmarca; mover mantém o item em foco
      return;
    }
    if (tool === "post") placePost(point);
    else if (tool === "person") placePerson(point);
    else if (tool === "belt") placeLinkedPost(point);
    else if (tool === "marquee") {
      if (groupMoveMode && multiSelection) moveGroupTo(point);
      else setMultiSelection(null);
    }
  }, [interactionMode, moveSelectedMode, placePerson, placePost, run, selectedArea, selectedPerson, selectedPost, selection, templateDraft, tool, groupMoveMode, multiSelection, pendingBelt, scene]);

  const handleSelect = useCallback((next: EditorSelection | null) => {
    setSelection(next);
    if (next) setInspectorOpen(true);
    if (tool === "marquee" && next && next.kind !== "route") {
      // Na seleção múltipla, tocar num item inclui ou tira ele do grupo.
      const key = ({ post: "posts", belt: "belts", area: "areas", person: "people" } as const)[next.kind];
      const current = multiSelection ?? { posts: [], belts: [], areas: [], people: [] };
      const list = current[key];
      const updated = { ...current, [key]: list.includes(next.id) ? list.filter((id) => id !== next.id) : [...list, next.id] };
      setMultiSelection(groupSize(updated) ? updated : null);
      setSelection(null);
      setError("");
      return;
    }
    if (tool === "belt" && next?.kind === "post") {
      if (!pendingBelt) {
        setPendingBelt({ fromPostId: next.id });
        setMessage("Toque no próximo poste para ligar, ou no piso para criar um poste já ligado.");
      } else if (pendingBelt.fromPostId === next.id) {
        setPendingBelt(null);
        setMessage("Ligação encerrada. Toque num poste para começar outra.");
      } else if (scene.belts.some((belt) => (belt.fromPostId === pendingBelt.fromPostId && belt.toPostId === next.id) || (belt.toPostId === pendingBelt.fromPostId && belt.fromPostId === next.id))) {
        setPendingBelt({ fromPostId: next.id });
        setMessage("Esses postes já estavam ligados. Continue a partir deste.");
      } else {
        const belt: Belt = { id: newId("belt"), fromPostId: pendingBelt.fromPostId, toPostId: next.id, heightMeters: 0.86 };
        if (run({ type: "belt:add", belt }, "Fita ligada. Toque no próximo poste, ou de novo neste para parar.")) setPendingBelt({ fromPostId: next.id });
        else setSelection({ kind: "post", id: pendingBelt.fromPostId });
        return;
      }
    }
    setError("");
  }, [multiSelection, pendingBelt, run, scene.belts, tool]);

  /** Comando que desloca um item; o mesmo serve ao arraste, à validação durante o arraste e às setas. */
  const moveCommand = useCallback((entity: EditorSelection, delta: PointXZ): QueueCommand | null => {
    if (entity.kind === "post") {
      const item = scene.posts.find((post) => post.id === entity.id);
      return item ? { type: "post:move", id: item.id, position: { x: item.position.x + delta.x, z: item.position.z + delta.z } } : null;
    }
    if (entity.kind === "person") {
      const item = scene.people.find((person) => person.id === entity.id);
      return item ? { type: "person:move", id: item.id, position: { x: item.position.x + delta.x, z: item.position.z + delta.z } } : null;
    }
    if (entity.kind === "area") return { type: "area:move", id: entity.id, delta };
    return null;
  }, [scene]);

  const handleMove = useCallback((entity: EditorSelection, delta: PointXZ) => {
    const command = moveCommand(entity, delta);
    if (command) run(command, movedText[entity.kind]);
  }, [moveCommand, run]);

  const canMoveEntity = useCallback((entity: EditorSelection, delta: PointXZ) => {
    const command = moveCommand(entity, delta);
    return command ? applyQueueCommand(scene, command).valid : false;
  }, [moveCommand, scene]);

  /** Canto de área movido, ou um canto novo no meio de um lado. */
  const areaVertexCommand = useCallback((areaId: string, index: number, insert: boolean, position: PointXZ): QueueCommand | null => {
    const area = scene.restrictedAreas.find((item) => item.id === areaId);
    if (!area || !area.vertices[index]) return null;
    const vertices = insert
      ? [...area.vertices.slice(0, index + 1), { id: newId("vertex"), ...position }, ...area.vertices.slice(index + 1)]
      : area.vertices.map((vertex, i) => i === index ? { ...vertex, x: position.x, z: position.z } : vertex);
    return { type: "area:update", area: { ...area, vertices } };
  }, [scene]);

  const editAreaVertex = useCallback((areaId: string, index: number, insert: boolean, position: PointXZ) => {
    const command = areaVertexCommand(areaId, index, insert, position);
    if (command) run(command, insert ? "Canto acrescentado à área." : "Canto da área ajustado.");
  }, [areaVertexCommand, run]);

  const canEditAreaVertex = useCallback((areaId: string, index: number, insert: boolean, position: PointXZ) => {
    const command = areaVertexCommand(areaId, index, insert, position);
    return command ? applyQueueCommand(scene, command).valid : false;
  }, [areaVertexCommand, scene]);

  function removeAreaVertex(areaId: string, index: number) {
    const area = scene.restrictedAreas.find((item) => item.id === areaId);
    if (!area) return;
    if (area.vertices.length <= 3) { setError("A área precisa de pelo menos 3 cantos."); return; }
    run({ type: "area:update", area: { ...area, vertices: area.vertices.filter((_, i) => i !== index) } }, "Canto removido da área.");
  }

  function renameArea(area: RestrictedArea, name: string) {
    const trimmed = name.trim();
    if (!trimmed || trimmed === area.name) return;
    run({ type: "area:update", area: { ...area, name: trimmed.slice(0, 80) } }, "Nome da área atualizado.");
  }

  const registerProjector = useCallback((next: FloorProjector | null) => setProjector(() => next), []);
  const onAreaDraw = useCallback((start: PointXZ, end: PointXZ) => {
    setAreaDraft({ start, end });
    setTool("area");
    setInspectorOpen(true);
    setError("");
  }, []);

  const areaPreview = useMemo(() => areaDraft ? [
    { x: areaDraft.start.x, z: areaDraft.start.z }, { x: areaDraft.end.x, z: areaDraft.start.z },
    { x: areaDraft.end.x, z: areaDraft.end.z }, { x: areaDraft.start.x, z: areaDraft.end.z },
  ] : null, [areaDraft]);

  function confirmArea() {
    if (!areaDraft) return;
    const area: RestrictedArea = { id: newId("area"), name: areaName.trim() || "Área restrita", vertices: makeAreaVertices(areaDraft.start, areaDraft.end) };
    if (run({ type: "area:add", area }, "Área adicionada.")) {
      setAreaDraft(null);
      setAreaName("Área restrita");
    }
  }

  function groupPivot(ids: GroupIds): PointXZ | null {
    const postsById = new Map(scene.posts.map((post) => [post.id, post.position]));
    const points: PointXZ[] = [
      ...ids.posts.flatMap((id) => postsById.get(id) ?? []),
      ...scene.restrictedAreas.filter((area) => ids.areas.includes(area.id)).flatMap((area) => area.vertices),
      ...scene.people.filter((person) => ids.people.includes(person.id)).map((person) => person.position),
      ...scene.belts.filter((belt) => ids.belts.includes(belt.id)).flatMap((belt) => [postsById.get(belt.fromPostId), postsById.get(belt.toPostId)].filter((p): p is PointXZ => Boolean(p))),
    ];
    if (!points.length) return null;
    const xs = points.map((p) => p.x); const zs = points.map((p) => p.z);
    return { x: (Math.min(...xs) + Math.max(...xs)) / 2, z: (Math.min(...zs) + Math.max(...zs)) / 2 };
  }

  /** Fitas soltas na seleção levam junto os postes das pontas, para o bloco mover inteiro. */
  function movableIds(ids: GroupIds): GroupIds {
    const posts = new Set(ids.posts);
    for (const belt of scene.belts) if (ids.belts.includes(belt.id)) { posts.add(belt.fromPostId); posts.add(belt.toPostId); }
    return { ...ids, posts: [...posts] };
  }

  function transformGroup(rotationRadians: number, delta: PointXZ, text: string) {
    if (!multiSelection) return;
    const pivot = groupPivot(multiSelection);
    if (!pivot) return;
    run({ type: "group:transform", ids: movableIds(multiSelection), pivot, rotationRadians, delta }, text);
  }

  function moveGroupTo(point: PointXZ) {
    const pivot = multiSelection && groupPivot(multiSelection);
    if (!pivot) return;
    transformGroup(0, { x: point.x - pivot.x, z: point.z - pivot.z }, "Grupo movido.");
    setGroupMoveMode(false);
  }

  function nudgeGroup(dx: number, dz: number) {
    const step = gridStep ?? 0.25;
    transformGroup(0, { x: dx * step, z: dz * step }, "Grupo movido.");
  }

  function removeGroup() {
    if (!multiSelection) return;
    if (run({ type: "group:remove", ids: multiSelection }, `Apagado: ${groupSummary(multiSelection)}. Desfazer traz de volta.`)) {
      setMultiSelection(null);
      setGroupMoveMode(false);
    }
  }

  /** Copia postes, fitas e áreas ao lado do original, no primeiro lado onde couber. Pessoas não são copiadas. */
  function duplicateGroup() {
    if (!multiSelection) return;
    const ids = movableIds(multiSelection);
    const posts = scene.posts.filter((post) => ids.posts.includes(post.id));
    const areas = scene.restrictedAreas.filter((area) => ids.areas.includes(area.id));
    if (!posts.length && !areas.length) { setError("Só postes, fitas e áreas podem ser duplicados."); return; }
    const points = [...posts.map((post) => post.position), ...areas.flatMap((area) => area.vertices)];
    const width = Math.max(...points.map((p) => p.x)) - Math.min(...points.map((p) => p.x)) + 0.5;
    const depth = Math.max(...points.map((p) => p.z)) - Math.min(...points.map((p) => p.z)) + 0.5;
    const postIdSet = new Set(posts.map((post) => post.id));
    const belts = scene.belts.filter((belt) => postIdSet.has(belt.fromPostId) && postIdSet.has(belt.toPostId));
    for (const offset of [{ x: width, z: 0 }, { x: -width, z: 0 }, { x: 0, z: depth }, { x: 0, z: -depth }]) {
      const newIds = new Map(posts.map((post) => [post.id, newId("post")]));
      const copyPosts = posts.map((post) => ({ ...post, id: newIds.get(post.id)!, position: { x: post.position.x + offset.x, z: post.position.z + offset.z } }));
      const copyBelts = belts.map((belt) => ({ ...belt, id: newId("belt"), fromPostId: newIds.get(belt.fromPostId)!, toPostId: newIds.get(belt.toPostId)! }));
      const copyAreas = areas.map((area) => ({ ...area, id: newId("area"), vertices: area.vertices.map((vertex) => ({ id: newId("vertex"), x: vertex.x + offset.x, z: vertex.z + offset.z })) }));
      const command: QueueCommand = { type: "layout:add", posts: copyPosts, belts: copyBelts, areas: copyAreas };
      if (!applyQueueCommand(scene, command).valid) continue;
      run(command, multiSelection.people.length ? "Cópia criada ao lado; pessoas não são copiadas." : "Cópia criada ao lado e selecionada.");
      setMultiSelection({ posts: copyPosts.map((post) => post.id), belts: copyBelts.map((belt) => belt.id), areas: copyAreas.map((area) => area.id), people: [] });
      return;
    }
    setError("Não há espaço livre ao lado para a cópia. Mova o grupo ou abra espaço.");
  }

  /** Com a ferramenta de fita, o toque no piso cria um poste já ligado ao anterior. */
  function placeLinkedPost(point: PointXZ) {
    const post: Stanchion = { id: newId("post"), position: point, heightMeters: 0.95, baseRadiusMeters: 0.08 };
    const ok = pendingBelt
      ? run({ type: "layout:add", posts: [post], belts: [{ id: newId("belt"), fromPostId: pendingBelt.fromPostId, toPostId: post.id, heightMeters: 0.86 }] }, "Poste criado e ligado. Continue tocando no piso ou em outro poste.")
      : run({ type: "post:add", post }, "Poste criado. Toque no próximo ponto para ligar.");
    if (ok) {
      setPendingBelt({ fromPostId: post.id });
      setSelection({ kind: "post", id: post.id });
    }
  }

  function appendPerson() {
    const now = performance.now();
    if (now - lastAppendAt.current < 350) return;
    lastAppendAt.current = now;
    const id = newId("person");
    if (run({ type: "person:append", id, queueId: activeQueue?.id }, scene.queues.length > 1 && activeQueue ? `Pessoa adicionada ao fim da ${activeQueue.name}.` : "Pessoa adicionada ao fim da fila.")) {
      setSelection({ kind: "person", id });
      setInspectorOpen(true);
    }
  }

  function fillQueue() {
    if (!activeQueue) return;
    const before = activeQueue.personIds.length;
    const result = executeQueueCommand(history, { type: "queue:fill", idPrefix: `${newId("person")}-`, queueId: activeQueue.id });
    if (!result.valid) {
      setError(queueErrorsForUser(result.errors, "Não há espaço livre atrás da última pessoa.").join(" "));
      setMessage("");
      return;
    }
    setHistory(result.history);
    onSceneChange(result.history.present);
    const added = (result.history.present.queues.find((queue) => queue.id === activeQueue.id)?.personIds.length ?? before) - before;
    setError("");
    setMessage(added === 1 ? "1 pessoa adicionada seguindo a fila." : `${added} pessoas adicionadas seguindo a fila. Desfazer remove todas.`);
  }

  function startNewQueue() {
    setSelection(null);
    setMultiSelection(null);
    setTool("person");
    setInteractionMode("edit");
    setInspectorOpen(true);
    setError("");
    setMessage("Toque no piso onde a nova fila começa.");
  }

  function activateQueue(queue: QueueChain) {
    setActiveQueueId(queue.id);
    if (selectedPerson && !queue.personIds.includes(selectedPerson.id)) setSelection(null);
  }

  function renameQueue(queue: QueueChain, name: string) {
    run({ type: "queue:rename", id: queue.id, name }, "Nome da fila atualizado.");
  }

  function setQueueSpacing(queue: QueueChain, spacingMeters: number) {
    if (spacingMeters === queue.spacingMeters) return;
    run({ type: "simulation:spacing", spacingMeters, queueId: queue.id }, `Espaçamento atualizado na ${queue.name}.`);
  }

  function removeQueue(queue: QueueChain) {
    if (run({ type: "queue:remove", id: queue.id }, `${queue.name} apagada. Desfazer traz de volta.`)) {
      if (selectedPerson && queue.personIds.includes(selectedPerson.id)) setSelection(null);
      if (activeQueueId === queue.id) setActiveQueueId(null);
    }
  }

  function convertLegacyQueue() {
    setInspectorOpen(true);
    run({ type: "queue:convert-legacy" }, "Pessoas ligadas em fila. Use desfazer para voltar.");
  }

  function handlePerimeterVertexMove(id: string, position: PointXZ) {
    run({ type: "environment:vertex-move", id, position }, "Canto ajustado. Confirme a planta antes de salvar.");
  }

  function confirmEnvironment() {
    run({ type: "environment:confirm", confirmedAt: new Date().toISOString() }, "Planta confirmada.");
  }

  function sendCameraAction(type: CameraActionType) {
    cameraActionId.current += 1;
    setCameraAction({ id: cameraActionId.current, type });
  }

  function onPalettePointerDown(event: ReactPointerEvent<HTMLButtonElement>, kind: "post" | "person") {
    setTool(kind);
    setInteractionMode("edit");
    palettePointer.current = { pointerId: event.pointerId, kind, x: event.clientX, y: event.clientY, moved: false };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* pointer fallback */ }
  }

  function onPalettePointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    const active = palettePointer.current;
    if (!active || active.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - active.x, event.clientY - active.y) > 8) active.moved = true;
    if (active.moved) setPlacementPreview(projector?.(event.clientX, event.clientY) ? { kind: active.kind, point: projector(event.clientX, event.clientY)! } : null);
  }

  function onPalettePointerUp(event: ReactPointerEvent<HTMLButtonElement>) {
    const active = palettePointer.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const point = active.moved ? projector?.(event.clientX, event.clientY) ?? null : null;
    palettePointer.current = null;
    setPlacementPreview(null);
    if (point) {
      if (active.kind === "post") placePost(point);
      else placePerson(point);
    } else {
      setTool(active.kind);
    }
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* pointer fallback */ }
  }

  function cancelPalettePointer(event: ReactPointerEvent<HTMLButtonElement>) {
    if (palettePointer.current?.pointerId !== event.pointerId) return;
    palettePointer.current = null;
    setPlacementPreview(null);
  }

  function undo() {
    // Com um modelo em ajuste, desfazer descarta a prévia inteira.
    if (templateDraft) { cancelTemplate(); return; }
    if (history.past.length) {
      const next = undoQueue(history);
      setHistory(next);
      onSceneChange(next.present);
      setSelection(null);
      setError("");
      setMessage("Última alteração desfeita.");
    }
  }

  function redo() {
    if (!templateDraft && history.future.length) {
      const next = redoQueue(history);
      setHistory(next);
      onSceneChange(next.present);
      setSelection(null);
      setError("");
      setMessage("Alteração refeita.");
    }
  }

  function removeSelection() {
    if (!selection) return;
    if (selection.kind === "post") run({ type: "post:remove", id: selection.id }, "Poste removido junto com as fitas conectadas.");
    else if (selection.kind === "person") run({ type: "person:remove", id: selection.id }, "Pessoa removida.");
    else if (selection.kind === "belt") run({ type: "belt:remove", id: selection.id }, "Fita removida.");
    else if (selection.kind === "area") run({ type: "area:remove", id: selection.id }, "Área removida.");
    else if (selection.kind === "route") run({ type: "route:remove", id: selection.id }, "Percurso removido.");
    setSelection(null);
  }

  function updateSpacing(value: string) {
    const spacingMeters = Number(value);
    if (spacingMeters === scene.simulation.spacingMeters) return;
    run({ type: "simulation:spacing", spacingMeters }, "Espaçamento atualizado na fila inteira.");
  }

  async function continueOrSave() {
    if (!scene.environment.confirmedAt) {
      setError("Ajuste e confirme a planta antes de continuar.");
      setTool("perimeter");
      return;
    }
    if (!validation.valid) {
      setError(queueErrorsForUser(validation.errors, "Revise os itens destacados antes de continuar.").join(" "));
      return;
    }
    setSaving(true);
    setError("");
    try {
      if (mode === "edit") await onSave?.(scene);
      else onContinue?.(scene);
    } finally {
      setSaving(false);
    }
  }

  function nudgeSelection(dx: number, dz: number, step: number) {
    if (multiSelection) { transformGroup(0, { x: dx * step, z: dz * step }, "Grupo movido."); return; }
    if (!selection) return;
    const command = moveCommand(selection, { x: dx * step, z: dz * step });
    if (command) run(command, movedText[selection.kind]);
  }

  function rotateSelection(radians: number) {
    if (multiSelection) { transformGroup(radians, { x: 0, z: 0 }, "Grupo girado."); return; }
    if (selectedArea) run({ type: "area:rotate", id: selectedArea.id, angleRadians: radians }, "Área girada.");
    else if (selectedPerson) run({ type: "person:rotate", id: selectedPerson.id, yawRadians: selectedPerson.yawRadians + radians }, "Pessoa girada.");
  }

  /** Esc desfaz o passo mais recente em andamento, do mais específico ao mais geral. */
  function cancelCurrent() {
    if (moveSelectedMode) { setMoveSelectedMode(false); return; }
    if (groupMoveMode) { setGroupMoveMode(false); return; }
    if (templateDraft) { cancelTemplate(); return; }
    if (areaDraft) { setAreaDraft(null); return; }
    if (pendingBelt) { setPendingBelt(null); setMessage("Ligação encerrada."); return; }
    if (multiSelection) { setMultiSelection(null); return; }
    if (selection) { setSelection(null); return; }
    if (tool !== "select") setTool("select");
  }

  const shortcutRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  shortcutRef.current = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null;
    if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
    if (event.altKey) return;
    const key = event.key.toLowerCase();
    const command = event.ctrlKey || event.metaKey;
    if (command) {
      if (key === "z" && !event.shiftKey) { event.preventDefault(); undo(); }
      else if ((key === "z" && event.shiftKey) || key === "y") { event.preventDefault(); redo(); }
      else if (key === "d" && multiSelection) { event.preventDefault(); duplicateGroup(); }
      return;
    }
    if (key === "escape") { cancelCurrent(); return; }
    if (interactionMode === "navigate") return;
    if (key === "delete" || key === "backspace") {
      if (multiSelection) { event.preventDefault(); removeGroup(); }
      else if (selection) { event.preventDefault(); removeSelection(); }
      return;
    }
    if (key === "m") {
      if (multiSelection) { setGroupMoveMode((on) => !on); return; }
      if (selection && selection.kind !== "belt" && selection.kind !== "route") {
        setMoveSelectedMode((on) => !on);
        setMessage("Toque no piso onde o item deve ficar, ou arraste o item. Esc cancela.");
      }
      return;
    }
    if (key === "r") { rotateSelection(event.shiftKey ? -Math.PI / 12 : Math.PI / 12); return; }
    const arrows: Record<string, [number, number]> = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] };
    const arrow = arrows[key];
    if (arrow && (selection || multiSelection)) {
      event.preventDefault();
      nudgeSelection(arrow[0], arrow[1], event.shiftKey ? 1 : gridStep ?? 0.1);
    }
  };
  useEffect(() => {
    const listener = (event: KeyboardEvent) => shortcutRef.current(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const sceneElement = (
    <div className="scene-frame-container" style={{ position: "relative", width: "100%", height: "100%" }}>
      <ScenePreview
        scene={scene}
        view={view}
        selection={selection}
        interactionMode={interactionMode}
        gridStep={gridStep}
        onSelectEntity={handleSelect}
        onMoveEntity={handleMove}
        canMoveEntity={canMoveEntity}
        onEditAreaVertex={editAreaVertex}
        canEditAreaVertex={canEditAreaVertex}
        onFloorPoint={handleFloorPoint}
        // Com Mover ativo, o piso precisa aceitar o toque em qualquer ferramenta.
        tool={moveSelectedMode ? "post" : tool}
        cameraAction={cameraAction}
        onRegisterFloorProjector={registerProjector}
        placementPreview={placementPreview}
        draftArea={areaPreview}
        draftBelt={null}
        onAreaDraw={onAreaDraw}
        onMovePerimeterVertex={handlePerimeterVertexMove}
        onAreaDistancesChange={setAreaDistances}
        onAppendPerson={selectedPerson?.id === lastPersonId && lastPersonId !== null ? appendPerson : undefined}
        showWalls={false}
        ghost={templatePreview?.ghost ?? null}
        onMarquee={selectInRectangle}
        multiSelection={multiSelection}
      />
      <UndoRedoBar
        canUndo={history.past.length > 0}
        canRedo={history.future.length > 0}
        changeCount={history.past.length}
        onUndo={undo}
        onRedo={redo}
      />
    </div>
  );

  return (
    <section className="queue-editor visual-queue-editor" aria-label="Editor visual da fila">
      <div className="queue-workspace">
        <div className="queue-canvas-column">
          <div className="queue-canvas-toolbar">
            <div className="view-switch" role="group" aria-label="Ângulo da visualização">
              <button
                type="button"
                className={view === "top" ? "selected" : ""}
                onClick={() => setView("top")}
              >
                Planta
              </button>
              <button
                type="button"
                className={view === "perspective" ? "selected" : ""}
                onClick={() => setView("perspective")}
              >
                Perspectiva
              </button>
            </div>

            <div className="interaction-switch" role="group" aria-label="Modo de interação">
              <button
                type="button"
                className={interactionMode === "navigate" ? "selected" : ""}
                onClick={() => setInteractionMode("navigate")}
                title="Modo Navegar: mover e girar câmera sem arrastar objetos"
              >
                <Compass size={16} weight="bold" aria-hidden="true" />
                <span>Navegar</span>
              </button>
              <button
                type="button"
                className={interactionMode === "edit" ? "selected" : ""}
                onClick={() => setInteractionMode("edit")}
                title="Modo Editar: selecionar, posicionar e arrastar objetos"
              >
                <HandPointing size={16} weight="bold" aria-hidden="true" />
                <span>Editar</span>
              </button>
            </div>

            <div className="grid-selector">
              <label htmlFor="grid-step-select" className="sr-only">Grade</label>
              <select
                id="grid-step-select"
                value={gridStep === null ? "off" : String(gridStep)}
                onChange={(e) => {
                  const next = e.target.value === "off" ? null : (Number(e.target.value) as GridStepMeters);
                  setGridStep(next);
                  saveEditorPreferences({ gridStep: next });
                }}
                title="Passo da grade métrica"
              >
                <option value="0.1">Grade 0,10 m</option>
                <option value="0.25">Grade 0,25 m</option>
                <option value="0.5">Grade 0,50 m</option>
                <option value="1">Grade 1,00 m</option>
                <option value="off">Sem grade</option>
              </select>
            </div>

            {/* Indicador textual discreto — sem botão, borda ou fundo clicável */}
            <span
              className={validation.valid ? "status-indicator-valid" : "status-indicator-invalid"}
              role="status"
            >
              {validation.valid ? "• Pronta para salvar" : "• Revise a planta"}
            </span>
          </div>

          <div className="camera-quick-tools" role="toolbar" aria-label="Controles da câmera">
            <span>Câmera</span>
            {([
              ["rotate-left", "↶", "Girar à esquerda"],
              ["rotate-right", "↷", "Girar à direita"],
              ["tilt-up", "↑", "Inclinar para cima"],
              ["tilt-down", "↓", "Inclinar para baixo"],
              ["zoom-in", "+", "Aproximar"],
              ["zoom-out", "−", "Afastar"],
              ["pan-left", "←", "Mover à esquerda"],
              ["pan-right", "→", "Mover à direita"],
              ["center-bounds", "⌖", "Recentrar planta"],
              ["center-selection", "◎", "Focar seleção"],
              ["reset", "↺", "Repor vista"],
            ] as const).map(([action, icon, label]) => (
              <button
                key={action}
                type="button"
                title={label}
                aria-label={label}
                onClick={() => sendCameraAction(action)}
              >
                <span aria-hidden="true">{icon}</span>
                <small>{label.split(" ")[0]}</small>
              </button>
            ))}
          </div>

          {sceneElement}

          <div className="queue-canvas-foot">
            <span>{stats.peopleCount === 1 ? "1 pessoa" : `${formatMeters(stats.peopleCount)} pessoas`}</span>
            {scene.routes.length > 0 && <span>{formatMeters(stats.routeLengthMeters)} m em percursos</span>}
            {scene.queues.length > 1 && <span>{scene.queues.length} filas</span>}
            <span>{scene.restrictedAreas.length} áreas</span>
            {gridStep && <span>Grade {gridStep} m</span>}
          </div>
        </div>

        <aside
          className={showInspector ? "queue-bottom-tray inspector-open" : "queue-bottom-tray inspector-collapsed"}
          aria-label="Ferramentas e inspetor da fila"
        >
          <div className="mobile-tray-heading">
            <strong>
              {selection ? selectionLabels[selection.kind] : tool === "area" ? "Área restrita" : tool === "belt" ? "Fita" : tool === "person" ? "Fila" : "Poste"}
            </strong>
            <button
              type="button"
              className="button-quiet inspector-toggle"
              onClick={() => setInspectorOpen((open) => !open)}
              aria-expanded={showInspector}
            >
              {showInspector ? "Recolher" : "Ações"}
            </button>
          </div>

          <div className="tool-palette" role="toolbar" aria-label="Adicionar itens">
            <button
              type="button"
              className={tool === "post" ? "palette-item active" : "palette-item"}
              onClick={() => { setTool("post"); setInteractionMode("edit"); }}
              onPointerDown={(event) => onPalettePointerDown(event, "post")}
              onPointerMove={onPalettePointerMove}
              onPointerUp={onPalettePointerUp}
              onPointerCancel={cancelPalettePointer}
              onLostPointerCapture={cancelPalettePointer}
              aria-label="Selecionar ou arrastar poste para a planta"
            >
              <ItemThumbnail kind="post" />
              <span>Poste</span>
            </button>

            <button
              type="button"
              className={tool === "belt" ? "palette-item active" : "palette-item"}
              onClick={() => {
                // Um poste já selecionado vira o ponto de partida da fita.
                if (selection?.kind === "post") setPendingBelt({ fromPostId: selection.id });
                setTool("belt");
                setInteractionMode("edit");
              }}
              aria-label="Conectar postes com fita"
            >
              <ItemThumbnail kind="belt" />
              <span>Fita</span>
            </button>

            {templateDraft ? null : queueMode === "empty" || tool === "person" ? (
              <button
                type="button"
                className={tool === "person" ? "palette-item active" : "palette-item"}
                onClick={() => { setTool("person"); setInteractionMode("edit"); }}
                onPointerDown={(event) => onPalettePointerDown(event, "person")}
                onPointerMove={onPalettePointerMove}
                onPointerUp={onPalettePointerUp}
                onPointerCancel={cancelPalettePointer}
                onLostPointerCapture={cancelPalettePointer}
                aria-label={queueMode === "empty" ? "Posicionar início da fila" : "Posicionar início de uma nova fila"}
              >
                <ItemThumbnail kind="person" />
                <span>{queueMode === "empty" ? "Início da fila" : "Início da nova fila"}</span>
              </button>
            ) : (
              <button
                type="button"
                className="palette-item"
                onClick={queueMode === "chain" ? appendPerson : convertLegacyQueue}
                aria-label={queueMode === "chain" ? `Acrescentar uma pessoa no fim da ${activeQueue?.name ?? "fila"}` : "Ligar as pessoas soltas em uma fila"}
              >
                <ItemThumbnail kind="person" />
                <span>{queueMode === "chain" ? "+1 pessoa" : "Ligar fila"}</span>
              </button>
            )}

            {queueMode === "chain" && !templateDraft && tool !== "person" && (
              <button type="button" className="palette-item" onClick={fillQueue} aria-label={`Preencher a ${activeQueue?.name ?? "fila"} com pessoas atrás da última, seguindo o corredor`}>
                <ItemThumbnail kind="person" />
                <span>Preencher fila</span>
              </button>
            )}
          </div>

          {templateDraft ? (
            <QueueTemplatePanel
              params={templateDraft.params}
              canFill={queueMode !== "legacy"}
              fill={templateDraft.fill}
              error={templatePreview?.error ?? ""}
              peopleCount={templatePreview?.ghost.people.length ?? 0}
              onChange={(params) => setTemplateDraft({ ...templateDraft, params })}
              onFillChange={(fill) => setTemplateDraft({ ...templateDraft, fill })}
              onConfirm={confirmTemplate}
              onCancel={cancelTemplate}
            />
          ) : (
            <button type="button" className="tool-link area-quick-action" onClick={openTemplates}>
              Modelos de fila (reta, L, U, zigue-zague)
            </button>
          )}

          <button
            type="button"
            className={tool === "area" ? "tool-link selected area-quick-action" : "tool-link area-quick-action"}
            onClick={() => { setTool("area"); setAreaDraft(null); setInspectorOpen(true); setInteractionMode("edit"); }}
          >
            Área restrita
          </button>

          <button
            type="button"
            className={tool === "marquee" ? "tool-link selected area-quick-action" : "tool-link area-quick-action"}
            onClick={() => { setSelection(null); setTool(tool === "marquee" ? "select" : "marquee"); setInspectorOpen(true); setInteractionMode("edit"); }}
            aria-pressed={tool === "marquee"}
          >
            {tool === "marquee" ? "Sair da seleção de vários" : "Selecionar vários (arrastar retângulo)"}
          </button>

          <p className="tool-hint" aria-live="polite">
            {tool === "post"
              ? "Arraste um poste ou toque no piso para adicionar."
              : tool === "person"
              ? queueMode === "empty" ? "Toque no piso para definir o início da fila." : "Toque no piso para definir o início da nova fila. As outras filas não mudam."
              : tool === "belt"
              ? "Toque no primeiro poste e depois no segundo para ligar."
              : tool === "area"
              ? "Arraste no piso para desenhar o retângulo da área."
              : tool === "perimeter"
              ? "Arraste um canto para ajustar a planta."
              : tool === "marquee"
              ? "Seleção de vários: arraste um retângulo; toque num item para incluir ou tirar."
              : tool === "template"
              ? "Arraste no piso para posicionar o modelo."
              : queueMode === "legacy"
              ? "As pessoas deste projeto estão soltas. Use Ligar fila para interligá-las."
              : "Toque em qualquer objeto para ver ações e medidas."}
          </p>

          {!compactLayout && (
            <details className="editor-shortcuts">
              <summary>Atalhos de teclado</summary>
              <dl>
                <div><dt>Arrastar</dt><dd>mover o item (segue o mouse e encaixa na grade)</dd></div>
                <div><dt>Setas</dt><dd>ajustar a posição um passo da grade; com Shift, 1 m</dd></div>
                <div><dt>M</dt><dd>mover para o ponto clicado no piso</dd></div>
                <div><dt>Delete</dt><dd>apagar a seleção</dd></div>
                <div><dt>R / Shift+R</dt><dd>girar 15° (pessoa, área ou grupo)</dd></div>
                <div><dt>Ctrl+Z / Ctrl+Y</dt><dd>desfazer / refazer</dd></div>
                <div><dt>Ctrl+D</dt><dd>duplicar o grupo selecionado</dd></div>
                <div><dt>Esc</dt><dd>cancelar o arraste ou a ação em andamento</dd></div>
              </dl>
            </details>
          )}

          {areaDraft && (
            <div className="pending-area-actions" role="group" aria-label="Confirmar área desenhada">
              <span>Prévia da área</span>
              <label>
                Nome
                <input value={areaName} maxLength={80} onChange={(event) => setAreaName(event.target.value)} />
              </label>
              <button className="button-primary" type="button" onClick={confirmArea}>
                <Check size={16} weight="bold" aria-hidden="true" />
                <span>Usar área</span>
              </button>
              <button className="button-secondary" type="button" onClick={() => { setAreaDraft(null); setTool("area"); }}>
                Desenhar outra
              </button>
              <button className="button-quiet" type="button" onClick={() => { setAreaDraft(null); setTool("select"); }}>
                Cancelar
              </button>
            </div>
          )}

          {tool === "belt" && (
            <div className="pending-belt" aria-live="polite">
              <ItemThumbnail kind="belt" />
              <span>
                {!pendingBelt
                  ? "Toque num poste para começar, ou no piso para criar o primeiro."
                  : "Toque no próximo poste ou no piso. Toque de novo no mesmo poste para parar."}
              </span>
              {pendingBelt && (
                <button className="button-quiet" type="button" onClick={() => { setPendingBelt(null); setMessage("Ligação encerrada."); }}>
                  Parar
                </button>
              )}
            </div>
          )}

          {multiSelection && (
            <div className="group-panel" role="group" aria-label="Itens selecionados">
              <strong>{groupSummary(multiSelection)}</strong>
              {groupMoveMode && <p className="tool-hint">Toque no piso onde o centro do grupo deve ficar.</p>}
              <div className="group-actions">
                <button className={groupMoveMode ? "button-primary" : "button-secondary"} type="button" onClick={() => setGroupMoveMode((on) => !on)} aria-pressed={groupMoveMode}>Mover para…</button>
                <button className="button-secondary" type="button" onClick={duplicateGroup}>Duplicar</button>
                <button className="button-danger" type="button" onClick={removeGroup}>Apagar</button>
              </div>
              <div className="group-nudge" role="group" aria-label="Ajustar posição e giro">
                <button type="button" className="button-secondary" aria-label="Mover para a esquerda" onClick={() => nudgeGroup(-1, 0)}>←</button>
                <button type="button" className="button-secondary" aria-label="Mover para cima" onClick={() => nudgeGroup(0, -1)}>↑</button>
                <button type="button" className="button-secondary" aria-label="Mover para baixo" onClick={() => nudgeGroup(0, 1)}>↓</button>
                <button type="button" className="button-secondary" aria-label="Mover para a direita" onClick={() => nudgeGroup(1, 0)}>→</button>
                <button type="button" className="button-secondary" aria-label="Girar 15 graus no sentido anti-horário" onClick={() => transformGroup(Math.PI / 12, { x: 0, z: 0 }, "Grupo girado.")}>↺ 15°</button>
                <button type="button" className="button-secondary" aria-label="Girar 15 graus no sentido horário" onClick={() => transformGroup(-Math.PI / 12, { x: 0, z: 0 }, "Grupo girado.")}>↻ 15°</button>
                <button type="button" className="button-secondary" aria-label="Girar 90 graus no sentido horário" onClick={() => transformGroup(-Math.PI / 2, { x: 0, z: 0 }, "Grupo girado.")}>↻ 90°</button>
              </div>
              <button className="button-quiet" type="button" onClick={() => { setMultiSelection(null); setGroupMoveMode(false); }}>Limpar seleção</button>
            </div>
          )}

          {selectedPerson && (
            <PersonInspector
              key={selectedPerson.id}
              person={selectedPerson}
              scene={scene}
              moveActive={moveSelectedMode}
              onToggleMove={() => setMoveSelectedMode((current) => !current)}
              onRotate={(radians) => run({ type: "person:rotate", id: selectedPerson.id, yawRadians: selectedPerson.yawRadians + radians }, "Pessoa girada.")}
              onAppend={appendPerson}
              onClose={() => setSelection(null)}
              onDelete={removeSelection}
            />
          )}
          {selectedPost && tool !== "belt" && (
            <PostInspector
              key={selectedPost.id}
              post={selectedPost}
              moveActive={moveSelectedMode}
              onToggleMove={() => setMoveSelectedMode((current) => !current)}
              onConnect={() => {
                setTool("belt");
                setPendingBelt({ fromPostId: selectedPost.id });
                setMessage("Primeiro poste selecionado. Toque no segundo poste para ligar fita.");
              }}
              onClose={() => setSelection(null)}
              onDelete={removeSelection}
            />
          )}
          {selectedBelt && <BeltInspector key={selectedBelt.id} belt={selectedBelt} onClose={() => setSelection(null)} onDelete={removeSelection} />}
          {selectedArea && (
            <AreaInspector
              key={`${selectedArea.id}-${selectedArea.name}`}
              area={selectedArea}
              distances={areaDistances}
              moveActive={moveSelectedMode}
              onToggleMove={() => setMoveSelectedMode((current) => !current)}
              onRotate={(radians) => run({ type: "area:rotate", id: selectedArea.id, angleRadians: radians }, "Área girada.")}
              onRename={(name) => renameArea(selectedArea, name)}
              onRemoveVertex={(index) => removeAreaVertex(selectedArea.id, index)}
              onClose={() => setSelection(null)}
              onDelete={removeSelection}
            />
          )}
          {selection?.kind === "route" && <RouteInspector onClose={() => setSelection(null)} onDelete={removeSelection} />}

          {queueMode === "chain" && !templateDraft && (
            <QueueList
              queues={scene.queues}
              activeId={activeQueue?.id ?? null}
              onActivate={activateQueue}
              onRename={renameQueue}
              onSpacing={setQueueSpacing}
              onRemove={removeQueue}
              onNew={startNewQueue}
            />
          )}

          <div className="editor-utility-row">
            {queueMode === "chain" ? <span /> : (
              <label>
                Espaçamento da fila
                <select value={scene.simulation.spacingMeters} onChange={(event) => updateSpacing(event.target.value)}>
                  <option value="0.5">0,5 m (compacto)</option>
                  <option value="0.8">0,8 m (padrão)</option>
                  <option value="1">1,0 m (confortável)</option>
                </select>
              </label>
            )}
            <span>{scene.people.length} pessoas na planta</span>
          </div>

          <details className="editor-more-tools">
            <summary>Ajustes de Ambiente e Planta</summary>
            <div className="secondary-tools">
              <button
                type="button"
                className={tool === "area" ? "tool-link selected" : "tool-link"}
                onClick={() => { setTool("area"); setAreaDraft(null); setInteractionMode("edit"); }}
              >
                Desenhar área restrita
              </button>
              <button
                type="button"
                className={tool === "perimeter" ? "tool-link selected" : "tool-link"}
                onClick={() => { setTool("perimeter"); setInteractionMode("edit"); }}
              >
                Ajustar cantos da planta
              </button>
            </div>
            {scene.routes.length > 0 && (
              <div className="legacy-routes">
                <p>Este projeto contém rotas legadas compatíveis. O espaçamento também se aplica a elas.</p>
              </div>
            )}
          </details>

          {!validation.valid && (
            <ul className="queue-user-validation" role="status">
              {queueErrorsForUser(validation.errors, "Revise a planta antes de salvar.").map((item, index) => (
                <li key={`${index}-${item}`}>{item}</li>
              ))}
            </ul>
          )}

          {error && <p className="queue-error" role="alert">{error}</p>}
          {message && <p className="queue-message" role="status">{message}</p>}

          <div className="tray-actions">
            {onBack && (
              <button className="button-quiet" type="button" onClick={onBack}>
                Voltar às medidas
              </button>
            )}
            {scene.environment.confirmedAt ? (
              <button
                className="button-primary"
                type="button"
                onClick={() => void continueOrSave()}
                disabled={saving || !validation.valid}
              >
                {saving ? "Salvando…" : mode === "edit" ? "Salvar alterações" : "Nomear e salvar"}
              </button>
            ) : (
              <button className="button-primary" type="button" onClick={confirmEnvironment}>Confirmar planta</button>
            )}
          </div>
        </aside>
      </div>
    </section>
  );
}
