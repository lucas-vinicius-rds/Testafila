import type { ProjectScene, QueueChain } from '../../contracts/project.ts';

type ProjectSceneV2 = Omit<ProjectScene, 'schemaVersion' | 'queues'> & { schemaVersion: 2; queue: { personIds: string[] } };
type ProjectSceneV1 = Omit<ProjectScene, 'schemaVersion' | 'queues'> & { schemaVersion: 1 };

/** Id e nome da fila que um projeto de fila única passa a ter. */
export const FIRST_QUEUE_ID = 'fila-1';
export const FIRST_QUEUE_NAME = 'Fila 1';

/**
 * Converte uma cena salva para a versão atual, sem mutar a entrada.
 * v2 tinha uma fila só: ela vira a primeira fila da lista, com o espaçamento do projeto.
 * Pessoas de cenas v1 ficam fora de qualquer fila: a conversão delas é explícita
 * (`queue:convert-legacy`), nunca feita ao ler.
 */
export function migrateProjectScene(input: unknown): ProjectScene {
  const scene = input as { schemaVersion?: unknown } | null | undefined;
  if (scene?.schemaVersion === 3) return input as ProjectScene;
  if (scene?.schemaVersion === 2) {
    const { queue, ...rest } = input as ProjectSceneV2;
    const personIds = Array.isArray(queue?.personIds) ? queue.personIds : [];
    const queues: QueueChain[] = personIds.length
      ? [{ id: FIRST_QUEUE_ID, name: FIRST_QUEUE_NAME, spacingMeters: rest.simulation.spacingMeters, personIds: [...personIds] }]
      : [];
    return { ...rest, schemaVersion: 3, queues };
  }
  if (scene?.schemaVersion !== 1) throw new Error('Documento de cena incompatível');
  return { ...(input as ProjectSceneV1), schemaVersion: 3, queues: [] };
}
