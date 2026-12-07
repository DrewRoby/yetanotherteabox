import { useEffect, useState } from "react";
import { api } from "../../api/client";
import { Card, StatCard } from "../../components/Card";

// Reports > Photo Suggestions (server: GET /reports/vision, services/vision.service.ts
// visionReport). How often each suggested field matched what the clerk saved, and what
// it cost — the numbers for choosing a model (Docs/cv-intake-design.md §8 Phase B).

interface FieldStats {
  suggested: number;
  match: number;
  differ: number;
  missing: number;
  applied: number;
  appliedKept: number;
}
interface VisionReportData {
  settings: { enabled: boolean; model: string; monthlyCapCents: number | null; credentials: boolean; stub: boolean };
  days: number;
  monthSpendMicros: number;
  jobs: number;
  scoredItems: number;
  byStatus: Record<string, number>;
  byModel: Record<string, { jobs: number; costMicros: number }>;
  perField: Record<string, FieldStats>;
  avgSeconds: number | null;
  totalCostMicros: number;
}

const FIELD_LABELS: Record<string, string> = {
  description: "Tag description",
  category: "Category",
  subcategory: "Department",
  brand: "Brand / item type",
  size: "Size",
};
const dollars = (micros: number) => `$${(micros / 1e6).toFixed(micros < 1e6 ? 3 : 2)}`;
const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : "—");

export function VisionReport() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<VisionReportData | null>(null);
  useEffect(() => {
    setData(null);
    api.get<VisionReportData>(`/reports/vision?days=${days}`).then(setData);
  }, [days]);

  if (!data) return <p className="text-gray-500 text-sm">Loading…</p>;
  const done = data.byStatus.DONE ?? 0;
  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center gap-3 text-sm">
        <span>Last</span>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} className="border border-ink p-1 bg-white">
          {[7, 30, 90, 365].map((d) => (
            <option key={d} value={d}>
              {d} days
            </option>
          ))}
        </select>
        <span className="text-gray-500">
          {data.settings.enabled ? `On · ${data.settings.model}` : "Turned off in Settings > Store"}
          {data.settings.enabled && data.settings.stub && " · test mode (no real calls)"}
          {data.settings.enabled && !data.settings.credentials && !data.settings.stub && " · no API key on the server"}
        </span>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <StatCard label="Suggestions" value={`${done.toLocaleString()} / ${data.jobs.toLocaleString()}`} />
        <StatCard label="Items saved with one" value={data.scoredItems.toLocaleString()} />
        <StatCard label="Avg. wait" value={data.avgSeconds == null ? "—" : `${data.avgSeconds.toFixed(1)}s`} />
        <StatCard
          label="Spent this month"
          value={`${dollars(data.monthSpendMicros)}${data.settings.monthlyCapCents != null ? ` of $${(data.settings.monthlyCapCents / 100).toFixed(0)}` : ""}`}
        />
      </div>

      <Card>
        <h3 className="text-xs uppercase font-bold mb-1">How often the suggestion matched what was saved</h3>
        <p className="text-xs text-gray-500 mb-3">
          Per field, over items saved with a suggestion. "Kept when filled" counts only fields the form filled in from the photos.
        </p>
        <table className="w-full text-sm">
          <thead className="bg-bone border-y border-ink">
            <tr>
              <th className="text-left p-2 text-xs uppercase">Field</th>
              <th className="text-right p-2 text-xs uppercase">Suggested</th>
              <th className="text-right p-2 text-xs uppercase">Matched</th>
              <th className="text-right p-2 text-xs uppercase">Changed</th>
              <th className="text-right p-2 text-xs uppercase">Left blank</th>
              <th className="text-right p-2 text-xs uppercase">Kept when filled</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(data.perField).map(([f, s]) => (
              <tr key={f} className="border-b border-gray-100">
                <td className="p-2">{FIELD_LABELS[f] ?? f}</td>
                <td className="p-2 text-right">{s.suggested}</td>
                <td className="p-2 text-right font-bold">{pct(s.match, s.suggested)}</td>
                <td className="p-2 text-right">{pct(s.differ, s.suggested)}</td>
                <td className="p-2 text-right">{pct(s.missing, s.suggested)}</td>
                <td className="p-2 text-right">{s.applied ? `${pct(s.appliedKept, s.applied)} of ${s.applied}` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <div className="grid md:grid-cols-2 gap-5">
        <Card>
          <h3 className="text-xs uppercase font-bold mb-3">By model</h3>
          {Object.keys(data.byModel).length === 0 && <p className="text-sm text-gray-400">No suggestions yet.</p>}
          {Object.entries(data.byModel).map(([m, v]) => (
            <div key={m} className="flex justify-between text-sm border-b border-gray-100 py-1">
              <span>{m}</span>
              <span>
                {v.jobs.toLocaleString()} · {dollars(v.costMicros)} {v.jobs ? `(${dollars(v.costMicros / v.jobs)} each)` : ""}
              </span>
            </div>
          ))}
        </Card>
        <Card>
          <h3 className="text-xs uppercase font-bold mb-3">By result</h3>
          {Object.entries(data.byStatus).map(([k, v]) => (
            <div key={k} className="flex justify-between text-sm border-b border-gray-100 py-1">
              <span>{{ DONE: "Suggested", FAILED: "Failed", SKIPPED: "Skipped (off, cap or offline)", QUEUED: "Waiting", RUNNING: "Running" }[k] ?? k}</span>
              <span>{v.toLocaleString()}</span>
            </div>
          ))}
        </Card>
      </div>
    </div>
  );
}
