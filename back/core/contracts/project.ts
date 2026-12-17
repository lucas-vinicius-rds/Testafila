/** Contrato da cena salva. Versões antigas passam por domain/queue/migration.ts. */
export type EntityId = string;
export type Meters = number; // Runtime: número finito; limites específicos por campo.
export interface PointXZ { x: Meters; z: Meters }
export interface Vertex extends PointXZ { id: EntityId }
export type MeasurementSource = 'manual' | 'calibrated' | 'webxr';

export interface MeasurementEvidence {
  source: MeasurementSource;
  recordedAt: string;
  // Derivado: máximo de 100 * abs(distância do modelo - measuredMeters) /
  // measuredMeters entre checks válidos. Sem checks, omitir; nunca assumir zero.
  // Referência medida deve ser finita e > 0; extremos distintos e existentes.
  // Não representa garantia de precisão nem incerteza do sensor.
  observedErrorPercent?: number;
  checks: Array<{ fromVertexId: EntityId; toVertexId: EntityId; measuredMeters: Meters }>;
}

export interface Environment {
  // Fechamento implícito último -> primeiro. Não repetir vértice final.
  perimeter: Vertex[];
  wallHeightMeters: Meters;
  measurement: MeasurementEvidence;
  confirmedAt: string | null;
}

export interface RestrictedArea {
  id: EntityId;
  name: string;
  vertices: Vertex[];
}

export interface Stanchion {
  id: EntityId;
  position: PointXZ;
  heightMeters: Meters;
  baseRadiusMeters: Meters;
}

export interface Belt {
  id: EntityId;
  fromPostId: EntityId;
  toPostId: EntityId;
  heightMeters: Meters;
}

export interface QueueRoute {
  id: EntityId;
  // Percurso das pessoas, independente das barreiras (fitas).
  points: Vertex[];
}

/**
 * Uma fila do projeto. Um projeto pode ter várias, cada uma com o seu espaçamento.
 * Nenhuma fila fica vazia: ao sair a última pessoa, a fila deixa de existir.
 */
export interface QueueChain {
  id: EntityId;
  name: string;
  // Distância entre vizinhos desta fila: 0,5, 0,8 ou 1 m.
  spacingMeters: Meters;
  // Ordem da fila: índice 0 é a primeira pessoa. Vizinhos no array são vinculados.
  personIds: EntityId[];
}

export interface PersonPlacement {
  id: EntityId;
  // null/null = pessoa da cadeia ou livre legada; string/número = percurso legado.
  routeId: EntityId | null;
  distanceAlongRouteMeters: Meters | null;
  // Para percurso, cache validado no servidor; nos demais, posição e yaw são a fonte.
  // Frente da pessoa: (sin yaw, cos yaw). Yaw 0 olha para +Z.
  position: PointXZ;
  yawRadians: number;
}

export interface ProjectScene {
  schemaVersion: 3;
  units: 'meters';
  coordinateSystem: 'right-handed-y-up-xz-floor';
  environment: Environment;
  restrictedAreas: RestrictedArea[];
  posts: Stanchion[];
  belts: Belt[];
  routes: QueueRoute[];
  // Sem filas e com pessoas em people = projeto legado, ainda não convertido.
  queues: QueueChain[];
  people: PersonPlacement[];
  simulation: {
    // Espaçamento padrão de filas novas e dos percursos legados.
    spacingMeters: Meters;
    personHeightMeters: Meters;
    personRadiusMeters: Meters;
    clearanceMeters: Meters;
  };
}

export interface SavedProject {
  id: EntityId;
  ownerId: EntityId; // Somente servidor atribui.
  name: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  scene: ProjectScene;
  previewKey: string | null;
}

export interface SaveProjectInput {
  name: string;
  scene: ProjectScene;
  // null para criação; atualização exige revisão atual do banco.
  expectedRevision: number | null;
}

/** Apenas memória da sessão; não integrar ao SavedProject. Escala sempre 1. */
export interface SessionAlignment {
  sessionId: string;
  projectId: EntityId;
  yawRadians: number;
  translation: { x: Meters; y: Meters; z: Meters };
  // Dois pares distintos ajustam translação/yaw; terceiro par independente confere.
  correspondences: Array<{
    project: PointXZ;
    session: { x: Meters; y: Meters; z: Meters };
    purpose: 'fit' | 'check';
  }>;
  // Derivado em XZ após a transformação, sobre TODOS os pares.
  maxResidualMeters: Meters;
  // Política aprovada após validação em aparelho; não inventar valores padrão.
  tolerance: {
    policyId: string;
    maxResidualMeters: Meters;
    maxDimensionErrorPercent: number;
  };
  // Índices de correspondências. Distâncias XZ; todas devem passar na tolerância.
  // originalMeters > 0; erro = 100 * abs(observed - original) / original.
  dimensionChecks: Array<{
    fromCorrespondenceIndex: number;
    toCorrespondenceIndex: number;
    originalMeters: Meters;
    observedMeters: Meters;
    errorPercent: number;
  }>;
  // Só confirmar com >= 2 fit + >= 1 check, resíduos e dimensões aprovados.
  // Cache de diagnósticos deve ser recalculado; não confiar em valores recebidos.
  confirmedAt: string;
}
