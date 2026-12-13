export interface RoadGraphPoint {
  x: number;
  z: number;
}

export type RoadProvenance = 'osm-verified' | 'procedural';

export interface RoadNode {
  id: string;
  x: number;
  z: number;
  chunkX: number;
  chunkZ: number;
  provenance?: RoadProvenance;
}

export interface RoadEdge {
  id: string;
  fromId: string;
  toId: string;
  length: number;
  speedLimit: number; // m/s (~13.8 m/s = 50 km/h)
  width?: number;
  roadClass?: string;
  oneway?: boolean;
  name?: string;
  provenance?: RoadProvenance;
}

export interface RoadRenderSegment {
  edge: RoadEdge;
  from: RoadNode;
  to: RoadNode;
}

/**
 * Spatial road graph representing intersections as nodes and road segments as edges,
 * supporting both verified OpenStreetMap road topology and procedural outer-grid
 * fallback across chunk boundaries.
 */
export class RoadGraph {
  private readonly nodes = new Map<string, RoadNode>();
  private readonly edges = new Map<string, RoadEdge>();
  private readonly chunkNodes = new Map<string, string[]>(); // chunkKey -> nodeIds
  private readonly chunkEdges = new Map<string, string[]>(); // chunkKey -> edgeIds

  constructor() {}

