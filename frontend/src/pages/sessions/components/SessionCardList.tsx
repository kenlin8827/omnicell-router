import React from 'react';
import { buildSessionCardTree, type SessionCardNode } from '../domain';
import { pickRowActions, type SessionListProps, type SessionRowActions } from '../types';
import { SessionCard } from './SessionCard';

/**
 * Card view of the sessions list: one full-width panel per session. The
 * shell owns the frame/scroller and the empty state; each panel is
 * `SessionCard`.
 */
export const SessionCardList: React.FC<SessionListProps> = (props) => {
  const {
    rows,
    collapsedBranches,
    onToggleBranch,
    captureOn,
    empty,
    highlightSessionId,
    selectedSessionId,
    onSelectSession,
  } = props;
  const actions = pickRowActions(props);

  if (rows.length === 0) {
    return (
      <div className="session-card-list">
        <div
          className="session-card-scroll scroll-table-viewport"
          style={{ padding: '24px 14px', color: 'var(--text-dim)', textAlign: 'center' }}
        >
          {empty}
        </div>
      </div>
    );
  }

  return (
    // Same shape as the table view: ScrollTable puts a framed box around its
    // body and the box owns the scrolling. Here the frame is
    // `.session-card-list` and `.session-card-scroll` is its body — so the
    // scrollbar sits INSIDE the page card, and the filter strip above and the
    // pager below stay put instead of scrolling away with the rows.
    <div className="session-card-list">
      <div className="session-card-scroll scroll-table-viewport">
        {buildSessionCardTree(rows).map((node) => (
          <CardBranch
            key={node.row.session.id}
            node={node}
            collapsedBranches={collapsedBranches}
            onToggleBranch={onToggleBranch}
            captureOn={captureOn}
            actions={actions}
            highlightSessionId={highlightSessionId}
            selectedSessionId={selectedSessionId}
            onSelectSession={onSelectSession}
          />
        ))}
      </div>
    </div>
  );
};

const CardBranch: React.FC<{
  node: SessionCardNode;
  collapsedBranches: Set<string>;
  onToggleBranch: (id: string) => void;
  captureOn: boolean;
  actions: SessionRowActions;
  highlightSessionId?: string | null;
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
}> = ({
  node,
  collapsedBranches,
  onToggleBranch,
  captureOn,
  actions,
  highlightSessionId,
  selectedSessionId,
  onSelectSession,
}) => (
  <SessionCard
    row={node.row}
    collapsedBranches={collapsedBranches}
    onToggleBranch={onToggleBranch}
    captureOn={captureOn}
    actions={actions}
    highlight={highlightSessionId === node.row.session.id}
    selected={selectedSessionId === node.row.session.id}
    onSelect={() => onSelectSession(node.row.session.id)}
  >
    {node.children.map((child) => (
      <CardBranch
        key={child.row.session.id}
        node={child}
        collapsedBranches={collapsedBranches}
        onToggleBranch={onToggleBranch}
        captureOn={captureOn}
        actions={actions}
        highlightSessionId={highlightSessionId}
        selectedSessionId={selectedSessionId}
        onSelectSession={onSelectSession}
      />
    ))}
  </SessionCard>
);
