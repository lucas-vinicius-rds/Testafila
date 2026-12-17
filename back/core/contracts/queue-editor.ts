import type { Belt, EntityId, PersonPlacement, PointXZ, ProjectScene, QueueRoute, RestrictedArea, Stanchion } from './project.ts';

export interface EditorSelection { kind: 'area' | 'post' | 'belt' | 'route' | 'person'; id: EntityId }
export type QueueCommand =
  | { type: 'environment:vertex-move'; id: EntityId; position: PointXZ }
  | { type: 'environment:confirm'; confirmedAt: string }
  | { type: 'area:add'; area: RestrictedArea }
  | { type: 'area:update'; area: RestrictedArea }
  | { type: 'area:move'; id: EntityId; delta: PointXZ }
  | { type: 'area:rotate'; id: EntityId; angleRadians: number }
  | { type: 'area:remove'; id: EntityId }
  | { type: 'post:add'; post: Stanchion }
  | { type: 'post:move'; id: EntityId; position: PointXZ }
  | { type: 'post:remove'; id: EntityId }
  | { type: 'belt:add'; belt: Belt }
  | { type: 'belt:remove'; id: EntityId }
  | { type: 'route:set'; route: QueueRoute }
  | { type: 'route:remove'; id: EntityId }
  | { type: 'people:add'; routeId: EntityId; id: EntityId }
  | { type: 'people:fill'; routeId: EntityId; idPrefix: string }
  | { type: 'person:remove'; id: EntityId }
  /**
   * Começa uma fila nova com esta pessoa. Projeto sem fila ganha a primeira; com filas,
   * ganha mais uma. Sem queueId/name, recebe o próximo id e o nome "Fila N".
   */
  | { type: 'person:add'; person: PersonPlacement; queueId?: EntityId; name?: string }
  | { type: 'person:move'; id: EntityId; position: PointXZ }
  | { type: 'person:rotate'; id: EntityId; yawRadians: number }
  /**
   * Sempre atrás da última pessoa de uma fila: a de queueId, senão a fila de sourceId,
   * senão a última fila criada.
   */
  | { type: 'person:append'; id: EntityId; sourceId?: EntityId; queueId?: EntityId }
  /**
   * Acrescenta pessoas atrás da última da cadeia seguindo o corredor livre: segue em
   * frente e, diante de parede, área, poste, fita ou outra pessoa, vira o mínimo
   * necessário. Para em `maxPeople` novas pessoas ou quando não há mais espaço.
   * Sem queueId, completa a última fila criada.
   */
  | { type: 'queue:fill'; idPrefix: string; maxPeople?: number; queueId?: EntityId }
  /** Apaga uma fila inteira, com as suas pessoas. */
  | { type: 'queue:remove'; id: EntityId }
  | { type: 'queue:rename'; id: EntityId; name: string }
  /** Acrescenta postes, fitas e áreas de uma vez (um passo de desfazer): modelo de fila ou cópia. */
  | { type: 'layout:add'; posts: Stanchion[]; belts: Belt[]; areas?: RestrictedArea[] }
  /** Apaga vários itens num passo. Fitas presas a um poste apagado saem junto; a fila se fecha. */
  | { type: 'group:remove'; ids: GroupIds }
  /**
   * Gira em torno de `pivot` e depois desloca por `delta`, como um bloco rígido.
   * Pessoas só se movem com a fila inteira, para não quebrar o espaçamento.
   */
  | { type: 'group:transform'; ids: GroupIds; pivot: PointXZ; rotationRadians: number; delta: PointXZ }
  | { type: 'queue:convert-legacy' }
  | { type: 'people:clear'; routeId?: EntityId }
  /** Com queueId, muda só aquela fila; sem, muda todas e o padrão das próximas. */
  | { type: 'simulation:spacing'; spacingMeters: number; queueId?: EntityId };

/** Itens de uma seleção múltipla, por tipo. */
export interface GroupIds { posts: EntityId[]; belts: EntityId[]; areas: EntityId[]; people: EntityId[] }

export interface QueueValidation { valid: boolean; errors: string[] }
export interface QueueCommandResult extends QueueValidation { scene: ProjectScene }
export interface QueueHistory { past: ProjectScene[]; present: ProjectScene; future: ProjectScene[] }
export interface QueueHistoryResult extends QueueValidation { history: QueueHistory }
export type QueueMode = 'empty' | 'chain' | 'legacy';
export interface QueueStats { routeLengthMeters: number; peopleCount: number; capacity: number }

/** API de back/core/domain/queue/index.ts:
 * validateQueueScene(scene: ProjectScene): QueueValidation
 * applyQueueCommand(scene: ProjectScene, command: QueueCommand): QueueCommandResult
 * createQueueHistory(scene: ProjectScene): QueueHistory
 * executeQueueCommand(history: QueueHistory, command: QueueCommand): QueueHistoryResult
 * undoQueue(history: QueueHistory): QueueHistory
 * redoQueue(history: QueueHistory): QueueHistory
 * getQueueStats(scene: ProjectScene): QueueStats
 * getQueueMode(scene: ProjectScene): QueueMode
 * getChainPeople(scene: ProjectScene, queueId?: EntityId): PersonPlacement[]
 * getQueueChains(scene: ProjectScene): { queue: QueueChain; people: PersonPlacement[] }[]
 * findQueueOf(scene: ProjectScene, personId: EntityId): QueueChain | undefined
 * Comando inválido devolve a instância original; nenhuma mutação.
 */
