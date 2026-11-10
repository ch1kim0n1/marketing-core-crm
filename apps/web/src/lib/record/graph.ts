import type { GraphNode } from './types.ts';

export const GRAPH_VIEW_SIZE = 360;

export type GraphPoint = { x: number; y: number };

// Circular layout: the root stays in the middle, direct links sit on the inner
// ring and second-step links on the outer ring. Positions are in the 360 by
// 360 viewBox used by the SVG and the HTML button overlay.
export function layoutGraph(nodes: readonly GraphNode[]): Map<string, GraphPoint> {
  const positions = new Map<string, GraphPoint>();
  const center = GRAPH_VIEW_SIZE / 2;
  const innerRadius = GRAPH_VIEW_SIZE * 0.29;
  const outerRadius = GRAPH_VIEW_SIZE * 0.41;

  const byDepth = new Map<number, GraphNode[]>();
  for (const node of nodes) {
    const depth = node.depth === 2 ? 2 : node.depth === 1 ? 1 : 0;
    const list = byDepth.get(depth) ?? [];
    list.push(node);
    byDepth.set(depth, list);
  }

  for (const node of byDepth.get(0) ?? []) {
    positions.set(node.id, { x: center, y: center });
  }

  const ring = (depth: number, radius: number, startAngle = -Math.PI / 2) => {
    const items = byDepth.get(depth) ?? [];
    items.forEach((node, index) => {
      const angle = items.length === 1 ? startAngle : startAngle + (index / items.length) * Math.PI * 2;
      positions.set(node.id, {
        x: center + Math.cos(angle) * radius,
        y: center + Math.sin(angle) * radius,
      });
    });
  };

  ring(1, innerRadius);
  ring(2, outerRadius, Math.PI / 2);
  return positions;
}