  /**
   * Registers procedural grid road nodes and edges for a newly loaded chunk,
   * connecting to neighboring procedural chunks.
   */
  public addChunkRoads(
    chunkX: number,
    chunkZ: number,
    roadCenterX: number,
    roadCenterZ: number,
  ): void {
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
        provenance: 'procedural',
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
            width: 14,
            roadClass: 'procedural',
            provenance: 'procedural',
          };
          this.edges.set(edgeId, edge);
          edgeIds.push(edgeId);
        }
      }
    }

    this.chunkNodes.set(chunkKey, nodeIds);
    this.chunkEdges.set(chunkKey, edgeIds);

    console.log(
      `[Diagnostic] RoadGraph: Added chunk ${chunkKey}. Graph now has ${this.nodes.size} nodes, ${this.edges.size} edges`,
    );
  }

  /**
   * Registers verified OSM nodes belonging to `chunkX, chunkZ` and activates any
   * edges whose both endpoints are currently present in the graph.
   */
  public addVerifiedChunkRoads(
    chunkX: number,
    chunkZ: number,
    ownedNodes: ReadonlyArray<RoadNode>,
    candidateEdges: ReadonlyArray<RoadEdge>,
  ): void {
    const chunkKey = `${chunkX},${chunkZ}`;
    if (this.chunkNodes.has(chunkKey)) {
      return;
    }

    const nodeIds: string[] = [];
    const edgeIds: string[] = [];

    for (const node of ownedNodes) {
      if (!this.nodes.has(node.id)) {
        this.nodes.set(node.id, {
          id: node.id,
          x: node.x,
          z: node.z,
          chunkX,
          chunkZ,
          provenance: node.provenance ?? 'osm-verified',
        });
        nodeIds.push(node.id);
      }
    }

    this.chunkNodes.set(chunkKey, nodeIds);
    this.chunkEdges.set(chunkKey, edgeIds);

    for (const edge of candidateEdges) {
      this.addEdgeIfConnected(chunkX, chunkZ, {
        ...edge,
        provenance: edge.provenance ?? 'osm-verified',
      });
    }

    console.log(
      `[Diagnostic] RoadGraph: Added verified OSM chunk ${chunkKey} (${nodeIds.length} nodes). Graph now has ${this.nodes.size} nodes, ${this.edges.size} edges`,
    );
  }

  /**
   * Adds an edge owned by `chunkX, chunkZ` only if both endpoints are currently
   * resident in the graph and no duplicate edge exists.
   */
  public addEdgeIfConnected(
    chunkX: number,
    chunkZ: number,
    edge: RoadEdge,
  ): boolean {
    if (
      edge.fromId === edge.toId ||
      this.edges.has(edge.id) ||
      !this.nodes.has(edge.fromId) ||
      !this.nodes.has(edge.toId)
    ) {
      return false;
    }

    this.edges.set(edge.id, { ...edge });
    const chunkKey = `${chunkX},${chunkZ}`;
    let edgeIds = this.chunkEdges.get(chunkKey);
    if (!edgeIds) {
      edgeIds = [];
      this.chunkEdges.set(chunkKey, edgeIds);
    }
    edgeIds.push(edge.id);
    return true;
  }

  /**
   * Registers an auxiliary chunk-owned node (such as a plaza perimeter gateway)
   * so `removeChunkRoads` cleanly removes it and all incident edges on unload.
   */
  public addAuxiliaryNode(node: RoadNode): boolean {
    if (this.nodes.has(node.id)) {
      return false;
    }
    const chunkKey = `${node.chunkX},${node.chunkZ}`;
    this.nodes.set(node.id, { ...node });
    let nodeIds = this.chunkNodes.get(chunkKey);
    if (!nodeIds) {
      nodeIds = [];
      this.chunkNodes.set(chunkKey, nodeIds);
    }
    nodeIds.push(node.id);
    return true;
  }

  /**
   * Safely removes all nodes owned by an unloading chunk and every incident edge,
   * regardless of which chunk originally registered that edge.
   */
  public removeChunkRoads(chunkX: number, chunkZ: number): void {
    const chunkKey = `${chunkX},${chunkZ}`;
    const nodeIds = this.chunkNodes.get(chunkKey);
    const removedSet = new Set<string>(
      nodeIds && nodeIds.length > 0 ? nodeIds : [`node_${chunkX}_${chunkZ}_center`],
    );

    for (const [edgeId, edge] of this.edges) {
      if (removedSet.has(edge.fromId) || removedSet.has(edge.toId)) {
        this.edges.delete(edgeId);
        for (const edgeIds of this.chunkEdges.values()) {
          const index = edgeIds.indexOf(edgeId);
          if (index !== -1) {
            edgeIds.splice(index, 1);
          }
        }
      }
    }

    if (nodeIds) {
      for (const id of nodeIds) {
        this.nodes.delete(id);
      }
      this.chunkNodes.delete(chunkKey);
    }

    this.chunkEdges.delete(chunkKey);
  }

  /**
   * Finds the nearest road intersection node to a given world position.
   */
  public getNearestIntersection(
    pos: RoadGraphPoint,
    maxDist: number = 50,
  ): RoadNode | null {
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
   */
  public getNode(nodeId: string): RoadNode | null {
    return this.nodes.get(nodeId) ?? null;
  }

  /**
   * Returns all edges connected to a specific intersection node.
   * Edges whose endpoints are missing are filtered defensively.
   */
  public getConnectedEdges(nodeId: string): RoadEdge[] {
    const results: RoadEdge[] = [];
    for (const edge of this.edges.values()) {
      if (
        (edge.fromId === nodeId || edge.toId === nodeId) &&
        this.nodes.has(edge.fromId) &&
        this.nodes.has(edge.toId)
      ) {
        results.push(edge);
      }
    }
    return results;
  }

  /**
   * Returns active connected edges with resolved endpoints for minimap/UI rendering.
   */
  public getRenderSegments(): RoadRenderSegment[] {
    const segments: RoadRenderSegment[] = [];
    for (const edge of this.edges.values()) {
      const from = this.nodes.get(edge.fromId);
      const to = this.nodes.get(edge.toId);
      if (from && to) {
        segments.push({ edge, from, to });
      }
    }
    return segments;
  }

  /**
   * Number of currently registered intersections.
   */
  public getNodeCount(): number {
    return this.nodes.size;
  }

  /**
   * Number of currently registered road edges.
   */
  public getEdgeCount(): number {
    return this.edges.size;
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
