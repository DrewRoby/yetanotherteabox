import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { BALANCE_BEARING_ACCOUNT_TYPES, type AccountType } from "../lib/enums";

// THE rule for "is this account owed money": its type must be balance-bearing AND it
// must not be flagged as one of the store's own accounts (Account.isStoreAccount —
// e.g. a per-year "2019 Inventory" bucket, which is store-owned stock under a
// CONSIGNOR type). Balance credits at checkout, payouts, balance display and the
// payout reports all go through this; don't test BALANCE_BEARING_ACCOUNT_TYPES alone.
export function isBalanceBearing(account: { accountType: string; isStoreAccount: boolean }): boolean {
  return BALANCE_BEARING_ACCOUNT_TYPES.includes(account.accountType as AccountType) && !account.isStoreAccount;
}

// Prisma `where` fragment matching exactly the accounts isBalanceBearing() accepts.
export const BALANCE_BEARING_WHERE = {
  accountType: { in: BALANCE_BEARING_ACCOUNT_TYPES as string[] },
  isStoreAccount: false,
} satisfies Prisma.AccountWhereInput;

// Donor and store-owned accounts are never owed money. This trims financial fields out
// of the API response entirely (rather than just hiding them in the UI) so such a
// profile cannot leak a balance to any client, per app_flow_document.md's
// account-type rules.
export function serializeAccount(account: {
  id: string;
  accountType: string;
  isStoreAccount: boolean;
  isActive: boolean;
  accountNumber: number | null;
  name: string;
  email: string | null;
  phone: string | null;
  splitPercent: number | null;
  currentBalance: number;
  lastSaleAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: account.id,
    accountNumber: account.accountNumber,
    accountType: account.accountType,
    isStoreAccount: account.isStoreAccount,
    isActive: account.isActive,
    name: account.name,
    email: account.email,
    phone: account.phone,
    splitPercent: account.splitPercent,
    createdAt: account.createdAt,
    lastSaleAt: account.lastSaleAt,
    ...(isBalanceBearing(account) ? { currentBalance: account.currentBalance } : {}),
  };
}

// What a sale credits the owning account — the single formula shared by POS checkout
// (which adds it to currentBalance) and payout itemization (which reports it per line).
// Callers pass the item's own split when it has one (`item.consignorPercent ??
// account.splitPercent` — migrated Liberty items carry a per-item split).
export function consignorShareOf(salePrice: number, splitPercent: number | null): number {
  return (salePrice * (splitPercent ?? 100)) / 100;
}

// The price a sale's consignor credit is figured on: Sale.consignorPrice when Colored
// Tag Mode recorded one (the consignor's markdown clock runs ahead of the shopper's —
// services/coloredTags.service.ts), else what the shopper paid. Every credit — checkout,
// payout itemization, Lost & Found claims, statements — passes this to consignorShareOf.
export function creditBasisOf(sale: { salePrice: number; consignorPrice?: number | null }): number {
  return sale.consignorPrice ?? sale.salePrice;
}

// The account's sales not yet covered by a payout — what its next payout will itemize:
// no PayoutLine *and* sold after the account's latest PAID payout (see
// generatePaidPayout for why the date floor). Shared with the payout statement report
// (services/payoutReport.service.ts) so "sold, not yet paid" there matches exactly what
// a payout would pay.
export async function unpaidSalesOf(accountId: string) {
  const lastPaid = await prisma.payout.findFirst({
    where: { accountId, status: "PAID" },
    orderBy: { createdAt: "desc" },
  });
  const floor = lastPaid ? lastPaid.paidAt ?? lastPaid.createdAt : null;
  return prisma.sale.findMany({
    where: {
      item: { accountId },
      payoutLines: { none: {} },
      // A sale claimed off a HOLDING account after the floor counts too, however old
      // the sale itself is — its credit only reached this account at claim time.
      ...(floor ? { OR: [{ saleDate: { gt: floor } }, { item: { claimedAt: { gt: floor } } }] } : {}),
    },
    include: {
      item: {
        select: {
          id: true,
          sku: true,
          tagAccountNumber: true,
          accountItemNumber: true,
          description: true,
          category: true,
          consignorPercent: true,
        },
      },
    },
    orderBy: { saleDate: "asc" },
  });
}

