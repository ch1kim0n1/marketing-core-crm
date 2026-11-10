'use client';

import { EmptyState, ErrorPanel, Skeleton, SkeletonRegion } from '@bc/brand';
import { useMemo, useState } from 'react';

import { recordTypeLabel } from '../../lib/crm.ts';
import { errorDetails, errorMessage, screenError } from '../../lib/screens/errors.ts';
import { GRAPH_VIEW_SIZE, layoutGraph } from '../../lib/record/graph.ts';
import { graphNodeTitle, relationWords } from '../../lib/record/format.ts';
import { useObjectGraph } from '../../lib/record/queries.ts';
import styles from './record.module.css';

export function ConnectionsTab({
  objectId,
  onOpenRecord,
}: {
  objectId: string;
  onOpenRecord: (objectId: string, typeKey: string) => void;
}) {
  const [depth, setDepth] = useState<1 | 2>(1);
  const graphQuery = useObjectGraph(objectId, depth, true);
  const graph = graphQuery.data;
  const positions = useMemo(() => layoutGraph(graph?.nodes ?? []), [graph?.nodes]);

  let body;
  if (graphQuery.isPending) {
    body = (
      <SkeletonRegion label="Loading connections">
        <div className={styles.stack}>
          <Skeleton width="100%" height="18rem" />
          <Skeleton width="80%" height="1rem" />
          <Skeleton width="60%" height="1rem" />
        </div>
      </SkeletonRegion>
    );
  } else if (graphQuery.isError) {
    const info = screenError(graphQuery.error);
    body = (
      <ErrorPanel
        title="Connections could not be loaded."
        message={errorMessage(info)}
        details={errorDetails(info)}
        onRetry={() => void graphQuery.refetch()}
      />
    );
  } else if (!graph || graph.nodes.length <= 1) {
    body = (
      <EmptyState
        title="No linked records"
        description="Records connected to this one will appear here."
      />
    );
  } else {
    body = (
      <div className={styles.stack}>
        {graph.truncated ? <p className={styles.note}>Showing the first 100 linked records.</p> : null}
        <div className={styles.graphWrap}>
          <svg className={styles.graph} viewBox={`0 0 ${GRAPH_VIEW_SIZE} ${GRAPH_VIEW_SIZE}`} role="img" aria-label="Record connection map">
            {graph.edges.map((edge) => {
              const source = positions.get(edge.source_id);
              const target = positions.get(edge.target_id);
              if (!source || !target) return null;
              const midX = (source.x + target.x) / 2;
              const midY = (source.y + target.y) / 2;
              return (
                <g key={edge.id}>
                  <line className={styles.edge} x1={source.x} y1={source.y} x2={target.x} y2={target.y} />
                  <text className={styles.edgeLabel} x={midX} y={midY - 4} textAnchor="middle">
                    {relationWords(edge.relation_type)}
                  </text>
                </g>
              );
            })}
          </svg>
          <div className={styles.nodeLayer} aria-hidden="false">
            {graph.nodes.map((node) => {
              const point = positions.get(node.id);
              if (!point) return null;
              const title = graphNodeTitle(node);
              const isRoot = node.id === objectId;
              return (
                <button
                  key={node.id}
                  type="button"
                  className={`${styles.node} ${isRoot ? styles.nodeRoot : ''}`}
                  style={{ left: `${(point.x / GRAPH_VIEW_SIZE) * 100}%`, top: `${(point.y / GRAPH_VIEW_SIZE) * 100}%` }}
                  aria-label={isRoot ? `This record: ${title}` : `Open ${title}`}
                  onClick={() => onOpenRecord(node.id, node.type)}
                >
                  {title}
                </button>
              );
            })}
          </div>
        </div>
        <ul className={styles.nodeList} aria-label="Linked records">
          {graph.nodes.map((node) => {
            const title = graphNodeTitle(node);
            const isRoot = node.id === objectId;
            return (
              <li key={node.id} className={styles.nodeListItem}>
                <button
                  type="button"
                  className={styles.nodeListButton}
                  onClick={() => onOpenRecord(node.id, node.type)}
                >
                  {isRoot ? `${title} (this record)` : title}
                </button>
                <span className={styles.meta}>{recordTypeLabel(node.type)}</span>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  return (
    <div className={styles.stack}>
      <div className={styles.actions} role="group" aria-label="Map depth">
        <button
          type="button"
          className={depth === 1 ? 'bc-button' : 'bc-button bc-button-secondary'}
          aria-pressed={depth === 1}
          onClick={() => setDepth(1)}
        >
          1 step
        </button>
        <button
          type="button"
          className={depth === 2 ? 'bc-button' : 'bc-button bc-button-secondary'}
          aria-pressed={depth === 2}
          onClick={() => setDepth(2)}
        >
          2 steps
        </button>
      </div>
      {body}
    </div>
  );
}
