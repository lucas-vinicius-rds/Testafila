import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRectangleEnvironment } from '../../domain/environment.ts';
import { applyQueueCommand, getChainPeople } from '../../domain/queue/index.ts';
import type { ProjectScene } from '../../contracts/project.ts';
import type { GroupIds, QueueCommand } from '../../contracts/queue-editor.ts';

const none: GroupIds = { posts: [], belts: [], areas: [], people: [] };

function base(): ProjectScene {
  return {
    schemaVersion: 2, units: 'meters', coordinateSystem: 'right-handed-y-up-xz-floor',
    environment: createRectangleEnvironment({ widthMeters: 12, depthMeters: 10 }),
    restrictedAreas: [{ id: 'a', name: 'Caixa', vertices: [{ id: 'v1', x: 8, z: 1 }, { id: 'v2', x: 9, z: 1 }, { id: 'v3', x: 9, z: 2 }, { id: 'v4', x: 8, z: 2 }] }],
    posts: [
      { id: 'p1', position: { x: 2, z: 2 }, heightMeters: 0.95, baseRadiusMeters: 0.08 },
      { id: 'p2', position: { x: 4, z: 2 }, heightMeters: 0.95, baseRadiusMeters: 0.08 },
      { id: 'p3', position: { x: 6, z: 2 }, heightMeters: 0.95, baseRadiusMeters: 0.08 },
    ],
    belts: [
      { id: 'b1', fromPostId: 'p1', toPostId: 'p2', heightMeters: 0.86 },
      { id: 'b2', fromPostId: 'p2', toPostId: 'p3', heightMeters: 0.86 },
    ],
    routes: [],
    queue: { personIds: [] },
    people: [],
    simulation: { spacingMeters: 0.8, personHeightMeters: 1.7, personRadiusMeters: 0.22, clearanceMeters: 0.05 },
  };
}

function apply(scene: ProjectScene, command: QueueCommand): ProjectScene {
  const result = applyQueueCommand(scene, command);
  assert.deepEqual(result.errors, [], command.type);
  return result.scene;
}

function withChain(): ProjectScene {
  let scene = apply(base(), { type: 'person:add', person: { id: 'h', routeId: null, distanceAlongRouteMeters: null, position: { x: 5, z: 6 }, yawRadians: Math.PI / 2 } });
  scene = apply(scene, { type: 'person:append', id: 'q1' });
  return apply(scene, { type: 'person:append', id: 'q2' });
}

describe('group:remove', () => {
  it('removes posts with their belts, areas and people in one step', () => {
    const scene = apply(withChain(), { type: 'group:remove', ids: { posts: ['p2'], belts: [], areas: ['a'], people: ['q1'] } });
    assert.deepEqual(scene.posts.map((p) => p.id), ['p1', 'p3']);
    assert.equal(scene.belts.length, 0);
    assert.equal(scene.restrictedAreas.length, 0);
    // A fila se fecha: q2 ocupa o lugar de q1.
    const chain = getChainPeople(scene);
    assert.deepEqual(chain.map((p) => p.id), ['h', 'q2']);
    assert.ok(Math.abs(chain[1]!.position.x - 4.2) < 1e-9);
  });

  it('refuses an empty selection', () => {
    assert.equal(applyQueueCommand(base(), { type: 'group:remove', ids: none }).valid, false);
  });
});

describe('group:transform', () => {
  it('moves posts and areas rigidly; belts follow their posts', () => {
    const scene = apply(base(), { type: 'group:transform', ids: { ...none, posts: ['p1', 'p2', 'p3'], areas: ['a'] }, pivot: { x: 0, z: 0 }, rotationRadians: 0, delta: { x: 0, z: 3 } });
    assert.deepEqual(scene.posts.map((p) => p.position.z), [5, 5, 5]);
    assert.deepEqual(scene.restrictedAreas[0]!.vertices.map((v) => v.z), [4, 4, 5, 5]);
    assert.equal(scene.belts.length, 2);
  });

  it('turns around the pivot and keeps the chain spacing and facing', () => {
    const scene = apply(withChain(), { type: 'group:transform', ids: { ...none, people: ['h', 'q1', 'q2'] }, pivot: { x: 5, z: 6 }, rotationRadians: Math.PI / 2, delta: { x: 0, z: 0 } });
    const chain = getChainPeople(scene);
    for (let i = 1; i < chain.length; i += 1) {
      assert.ok(Math.abs(Math.hypot(chain[i]!.position.x - chain[i - 1]!.position.x, chain[i]!.position.z - chain[i - 1]!.position.z) - 0.8) < 1e-9);
    }
    assert.ok(Math.abs(chain[0]!.yawRadians - Math.PI) < 1e-9 || Math.abs(chain[0]!.yawRadians + Math.PI) < 1e-9);
  });

  it('refuses to move part of the queue or to push items through a wall', () => {
    const part = applyQueueCommand(withChain(), { type: 'group:transform', ids: { ...none, people: ['q1'] }, pivot: { x: 0, z: 0 }, rotationRadians: 0, delta: { x: 1, z: 0 } });
    assert.equal(part.valid, false);
    assert.ok(part.errors.some((e) => e.includes('fila inteira')));
    const out = applyQueueCommand(base(), { type: 'group:transform', ids: { ...none, posts: ['p1'] }, pivot: { x: 0, z: 0 }, rotationRadians: 0, delta: { x: -5, z: 0 } });
    assert.equal(out.valid, false);
  });
});

describe('layout:add with areas', () => {
  it('duplicates an area and its posts as one step', () => {
    const scene = apply(base(), {
      type: 'layout:add',
      posts: [{ id: 'c1', position: { x: 2, z: 5 }, heightMeters: 0.95, baseRadiusMeters: 0.08 }],
      belts: [],
      areas: [{ id: 'a2', name: 'Caixa', vertices: [{ id: 'w1', x: 8, z: 5 }, { id: 'w2', x: 9, z: 5 }, { id: 'w3', x: 9, z: 6 }, { id: 'w4', x: 8, z: 6 }] }],
    });
    assert.equal(scene.posts.length, 4);
    assert.equal(scene.restrictedAreas.length, 2);
  });
});