// Pays out an account's full current balance as one PAID Payout, itemized with a SALE
// line per sale not yet covered by any earlier payout. Unpaid = no PayoutLine *and*
// sold after the account's latest PAID payout: the date floor keeps historical sales
// that a migrated system never itemized (Liberty left ~3% of its sale credits
// unlinked) from being swept into today's check. Whatever the itemized lines don't
// account for (e.g. a balance carried over from migration) becomes one explicit
// ADJUSTMENT line, so lines always sum to the amount actually paid.
export async function generatePaidPayout(account: {
  id: string;
  currentBalance: number;
  splitPercent: number | null;
}) {
  const amount = account.currentBalance;
  const unpaidSales = await unpaidSalesOf(account.id);

  const lines: { lineType: string; itemId?: string; saleId?: string; description: string | null; amount: number }[] =
    unpaidSales.map((s) => ({
      lineType: "SALE",
      itemId: s.item.id,
      saleId: s.id,
      description: s.item.description,
      amount: roundCents(consignorShareOf(creditBasisOf(s), s.item.consignorPercent ?? account.splitPercent)),
    }));
  const remainder = roundCents(amount - lines.reduce((sum, l) => sum + l.amount, 0));
  if (remainder !== 0) {
    lines.push({ lineType: "ADJUSTMENT", description: "Balance not attributable to itemized sales", amount: remainder });
  }

  const paidAt = new Date();
  return prisma.$transaction(async (tx) => {
    const payout = await tx.payout.create({
      data: {
        payoutNumber: await nextPayoutNumber(tx),
        accountId: account.id,
        amount,
        status: "PAID",
        paidAt,
        lines: { create: lines },
      },
    });
    await tx.account.update({ where: { id: account.id }, data: { currentBalance: 0 } });
    // Item.paidOutAt is denormalized for Inventory sorting/filtering (see schema.prisma).
    const itemIds = lines.flatMap((l) => (l.itemId ? [l.itemId] : []));
    if (itemIds.length) await tx.item.updateMany({ where: { id: { in: itemIds } }, data: { paidOutAt: paidAt } });
    return payout;
  });
}

// Payout.payoutNumber for a new payout. Call inside the same interactive transaction
// as the create — SQLite serializes writer transactions, so max+1 is race-free there
// (same reasoning as Item.itemNumber in items.routes.ts). Continues after the highest
// existing number, so it also continues a migrated system's numbering.
export async function nextPayoutNumber(tx: Prisma.TransactionClient): Promise<number> {
  const { _max } = await tx.payout.aggregate({ _max: { payoutNumber: true } });
  return (_max.payoutNumber ?? 0) + 1;
}

function roundCents(n: number): number {
  return Math.round(n * 100) / 100;
}

// Account.accountNumber for a new account: one past the end of the store's ordinary
// numbering — the first run of numbers with no gap over ACCOUNT_NUMBER_GAP — so it
// continues a migrated system's sequence but not its reserved high numbers (Hidden
// Treasures' Liberty data runs 0–4545, then has special accounts at 5000, 7000, 30062,
// 60001, 800xx store buckets, 999997 "Purged Account", 999999 "Cash Sales"). The result
// is always unused: past the run's end, the next number in use is more than the gap
// away. Call inside the same interactive transaction as the create (same reasoning as
// nextPayoutNumber) — or just use createNumberedAccount below.
export const ACCOUNT_NUMBER_GAP = 100;
export async function nextAccountNumber(tx: Prisma.TransactionClient, storeId: string): Promise<number> {
  const [row] = await tx.$queryRaw<{ last: bigint | number | null }[]>`
    SELECT MIN(a."accountNumber") AS "last" FROM "Account" a
    WHERE a."storeId" = ${storeId} AND a."accountNumber" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "Account" b WHERE b."storeId" = a."storeId"
        AND b."accountNumber" > a."accountNumber" AND b."accountNumber" <= a."accountNumber" + ${ACCOUNT_NUMBER_GAP}
    )`;
  return row?.last == null ? 1 : Number(row.last) + 1;
}

// Every path that creates an Account goes through this, so each one gets a number.
export async function createNumberedAccount(data: Omit<Prisma.AccountUncheckedCreateInput, "accountNumber">) {
  return prisma.$transaction(async (tx) =>
    tx.account.create({ data: { ...data, accountNumber: await nextAccountNumber(tx, data.storeId) } })
  );
}

export async function getOrCreateStoreAccount(storeId: string) {
  const existing = await prisma.account.findFirst({ where: { storeId, accountType: "STORE" } });
  if (existing) return existing;
  return createNumberedAccount({ storeId, accountType: "STORE", name: "Store-Owned Inventory" });
}
