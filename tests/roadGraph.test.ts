import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RoadGraph } from '../src/data/RoadGraph.ts';

test('road graph removes an edge when the non-owning neighbor unloads', () => {
  const graph = new RoadGraph();
  graph.addChunkRoads(0, 0, 0, 0);
  graph.addChunkRoads(1, 0, 100, 0);

  assert.equal(graph.getNodeCount(), 2);
  assert.equal(graph.getEdgeCount(), 1);
  assert.equal(graph.getConnectedEdges('node_0_0_center').length, 1);

  // The edge was registered by chunk (0,0), but chunk (1,0) owns one endpoint.
  // Removing the non-owning neighbor must still remove the edge.
  graph.removeChunkRoads(1, 0);

  assert.equal(graph.getNodeCount(), 1);
  assert.equal(graph.getEdgeCount(), 0);
  assert.equal(graph.getNode('node_1_0_center'), null);
  assert.equal(graph.getConnectedEdges('node_0_0_center').length, 0);
});

test('road graph can rebuild a removed chunk deterministically', () => {
  const graph = new RoadGraph();
  graph.addChunkRoads(0, 0, 0, 0);
  graph.addChunkRoads(1, 0, 100, 0);
  const firstEdge = graph.getConnectedEdges('node_0_0_center')[0];
  assert.equal(firstEdge.id, 'node_0_0_center_node_1_0_center');

  graph.removeChunkRoads(1, 0);
  graph.addChunkRoads(1, 0, 100, 0);

  assert.equal(graph.getNodeCount(), 2);
  assert.equal(graph.getEdgeCount(), 1);
  assert.equal(
    graph.getConnectedEdges('node_0_0_center')[0].id,
    firstEdge.id,
  );
});

test('3x3 graph edge counts stay consistent through unloads', () => {
  const graph = new RoadGraph();
  for (let x = -1; x <= 1; x++) {
    for (let z = -1; z <= 1; z++) {
      graph.addChunkRoads(x, z, x * 100, z * 100);
    }
  }

  assert.equal(graph.getNodeCount(), 9);
  assert.equal(graph.getEdgeCount(), 12);

  graph.removeChunkRoads(0, 0);
  assert.equal(graph.getNodeCount(), 8);
  assert.equal(graph.getEdgeCount(), 8);

  graph.removeChunkRoads(1, 0);
  assert.equal(graph.getNodeCount(), 7);
  assert.equal(graph.getEdgeCount(), 6);
  assert.equal(graph.getNode('node_0_0_center'), null);
  assert.equal(graph.getNode('node_1_0_center'), null);
});

test('nearest-intersection lookup accepts plain world points', () => {
  const graph = new RoadGraph();
  graph.addChunkRoads(0, 0, 0, 0);
  graph.addChunkRoads(1, 0, 100, 0);

  const node = graph.getNearestIntersection({ x: 90, z: 5 }, 30);
  assert.equal(node?.id, 'node_1_0_center');
});

test('dispose clears nodes and edges', () => {
  const graph = new RoadGraph();
  graph.addChunkRoads(0, 0, 0, 0);
  graph.addChunkRoads(1, 0, 100, 0);
  graph.dispose();

  assert.equal(graph.getNodeCount(), 0);
  assert.equal(graph.getEdgeCount(), 0);
});
