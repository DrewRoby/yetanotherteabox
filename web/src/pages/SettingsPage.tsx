import { useEffect, useState } from "react";
import { api, ApiError } from "../api/client";
import { useAuth } from "../auth/AuthContext";
import { ROLES, ROLE_LABELS, type Role } from "../auth/roles";
import { Button, Card } from "../components/Card";

const TABS = ["Profile", "Store", "Users & Permissions", "Notifications", "Hardware", "Cloud Vault", "Blockchain"] as const;

export function SettingsPage() {
  const { user } = useAuth();
  const [tab, setTab] = useState<(typeof TABS)[number]>("Profile");
  const isAdmin = user?.activeRole === "OWNER" || user?.activeRole === "SYSTEM_ADMIN";

  return (
    <div className="flex h-full">
      <nav className="w-48 bg-crimson2 text-white flex flex-col pt-4">
        {TABS.filter((t) => t !== "Users & Permissions" || isAdmin).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`text-left px-5 py-3 text-xs uppercase tracking-wide border-b border-white/10 ${
              tab === t ? "bg-bone text-crimson2 font-bold" : ""
            }`}
          >
            {t}
          </button>
        ))}
      </nav>
      <div className="flex-1 p-8 overflow-y-auto">
        {tab === "Profile" && <ProfileTab />}
        {tab === "Store" && (
          <div className="flex flex-col gap-6">
            <StoreTab canEdit={isAdmin} />
            <PhotoSuggestionsCard canEdit={isAdmin} />
          </div>
        )}
        {tab === "Users & Permissions" && isAdmin && <UsersTab />}
        {tab === "Notifications" && <NotificationsTab />}
        {tab === "Hardware" && <HardwareTab />}
        {tab === "Cloud Vault" && <CloudVaultTab />}
        {tab === "Blockchain" && <BlockchainTab />}
      </div>
    </div>
  );
}

function ProfileTab() {
  const { user } = useAuth();
  const [name, setName] = useState(user?.name ?? "");
  const [password, setPassword] = useState("");
  const [saved, setSaved] = useState(false);

  return (
    <Card className="max-w-md">
      <h2 className="font-bold uppercase text-sm mb-4">Profile</h2>
      <label className="block text-xs font-bold uppercase mb-1">Name</label>
      <input value={name} onChange={(e) => setName(e.target.value)} className="w-full border border-ink p-2 mb-4" />
      <label className="block text-xs font-bold uppercase mb-1">New Password</label>
      <input
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        placeholder="Leave blank to keep current"
        className="w-full border border-ink p-2 mb-4"
      />
      <Button
        onClick={async () => {
          await api.put("/settings/profile", { name, password: password || undefined });
          setSaved(true);
          setPassword("");
        }}
      >
        Save
      </Button>
      {saved && <p className="text-crimson text-sm mt-2">Saved.</p>}
    </Card>
  );
}

interface StoreSettings {
  name: string;
  location: string | null;
  itemPrefix: string;
  itemStartNumber: number;
  highestItemNumber: number; // 0 when the store has no items
  nextItemNumber: number;
  nextSku: string;
  autoDonate: boolean;
  autoDonated?: number; // PUT only: items donated right away when the switch was turned on
}

