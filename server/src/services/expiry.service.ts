import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import type { SessionClaims } from "../lib/jwt";
import { recordAudit } from "../lib/audit";

// Consignment expiry (Hidden Treasures' policy; the period is Store.consignmentDays —
// 120 days there, 90 by default): an unsold consignment past the consignment period is
// the store's. With Store.autoFlipToStore on, Teabox moves it to store inventory itself
// (Drew, 2026-12-06 — it used to mark it DONATED): it stays on the floor, now on the
// built-in STORE account, so a later sale credits nobody. Staff decide what to get rid
// of afterwards — Inventory Audit's "Flipped from consignment" preset + the Donate label
// is the mass donate. flipToStore() below does the same for one item by hand (item page,
// or the register when a donated item is scanned). Both ignore the consignor's old
// "donate if unsold" flag — the store's policy overrides it.

const DAY_MS = 24 * 60 * 60 * 1000;
export const SYSTEM_ROLE = "SYSTEM"; // ItemHistory.activeRole / AuditLog.activeRole for automatic changes
export const EXPIRED_CONSIGNMENT = "Expired Consignment"; // Item.consignmentType of a flipped item

// An expired consignment: still on the floor, on an ordinary consignor's account, in
// past the consignment period, and actually consigned — an item whose split pays the
// consignor nothing ("100% to store") is effectively the store's already. Booth
// owners' and vendors' items, Lost & Found (HOLDING) and store-owned stock never expire.
export function expiredConsignmentWhere(storeId: string, consignmentDays: number, now: Date): Prisma.ItemWhereInput {
  return {
    storeId,
    status: { in: ["AVAILABLE", "PENDING"] },
    intakeDate: { lt: new Date(now.getTime() - consignmentDays * DAY_MS) },
    account: { accountType: "CONSIGNOR", isStoreAccount: false },
    OR: [
      { consignorPercent: { gt: 0 } },
      { consignorPercent: null, account: { OR: [{ splitPercent: null }, { splitPercent: { gt: 0 } }] } },
    ],
  };
}

// Moves consignments to the store's built-in STORE account in batches: consignmentType
// "Expired Consignment", flippedAt = now (the store's acquisition date, for Year-End
// Inventory), status unchanged, tag number kept (it's what's printed on the tag). One
// ItemHistory entry per item. Shared by the automatic job and Inventory Audit's
// "Expired → Store" label (which passes `extra` to mark the label applied).
export async function flipItemsToStore(
  items: { id: string; account: { name: string } }[],
  storeAccount: { id: string; name: string },
  opts: { now: Date; changedById: string | null; activeRole: string; note: string; extra?: Prisma.ItemUpdateManyMutationInput }
) {
  for (let k = 0; k < items.length; k += 500) {
    const batch = items.slice(k, k + 500);
    await prisma.$transaction([
      prisma.item.updateMany({
        where: { id: { in: batch.map((b) => b.id) } },
        data: { accountId: storeAccount.id, consignmentType: EXPIRED_CONSIGNMENT, flippedAt: opts.now, ...opts.extra },
      }),
      prisma.itemHistory.createMany({
        data: batch.map((b) => ({
          itemId: b.id,
          changeType: "EDIT",
          oldValue: `account: ${b.account.name}`,
          newValue: `account: ${storeAccount.name} (${opts.note})`,
          changedById: opts.changedById,
          activeRole: opts.activeRole,
          timestamp: opts.now,
        })),
      }),
    ]);
  }
}

// Moves every expired consignment to store inventory, for each store with
// autoFlipToStore on (or just `storeId`). Idempotent — a flipped item is store-owned,
// so it never matches again. Returns how many moved.
export async function runAutoFlip(storeId?: string): Promise<number> {
  const stores = await prisma.store.findMany({
    where: { autoFlipToStore: true, ...(storeId ? { id: storeId } : {}) },
    select: { id: true, consignmentDays: true },
  });
  let total = 0;
  for (const store of stores) {
    const now = new Date();
    const items = await prisma.item.findMany({
      where: expiredConsignmentWhere(store.id, store.consignmentDays, now),
      select: { id: true, account: { select: { name: true } } },
    });
    if (items.length === 0) continue;
    const storeAccount = await prisma.account.findFirstOrThrow({ where: { storeId: store.id, accountType: "STORE" } });
    await flipItemsToStore(items, storeAccount, {
      now,
      changedById: null,
      activeRole: SYSTEM_ROLE,
      note: `consignment expired after ${store.consignmentDays} days — automatic`,
    });
    await prisma.auditLog.create({
      data: {
        entity: "Store",
        entityId: store.id,
        action: "AUTO_FLIP_TO_STORE",
        activeRole: SYSTEM_ROLE,
        details: JSON.stringify({ items: items.length, consignmentDays: store.consignmentDays, toAccountId: storeAccount.id }),
      },
    });
    total += items.length;
  }
  return total;
}

