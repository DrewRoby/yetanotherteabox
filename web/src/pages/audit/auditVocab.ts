// Display vocabulary for the Inventory Audit — mirrors server/src/services/
// inventoryAudit.service.ts's DIMENSIONS keys/values and lib/enums.ts's AUDIT_LABELS.

export const DIMENSIONS = [
  { key: "expired", label: "Consignment" },
  { key: "age", label: "Age" },
  { key: "owner", label: "Owner" },
  { key: "acquired", label: "Acquired" },
  { key: "accountStatus", label: "Account" },
  { key: "ownerLastSale", label: "Owner's Last Sale" },
  { key: "tagged", label: "Tag Printed" },
  { key: "donate", label: "Donate if Unsold" },
  { key: "split", label: "Consignor Split" },
  { key: "category", label: "Category" },
  { key: "price", label: "Price" },
  { key: "status", label: "Status" },
  { key: "label", label: "Audit Label" },
] as const;
export type Dimension = (typeof DIMENSIONS)[number]["key"];
export const DIMENSION_KEYS = DIMENSIONS.map((d) => d.key) as Dimension[];

// The store's consignment period (Store.consignmentDays — Hidden Treasures: 120), which
// the "age" and "expired" buckets are cut at. AuditPage sets it from /settings/store; the
// "90d-1y" key is historical (the period used to be a fixed 90 days).
let consignmentDays = 90;
export function setConsignmentDays(days: number) {
  consignmentDays = days;
}

const VALUE_LABELS: Partial<Record<Dimension, Record<string, string>>> = {
  age: { current: "In consignment period", "90d-1y": "Period – 1 year", "1-3y": "1 – 3 years", "3y+": "Over 3 years" },
  owner: {
    consigned: "Consigned",
    "consigned-0": "Consigned, 100% to store",
    holding: "Lost & Found (owner not yet known)",
    "store-account": "Store account (e.g. yearly inventory)",
    store: "Store (built-in)",
  },
  acquired: {
    consigned: "Consigned",
    purchased: "Purchased",
    trade: "Trade",
    "walk-in": "Walk-in donation",
    flipped: "Expired consignment → store",
    "store-unknown": "Store-owned, not recorded",
  },
  expired: { expired: "Expired", "in-period": "In consignment period", "n/a": "Not consigned" },
  accountStatus: { active: "Active account", inactive: "Inactive account" },
  ownerLastSale: { "<1y": "Within a year", "1-3y": "1 – 3 years ago", "3y+": "Over 3 years ago", never: "Never" },
  tagged: { yes: "Tag printed", never: "Never tagged" },
  donate: { yes: "Yes", no: "No", unknown: "Unknown (Teabox intake)" },
};

export const AUDIT_LABELS = [
  { key: "KEEP", label: "Keep", tone: "bg-white", effect: "Nothing changes — marks the item as reviewed." },
  {
    key: "EXPIRED_TO_STORE",
    label: "Expired → Store",
    tone: "bg-gold",
    effect: "Moves each item to the store's own account. It stays on the floor; a sale credits no consignor.",
  },
  { key: "DONATE", label: "Donate", tone: "bg-bone", effect: "Sets status to Donated — off the floor." },
  {
    key: "RETURN",
    label: "Return",
    tone: "bg-bone",
    effect: "Sets status to Returned (to the consignor) — off the floor.",
  },
  {
    key: "WRITE_OFF",
    label: "Write Off",
    tone: "bg-ink text-white",
    effect: "Sets status to Disposed (missing / damaged) — off the floor.",
  },
] as const;
export type AuditLabelKey = (typeof AUDIT_LABELS)[number]["key"];

export function labelOf(key: string): string {
  return AUDIT_LABELS.find((l) => l.key === key)?.label ?? key;
}

// "EXPIRED_TO_STORE:applied" → "Expired → Store (applied)"
export function valueLabel(dim: Dimension, value: string): string {
  if (dim === "label") {
    if (value === "unlabeled") return "Unlabeled";
    const [key, applied] = value.split(":");
    return `${labelOf(key)}${applied ? " (applied)" : ""}`;
  }
  if (dim === "age" && value === "current") return `Last ${consignmentDays} days`;
  if (dim === "age" && value === "90d-1y") return `${consignmentDays} days – 1 year`;
  if (dim === "expired" && value === "expired") return `Expired (unsold > ${consignmentDays} days)`;
  return VALUE_LABELS[dim]?.[value] ?? value;
}

export function dimensionLabel(dim: Dimension): string {
  return DIMENSIONS.find((d) => d.key === dim)?.label ?? dim;
}

export const money = (v: number) =>
  `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const money0 = (v: number) => `$${Math.round(v).toLocaleString()}`;
