'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { EmptyState } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  listAllAgentPlans,
  planIsDecided,
  planIsExpired,
  planIsOpen,
  useAgentPermissions,
  type AgentPlan,
} from '../../lib/agent.ts';
import { LoadError, LoadingCard } from '../settings/shared.tsx';
import { TabList, TabPanel } from '../screens/TabList.tsx';
import { PlanCard } from './PlanCard.tsx';

const TABS = [
  { key: 'open', label: 'Open' },
  { key: 'decided', label: 'Decided' },
] as const;

type TabKey = (typeof TABS)[number]['key'];

function decidedSort(a: AgentPlan, b: AgentPlan): number {
  const aTime = Date.parse(a.decided_at ?? a.created_at);
  const bTime = Date.parse(b.decided_at ?? b.created_at);
  return bTime - aTime;
}

function PlanList({
  plans,
  emptyTitle,
  emptyDescription,
  members,
  canDecide,
  onChanged,
}: {
  plans: AgentPlan[];
  emptyTitle: string;
  emptyDescription: string;
  members: ReturnType<typeof useAgentPermissions>['members'];
  canDecide: boolean;
  onChanged: () => void;
}) {
  if (plans.length === 0) {
    return (
      <div className="bc-card">
        <EmptyState title={emptyTitle} description={emptyDescription} />
      </div>
    );
  }
  return (
    <div className="bc-stack">
      {plans.map((plan) => (
        <PlanCard
          key={plan.id}
          plan={plan}
          members={members}
          canDecide={canDecide}
          onChanged={onChanged}
        />
      ))}
    </div>
  );
}

export function ApprovalsScreen() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<TabKey>('open');
  const plansQuery = useQuery({
    queryKey: ['agent-plans'],
    queryFn: listAllAgentPlans,
    retry: false,
  });
  const permissions = useAgentPermissions();

  const { open, decided } = useMemo(() => {
    const rows = plansQuery.data ?? [];
    const openRows = rows.filter((plan) => planIsOpen(plan) || planIsExpired(plan));
    const decidedRows = rows.filter(planIsDecided).sort(decidedSort);
    return { open: openRows, decided: decidedRows };
  }, [plansQuery.data]);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['agent-plans'] });
  };

  if (plansQuery.isPending) {
    return <LoadingCard label="Loading plans…" />;
  }
  if (plansQuery.isError) {
    return (
      <LoadError
        error={plansQuery.error}
        title="We could not load the plans."
        onRetry={() => void plansQuery.refetch()}
      />
    );
  }

  return (
    <div className="bc-stack">
      <TabList
        label="Approval sections"
        tabs={TABS}
        active={tab}
        onChange={(key) => setTab(key as TabKey)}
        idPrefix="approvals"
      />
      <TabPanel idPrefix="approvals" tabKey="open" active={tab}>
        <PlanList
          plans={open}
          emptyTitle="No plans waiting"
          emptyDescription="When the assistant or an API proposes changes, they show up here for review."
          members={permissions.members}
          canDecide={permissions.canExecute}
          onChanged={refresh}
        />
      </TabPanel>
      <TabPanel idPrefix="approvals" tabKey="decided" active={tab}>
        <PlanList
          plans={decided}
          emptyTitle="Nothing decided yet"
          emptyDescription="Approved, rejected, failed and undone plans will be listed here."
          members={permissions.members}
          canDecide={permissions.canExecute}
          onChanged={refresh}
        />
      </TabPanel>
      {tab === 'decided' && decided.length > 0 ? (
        <Text size="sm" color="secondary">
          Done plans can be undone while their records have not changed since.
        </Text>
      ) : null}
    </div>
  );
}
