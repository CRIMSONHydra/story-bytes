/** LLM token usage and cost: everything for an admin, otherwise the account's own. */

import { useApi } from '../../hooks/useApi';
import { useAuth } from '../../hooks/useAuth';

interface UsageRow {
  model: string;
  context: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  priced: boolean;
}

interface UsageSummary {
  rows: UsageRow[];
  totalCostUsd: number;
  totalCalls: number;
}

export default function UsagePanel() {
  const { isAdmin } = useAuth();
  const { data: usage } = useApi<UsageSummary>('/api/admin/usage');
  if (!usage?.rows?.length) return null;

  return (
    <div className="admin-usage">
      <h3>
        {isAdmin ? 'LLM Usage & Cost' : 'Your LLM usage & cost'}{' '}
        <span className="usage-total">${usage.totalCostUsd.toFixed(4)} · {usage.totalCalls} calls</span>
      </h3>
      <table className="usage-table">
        <thead>
          <tr><th>Model</th><th>Context</th><th>Calls</th><th>In</th><th>Out</th><th>Cost</th></tr>
        </thead>
        <tbody>
          {usage.rows.map((r) => (
            <tr key={`${r.model}:${r.context}`}>
              <td>{r.model}{!r.priced && ' *'}</td>
              <td>{r.context}</td>
              <td>{r.calls}</td>
              <td>{r.inputTokens.toLocaleString()}</td>
              <td>{r.outputTokens.toLocaleString()}</td>
              <td>${r.costUsd.toFixed(4)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {usage.rows.some((r) => !r.priced) && <p className="usage-note">* model not in the pricing table — cost shown as $0.</p>}
    </div>
  );
}