// Item numbering: new items get "<prefix>-<number>", numbered one past the store's
// highest item number but never below the starting number (server:
// items.service.ts nextItemIdentity). Owner/Admin edit; Managers see it read-only.
function StoreTab({ canEdit }: { canEdit: boolean }) {
  const [settings, setSettings] = useState<StoreSettings | null>(null);
  const [prefix, setPrefix] = useState("");
  const [start, setStart] = useState("");
  const [autoDonate, setAutoDonate] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  function load(next: StoreSettings) {
    setSettings(next);
    setPrefix(next.itemPrefix);
    setStart(String(next.itemStartNumber));
    setAutoDonate(next.autoDonate);
  }
  useEffect(() => {
    api.get<StoreSettings>("/settings/store").then(load);
  }, []);

  if (!settings) return <div className="text-gray-500">Loading…</div>;
  const startNumber = Number(start);
  const startValid = Number.isInteger(startNumber) && startNumber > 0;
  const prefixValid = /^[A-Z0-9]{1,8}$/.test(prefix);
  const startBelowExisting = startValid && startNumber <= settings.highestItemNumber;

  return (
    <Card className="max-w-lg">
      <h2 className="font-bold uppercase text-sm mb-1">Store</h2>
      <p className="text-sm mb-4">
        {settings.name}
        {settings.location && <span className="text-gray-500"> · {settings.location}</span>}
      </p>

      <h3 className="font-bold uppercase text-xs mb-1">Item numbering</h3>
      <p className="text-xs text-gray-500 mb-3">
        New items are tagged <span className="font-mono">PREFIX-NUMBER</span>, counting up from the store's highest item
        number — never below the starting number.
      </p>
      <label className="block text-xs font-bold uppercase mb-1">Prefix</label>
      <input
        value={prefix}
        disabled={!canEdit}
        onChange={(e) => {
          setPrefix(e.target.value.toUpperCase());
          setSaved(null);
        }}
        maxLength={8}
        className="w-40 border border-ink p-2 mb-1 font-mono disabled:bg-gray-100"
      />
      {!prefixValid && <p className="text-crimson text-xs mb-2">Use 1–8 letters or digits.</p>}
      <label className="block text-xs font-bold uppercase mb-1 mt-3">Starting number</label>
      <input
        type="number"
        min="1"
        value={start}
        disabled={!canEdit}
        onChange={(e) => {
          setStart(e.target.value);
          setSaved(null);
        }}
        className="w-40 border border-ink p-2 mb-1 disabled:bg-gray-100"
      />
      {startBelowExisting && (
        <p className="text-xs text-gray-500 mb-2">
          Items already go up to {settings.highestItemNumber.toLocaleString()}, so numbering will continue from{" "}
          {(settings.highestItemNumber + 1).toLocaleString()}.
        </p>
      )}
      <p className="text-sm mt-3 mb-4">
        Next item: <span className="font-mono font-bold">{settings.nextSku}</span>
      </p>

      <h3 className="font-bold uppercase text-xs mb-1 mt-6">Unsold consignments</h3>
      <label className="flex items-start gap-2 text-sm mb-1">
        <input
          type="checkbox"
          className="mt-1"
          checked={autoDonate}
          disabled={!canEdit}
          onChange={(e) => {
            setAutoDonate(e.target.checked);
            setSaved(null);
          }}
        />
        <span>Donate automatically after 90 days</span>
      </label>
      <p className="text-xs text-gray-500 mb-4">
        Consignments still unsold 90 days after intake are marked Donated on their own. If one is still on the floor, flip it to
        store inventory from its item page — or just scan it at the register, which offers to.
        {autoDonate && !settings.autoDonate && " Turning this on donates everything already past 90 days when you save."}
      </p>
      {canEdit ? (
        <>
          <Button
            disabled={!prefixValid || !startValid}
            onClick={async () => {
              setError(null);
              try {
                const next = await api.put<StoreSettings>("/settings/store", {
                  itemPrefix: prefix,
                  itemStartNumber: startNumber,
                  autoDonate,
                });
                load(next);
                setSaved(
                  next.autoDonated ? `Saved — ${next.autoDonated.toLocaleString()} expired consignments marked donated.` : "Saved."
                );
              } catch (err) {
                setError(err instanceof ApiError ? err.message : "Could not save.");
              }
            }}
          >
            Save
          </Button>
          {saved && <p className="text-crimson text-sm mt-2">{saved}</p>}
          {error && <p className="text-crimson text-sm mt-2">{error}</p>}
        </>
      ) : (
        <p className="text-xs text-gray-500">Only an Owner or Admin can change these settings.</p>
      )}
    </Card>
  );
}

interface VisionSettings {
  enabled: boolean;
  model: string;
  monthlyCapCents: number | null;
  fieldStyle: "STANDARD" | "LIBERTY";
  credentials: boolean; // the server has an Anthropic API key (config.env)
  stub: boolean;
  monthSpendMicros: number;
}

// Rough per-item cost at ~1.5 photos, from Docs/cv-intake-design.md §5.3 — the Photo
// Suggestions report shows what it really costs.
const VISION_MODEL_OPTIONS = [
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 — fastest, about $0.001 per item" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5 — about $0.02 per item" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5 — most capable, about $0.04 per item" },
];

