import type { Belt, PersonPlacement, PointXZ, ProjectScene, Stanchion } from './project.ts';
import type { EditorSelection, GroupIds } from './queue-editor.ts';

/** `marquee`: arrastar um retângulo seleciona vários itens. `template`: tocar ou arrastar no piso move o modelo em prévia. */
export type CanvasTool = 'select' | 'post' | 'person' | 'belt' | 'area' | 'perimeter' | 'marquee' | 'template';
export type InteractionMode = 'navigate' | 'edit';
export type GridStepMeters = 0.1 | 0.25 | 0.5 | 1 | null;
export type CameraActionType =
  | 'rotate-left'
  | 'rotate-right'
  | 'tilt-up'
  | 'tilt-down'
  | 'zoom-in'
  | 'zoom-out'
  | 'pan-left'
  | 'pan-right'
  | 'pan-up'
  | 'pan-down'
  | 'center-bounds'
  | 'center-selection'
  | 'reset';
export type FloorProjector = (clientX: number, clientY: number) => PointXZ | null;

export interface AreaWallDistances {
  areaId: string;
  north: number; // +Z
  south: number; // -Z
  east: number;  // +X
  west: number;  // -X
}

/** Interface comum entre o fluxo guiado e a cena R3F. Coordenadas sempre métricas. */
export interface SceneViewerProps {
  scene: ProjectScene;
  view?: 'perspective' | 'top';
  className?: string;
  interactionMode?: InteractionMode;
  gridStep?: GridStepMeters;
  onFloorPoint?: (point: PointXZ) => void;
  selection?: EditorSelection | null;
  onSelectEntity?: (selection: EditorSelection | null) => void;
  /** Delta XZ em metros desde o início do arraste; aplicado somente ao soltar. */
  onMoveEntity?: (selection: EditorSelection, delta: PointXZ) => void;
  /** Durante o arraste: a posição seria aceita? Se não, o item aparece na cor de alerta. */
  canMoveEntity?: (selection: EditorSelection, delta: PointXZ) => boolean;
  /**
   * Canto de área arrastado e solto: move o canto `index`, ou, com `insert`,
   * cria um canto novo entre `index` e o seguinte.
   */
  onEditAreaVertex?: (areaId: string, index: number, insert: boolean, position: PointXZ) => void;
  canEditAreaVertex?: (areaId: string, index: number, insert: boolean, position: PointXZ) => boolean;
  tool?: CanvasTool;
  cameraAction?: { id: number; type: CameraActionType };
  onRegisterFloorProjector?: (projector: FloorProjector | null) => void;
  placementPreview?: { kind: 'post' | 'person'; point: PointXZ } | null;
  draftArea?: PointXZ[] | null;
  draftBelt?: { fromPostId: string; toPostId: string } | null;
  onAreaDraw?: (start: PointXZ, end: PointXZ) => void;
  onMovePerimeterVertex?: (id: string, position: PointXZ) => void;
  onAppendPerson?: (id: string) => void;
  onAreaDistancesChange?: (distances: AreaWallDistances | null) => void;
  showWalls?: boolean;
  /** Retângulo arrastado com a ferramenta `marquee`. */
  onMarquee?: (start: PointXZ, end: PointXZ) => void;
  /** Itens destacados por seleção múltipla. */
  multiSelection?: GroupIds | null;
  /** Prévia translúcida que ainda não está na planta; `invalid` pinta de alerta. */
  ghost?: { posts: Stanchion[]; belts: Belt[]; people: PersonPlacement[]; invalid: boolean } | null;
}
