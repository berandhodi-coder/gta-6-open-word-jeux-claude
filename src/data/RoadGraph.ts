import { Vector3 } from '@babylonjs/core';

export interface RoadNode {
  id: string;
  x: number;
  z: number;
  chunkX: number;
  chunkZ: number;
}

export interface RoadEdge {
  id: string;
  fromId: string;
  toId: string;
  length: number;
  speedLimit: number; // m/s (~13.8 m/s = 50 km/h)
}

/**
 * Spatial road graph representing intersections as nodes and road segments as edges,
 * automatically bridging chunk boundaries for future traffic AI.
 */
export class RoadGraph {
  private readonly nodes = new Map<string, RoadNode>();
  private readonly edges = new Map<string, RoadEdge>();
  private readonly chunkNodes = new Map<string, string[]>(); // chunkKey -> nodeIds
  private readonly chunkEdges = new Map<string, string[]>(); // chunkKey -> edgeIds

  constructor() {}

  /**
   * Registers road nodes and edges for a newly loaded chunk, connecting to neighboring chunks.
   */
  public addChunkRoads(chunkX: number, chunkZ: number, roadCenterX: number, roadCenterZ: number): void {
    const chunkKey = `${chunkX},${chunkZ}`;
    if (this.chunkNodes.has(chunkKey)) {
      return; // Already registered
    }

    const nodeIds: string[] = [];
    const edgeIds: string[] = [];

    // Center intersection node for this chunk
    const centerNodeId = `node_${chunkX}_${chunkZ}_center`;
    if (!this.nodes.has(centerNodeId)) {
      const node: RoadNode = {
        id: centerNodeId,
        x: roadCenterX,
        z: roadCenterZ,
        chunkX,
        chunkZ,
      };
      this.nodes.set(centerNodeId, node);
      nodeIds.push(centerNodeId);
    }

    // Connect to north/south/east/west neighbors if they exist in graph
    const neighborOffsets = [
      { dx: 1, dz: 0 },
      { dx: -1, dz: 0 },
      { dx: 0, dz: 1 },
      { dx: 0, dz: -1 },
    ];

    for (const offset of neighborOffsets) {
      const neighborCenterId = `node_${chunkX + offset.dx}_${chunkZ + offset.dz}_center`;
      if (this.nodes.has(neighborCenterId)) {
        const neighborNode = this.nodes.get(neighborCenterId)!;
        const edgeId = [centerNodeId, neighborCenterId].sort().join('_');
        if (!this.edges.has(edgeId)) {
          const dx = neighborNode.x - roadCenterX;
          const dz = neighborNode.z - roadCenterZ;
          const length = Math.hypot(dx, dz);
          const edge: RoadEdge = {
            id: edgeId,
            fromId: centerNodeId,
            toId: neighborCenterId,
            length,
            speedLimit: 14.0, // ~50 km/h
          };
          this.edges.set(edgeId, edge);
          edgeIds.push(edgeId);
        }
      }
    }

    this.chunkNodes.set(chunkKey, nodeIds);
    this.chunkEdges.set(chunkKey, edgeIds);

    console.log(`[Diagnostic] RoadGraph: Added chunk ${chunkKey}. Graph now has ${this.nodes.size} nodes, ${this.edges.size} edges`);
  }

  /**
   * Safely removes nodes and edges associated with an unloading chunk.
   */
  public removeChunkRoads(chunkX: number, chunkZ: number): void {
    const chunkKey = `${chunkX},${chunkZ}`;
    const nodeIds = this.chunkNodes.get(chunkKey);
    if (nodeIds) {
      for (const id of nodeIds) {
        this.nodes.delete(id);
      }
      this.chunkNodes.delete(chunkKey);
    }

    const edgeIds = this.chunkEdges.get(chunkKey);
    if (edgeIds) {
      for (const id of edgeIds) {
        this.edges.delete(id);
      }
      this.chunkEdges.delete(chunkKey);
    }
  }

  /**
   * Finds the nearest road intersection node to a given world position.
   */
  public getNearestIntersection(pos: Vector3, maxDist: number = 50): RoadNode | null {
    let nearest: RoadNode | null = null;
    let minDistSq = maxDist * maxDist;

    for (const node of this.nodes.values()) {
      const dx = node.x - pos.x;
      const dz = node.z - pos.z;
      const distSq = dx * dx + dz * dz;
      if (distSq < minDistSq) {
        minDistSq = distSq;
        nearest = node;
      }
    }

    return nearest;
  }

  /**
   * Returns a road node by its id, or null if the node is not in the graph.
   * Needed so traffic AI can resolve edge endpoints without exposing internal maps.
   */
  public getNode(nodeId: string): RoadNode | null {
    return this.nodes.get(nodeId) ?? null;
  }

  /**
   * Returns all edges connected to a specific intersection node.
   */
  public getConnectedEdges(nodeId: string): RoadEdge[] {
    const results: RoadEdge[] = [];
    for (const edge of this.edges.values()) {
      if (edge.fromId === nodeId || edge.toId === nodeId) {
        results.push(edge);
      }
    }
    return results;
  }

  /**
   * Clears all graph data.
   */
  public dispose(): void {
    this.nodes.clear();
    this.edges.clear();
    this.chunkNodes.clear();
    this.chunkEdges.clear();
  }
}