// Runs the job now and then hourly while the server is up — a shop's install isn't
// always running, so "daily at midnight" could be missed; hourly catches up on start.
export function startAutoFlipTimer() {
  const run = () =>
    runAutoFlip()
      .then((n) => n && console.log(`Auto-flip: ${n.toLocaleString()} expired consignment(s) moved to store inventory`))
      .catch((err) => console.error("Auto-flip failed", err));
  setTimeout(run, 5_000).unref();
  setInterval(run, 60 * 60 * 1000).unref();
}

type FlipItem = {
  status: string;
  intakeDate: Date;
  consignorPercent: number | null;
  account: { accountType: string; isStoreAccount: boolean; splitPercent: number | null };
};

// Can this item be flipped to store inventory? A DONATED item (it turned out to still
// be here — whoever owned it), or an expired consignment still on the floor.
export function flipReason(item: FlipItem, consignmentDays: number, now = new Date()): "donated" | "expired" | null {
  if (item.status === "DONATED") return "donated";
  if (item.status !== "AVAILABLE" && item.status !== "PENDING") return null;
  const a = item.account;
  if (a.accountType !== "CONSIGNOR" || a.isStoreAccount) return null;
  if ((item.consignorPercent ?? a.splitPercent ?? 100) <= 0) return null;
  return item.intakeDate.getTime() < now.getTime() - consignmentDays * DAY_MS ? "expired" : null;
}

export class FlipError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

// Flip to store inventory: the item goes back on the floor (AVAILABLE) as the store's —
// moved to the built-in STORE account (a later sale credits nobody), consignmentType
// "Expired Consignment", flippedAt = now (the store's acquisition date, for the
// year-end inventory count). A donated item already on a store account just comes back
// AVAILABLE. Its tag number stays — it's what's printed on the tag.
export async function flipToStore(session: SessionClaims, itemId: string) {
  const now = new Date();
  const item = await prisma.item.findFirst({
    where: { id: itemId, storeId: session.storeId },
    include: { account: true },
  });
  if (!item) throw new FlipError(404, "Item not found");
  const { consignmentDays } = await prisma.store.findUniqueOrThrow({ where: { id: session.storeId }, select: { consignmentDays: true } });
  const reason = flipReason(item, consignmentDays, now);
  if (!reason) {
    throw new FlipError(409, "Only a donated item, or a consignment past its consignment period, can be flipped to store inventory");
  }
  const storeOwned = item.account.accountType === "STORE" || item.account.isStoreAccount;
  const storeAccount = storeOwned
    ? item.account
    : await prisma.account.findFirstOrThrow({ where: { storeId: session.storeId, accountType: "STORE" } });
  const fromConsignment = !storeOwned && item.account.accountType !== "HOLDING";

  const history: Prisma.ItemHistoryCreateWithoutItemInput[] = [];
  if (item.status !== "AVAILABLE") {
    history.push({ changeType: "STATUS_CHANGE", oldValue: item.status, newValue: "AVAILABLE (flipped to store inventory)" });
  }
  if (!storeOwned) {
    history.push({
      changeType: "EDIT",
      oldValue: null,
      newValue: `flipped to store inventory: account ${item.account.name} → ${storeAccount.name}`,
    });
  }
  const updated = await prisma.item.update({
    where: { id: item.id },
    data: {
      status: "AVAILABLE",
      donatedAt: null,
      ...(storeOwned ? {} : { accountId: storeAccount.id }),
      ...(fromConsignment ? { consignmentType: EXPIRED_CONSIGNMENT, flippedAt: now } : {}),
      history: {
        create: history.map((h) => ({ ...h, timestamp: now, changedBy: { connect: { id: session.sub } }, activeRole: session.activeRole })),
      },
    },
    include: { account: { select: { name: true } } },
  });
  await recordAudit(session, "Item", item.id, "FLIP_TO_STORE", {
    reason,
    fromStatus: item.status,
    fromAccountId: item.accountId,
    toAccountId: storeAccount.id,
  });
  return updated;
}