// Photo suggestions at intake (server: settings.routes.ts /settings/vision). The API key
// is never entered here — it goes in the server's config.env.
function PhotoSuggestionsCard({ canEdit }: { canEdit: boolean }) {
  const [s, setS] = useState<VisionSettings | null>(null);
  const [draft, setDraft] = useState<{ enabled: boolean; model: string; cap: string; fieldStyle: "STANDARD" | "LIBERTY" } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  function load(next: VisionSettings) {
    setS(next);
    setDraft({
      enabled: next.enabled,
      model: next.model,
      cap: next.monthlyCapCents == null ? "" : (next.monthlyCapCents / 100).toFixed(2),
      fieldStyle: next.fieldStyle,
    });
  }
  useEffect(() => {
    api.get<VisionSettings>("/settings/vision").then(load).catch(() => undefined);
  }, []);
  if (!s || !draft) return null;
  const capValid = draft.cap === "" || (Number(draft.cap) >= 0 && Number.isFinite(Number(draft.cap)));
  const set = (patch: Partial<typeof draft>) => {
    setDraft({ ...draft, ...patch });
    setMsg(null);
  };

  return (
    <Card className="max-w-lg">
      <h2 className="font-bold uppercase text-sm mb-1">Photo suggestions</h2>
      <p className="text-xs text-gray-500 mb-4">
        At intake, photos are sent to Claude, which suggests the tag description, category, department, brand and size. Clerks
        check the suggestions before saving. Photos leave the shop only while this is on.
      </p>
      {!s.credentials && (
        <p className="text-xs text-crimson mb-3">
          {s.stub
            ? "Test mode (TEABOX_VISION_STUB): no real calls are made."
            : "Not set up on this server yet: add ANTHROPIC_API_KEY to config.env next to teabox.exe and restart it."}
        </p>
      )}
      <label className="flex items-center gap-2 text-sm mb-4">
        <input type="checkbox" checked={draft.enabled} disabled={!canEdit} onChange={(e) => set({ enabled: e.target.checked })} />
        <span>Suggest fields from photos at intake</span>
      </label>
      <label className="block text-xs font-bold uppercase mb-1">Model</label>
      <select
        value={draft.model}
        disabled={!canEdit}
        onChange={(e) => set({ model: e.target.value })}
        className="w-full border border-ink p-2 mb-4 bg-white disabled:bg-gray-100"
      >
        {VISION_MODEL_OPTIONS.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </select>
      <label className="block text-xs font-bold uppercase mb-1">How this shop fills its fields</label>
      <select
        value={draft.fieldStyle}
        disabled={!canEdit}
        onChange={(e) => set({ fieldStyle: e.target.value as "STANDARD" | "LIBERTY" })}
        className="w-full border border-ink p-2 mb-1 bg-white disabled:bg-gray-100"
      >
        <option value="LIBERTY">Liberty habit — description starts with the brand; Brand field holds the item type</option>
        <option value="STANDARD">Standard — Brand field holds the brand</option>
      </select>
      <p className="text-xs text-gray-500 mb-4">Suggestions follow this, so they land in the fields the way staff already use them.</p>
      <label className="block text-xs font-bold uppercase mb-1">Monthly spending cap (US$)</label>
      <input
        type="number"
        min="0"
        step="1"
        value={draft.cap}
        disabled={!canEdit}
        onChange={(e) => set({ cap: e.target.value })}
        placeholder="No cap"
        className="w-40 border border-ink p-2 mb-1 disabled:bg-gray-100"
      />
      <p className="text-xs text-gray-500 mb-4">
        Estimated this month: ${(s.monthSpendMicros / 1e6).toFixed(2)}. Past the cap, intake keeps working without suggestions until
        next month.
      </p>
      {canEdit ? (
        <>
          <Button
            disabled={!capValid}
            onClick={async () => {
              setError(null);
              try {
                const next = await api.put<VisionSettings>("/settings/vision", {
                  enabled: draft.enabled,
                  model: draft.model,
                  monthlyCapCents: draft.cap === "" ? null : Math.round(Number(draft.cap) * 100),
                  fieldStyle: draft.fieldStyle,
                });
                load(next);
                setMsg("Saved.");
              } catch (err) {
                setError(err instanceof ApiError ? err.message : "Could not save.");
              }
            }}
          >
            Save
          </Button>
          {msg && <p className="text-crimson text-sm mt-2">{msg}</p>}
          {error && <p className="text-crimson text-sm mt-2">{error}</p>}
        </>
      ) : (
        <p className="text-xs text-gray-500">Only an Owner or Admin can change these settings.</p>
      )}
    </Card>
  );
}

interface UserRoleRow {
  id: string;
  role: Role;
  user: { id: string; email: string; name: string };
  account: { name: string } | null;
}

function UsersTab() {
  const [rows, setRows] = useState<UserRoleRow[]>([]);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("EMPLOYEE");
  const [inviteResult, setInviteResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  function reload() {
    api.get<UserRoleRow[]>("/settings/users").then(setRows);
  }
  useEffect(reload, []);

  async function invite() {
    setError(null);
    try {
      const res = await api.post<{ tempPassword: string }>("/settings/users/invite", { email, name, role });
      setInviteResult(`Invited. Temporary password: ${res.tempPassword}`);
      setEmail("");
      setName("");
      reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not invite user.");
    }
  }

  return (
    <div className="max-w-2xl">
      <Card className="mb-6">
        <h2 className="font-bold uppercase text-sm mb-4">Invite User</h2>
        <div className="grid grid-cols-3 gap-3 mb-3">
          <input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} className="border border-ink p-2" />
          <input placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} className="border border-ink p-2" />
          <select value={role} onChange={(e) => setRole(e.target.value as Role)} className="border border-ink p-2">
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </select>
        </div>
        <Button onClick={invite} disabled={!email || !name}>
          Send Invite
        </Button>
        {inviteResult && <p className="text-crimson text-sm mt-2">{inviteResult}</p>}
        {error && <p className="text-crimson text-sm mt-2">{error}</p>}
      </Card>

      <table className="w-full text-sm bg-white border border-ink">
        <thead>
          <tr className="bg-bone">
            <th className="p-2 text-left text-xs uppercase border-b-2 border-gold">Name</th>
            <th className="p-2 text-left text-xs uppercase border-b-2 border-gold">Role</th>
            <th className="p-2 text-left text-xs uppercase border-b-2 border-gold">Account</th>
            <th className="p-2 border-b-2 border-gold" />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-b border-gray-100">
              <td className="p-2">
                {r.user.name} <span className="text-gray-400">({r.user.email})</span>
              </td>
              <td className="p-2">{ROLE_LABELS[r.role]}</td>
              <td className="p-2">{r.account?.name || "—"}</td>
              <td className="p-2 text-right">
                <button
                  className="text-crimson text-xs uppercase font-bold"
                  onClick={async () => {
                    await api.del(`/settings/users/roles/${r.id}`);
                    reload();
                  }}
                >
                  Revoke
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NotificationsTab() {
  const [prefs, setPrefs] = useState({ lowStock: true, intakeComplete: false, pendingRequests: true, scheduledReports: true });
  return (
    <Card className="max-w-md">
      <h2 className="font-bold uppercase text-sm mb-4">Email Notifications</h2>
      {Object.entries(prefs).map(([key, value]) => (
        <label key={key} className="flex items-center gap-2 mb-3 text-sm capitalize">
          <input
            type="checkbox"
            checked={value}
            onChange={(e) => setPrefs((p) => ({ ...p, [key]: e.target.checked }))}
          />
          {key.replace(/([A-Z])/g, " $1")}
        </label>
      ))}
      <p className="text-[11px] text-gray-400 mt-2">
        Preferences are stored locally in this demo; sending is simulated via the server's email stub.
      </p>
    </Card>
  );
}

interface Device {
  id: string;
  name: string;
  type: string;
  status: string;
}

function HardwareTab() {
  const [devices, setDevices] = useState<Device[]>([]);
  function reload() {
    api.get<Device[]>("/settings/devices").then(setDevices);
  }
  useEffect(reload, []);

  return (
    <div className="grid grid-cols-2 gap-5 max-w-3xl">
      {devices.map((d) => (
        <Card key={d.id}>
          <div className="flex justify-between items-center mb-3">
            <span className="font-bold text-xs uppercase">{d.type.replace("_", " ")}</span>
            <span
              className={`text-[10px] font-bold uppercase px-2 py-1 border rounded-full ${
                d.status === "CONNECTED" ? "border-gold text-ink" : "border-crimson2 text-crimson2"
              }`}
            >
              {d.status}
            </span>
          </div>
          <div className="text-sm mb-3">{d.name}</div>
          <Button
            className="w-full"
            onClick={async () => {
              await api.post(`/settings/devices/${d.id}/test-connection`, {});
              reload();
            }}
          >
            Test Connection
          </Button>
        </Card>
      ))}
    </div>
  );
}

function CloudVaultTab() {
  const [lastSynced, setLastSynced] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);

  function reload() {
    api.get<{ lastSyncedAt: string | null }>("/settings/sync/heartbeat").then((r) => setLastSynced(r.lastSyncedAt));
  }
  useEffect(reload, []);

  return (
    <Card className="max-w-md">
      <h2 className="font-bold uppercase text-sm mb-4">Cloud Storage / System Sync</h2>
      <p className="text-sm mb-2">
        Last synced: <span className="font-bold">{lastSynced ? new Date(lastSynced).toLocaleString() : "never"}</span>
      </p>
      <p className="text-[11px] text-gray-400 mb-4">
        Cloud sync is simulated locally in this build — no external Azure/DigitalOcean endpoint is called.
      </p>
      <Button
        disabled={syncing}
        onClick={async () => {
          setSyncing(true);
          try {
            await api.post("/settings/sync/heartbeat", {});
            reload();
          } finally {
            setSyncing(false);
          }
        }}
      >
        {syncing ? "Syncing…" : "Sync Now"}
      </Button>
    </Card>
  );
}

function BlockchainTab() {
  return (
    <Card className="max-w-md">
      <h2 className="font-bold uppercase text-sm mb-4">Blockchain Network</h2>
      <p className="text-sm text-gray-500">
        Coming soon — the Hyperledger Fabric escrow/inter-store tracking prototype described in the project docs is a
        future phase and is not implemented in this build.
      </p>
    </Card>
  );
}
