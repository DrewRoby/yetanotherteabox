import { z } from "zod";
import { prisma } from "../lib/prisma";

// Colored Tag Mode (Store.coloredTagMode, 0.2.6) — Hidden Treasures' markdowns.
//
// The floor uses colored tags: every item taken in during one month gets that month's
// color, and wall signs say what each color is off ("Blue 25% / Red 50% / Yellow 75%").
// The colors are tracked entirely outside Teabox (Drew, 2026-12-05); Teabox only needs
// the two schedules:
//
// - SHOPPER (what the till charges): whole local calendar months counted from the 1st
//   of the month after intake, so a color steps down all at once on the 1st and every
//   item spends at least a month at full price. Default: 25% off 1 month after that
//   1st, 50% after 2, 75% after 3. Intake Oct 15 → full price to Nov 30, 25% off in
//   December, 50% in January, 75% from February.
// - CONSIGNOR (what the consignor's split is figured on): days from intake, Liberty's
//   own schedule (MARKDOWN for price code "50/50": 75/50/25% of price remaining at
//   30/60/90 days) — so the same item is 25% off for the consignor from Nov 14.
//
// The consignor's clock runs ahead, so the split is usually figured on a lower price
// than the shopper paid; the shop keeps the difference (Sale.consignorPrice records it).
//
// Only live consignments are marked down: a consignor's (or Lost & Found's) item whose
// split pays the consignor something, still inside the consignment period. Once it
// expires (Store.consignmentDays after intake — 120 at Hidden Treasures) it's the shop's and goes back to full price —
// any discount then is the cashier's call (a price override at the register). Store-
// owned stock, booth owners' and vendors' items are never marked down here.

export const shopperStepSchema = z.object({
  months: z.number().int().min(0).max(36),
  percentOff: z.number().min(0).max(100),
});
export const consignorStepSchema = z.object({
  days: z.number().int().min(0).max(3650),
  percentOff: z.number().min(0).max(100),
});
export type ShopperStep = z.infer<typeof shopperStepSchema>;
export type ConsignorStep = z.infer<typeof consignorStepSchema>;

export const DEFAULT_SHOPPER_MARKDOWNS: ShopperStep[] = [
  { months: 1, percentOff: 25 },
  { months: 2, percentOff: 50 },
  { months: 3, percentOff: 75 },
];
export const DEFAULT_CONSIGNOR_MARKDOWNS: ConsignorStep[] = [
  { days: 30, percentOff: 25 },
  { days: 60, percentOff: 50 },
  { days: 90, percentOff: 75 },
];

export interface ColoredTagSettings {
  coloredTagMode: boolean;
  shopperMarkdowns: ShopperStep[];
  consignorMarkdowns: ConsignorStep[];
  consignmentDays: number;
}

function parseSteps<T>(json: string | null, schema: z.ZodType<T>, fallback: T[]): T[] {
  if (!json) return fallback;
  try {
    const parsed = z.array(schema).safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}

export function settingsFromStore(store: {
  consignmentDays: number;
  coloredTagMode: boolean;
  shopperMarkdowns: string | null;
  consignorMarkdowns: string | null;
}): ColoredTagSettings {
  return {
    coloredTagMode: store.coloredTagMode,
    shopperMarkdowns: parseSteps(store.shopperMarkdowns, shopperStepSchema, DEFAULT_SHOPPER_MARKDOWNS),
    consignorMarkdowns: parseSteps(store.consignorMarkdowns, consignorStepSchema, DEFAULT_CONSIGNOR_MARKDOWNS),
    consignmentDays: store.consignmentDays,
  };
}

export async function coloredTagSettings(storeId: string): Promise<ColoredTagSettings> {
  const store = await prisma.store.findUniqueOrThrow({
    where: { id: storeId },
    select: { consignmentDays: true, coloredTagMode: true, shopperMarkdowns: true, consignorMarkdowns: true },
  });
  return settingsFromStore(store);
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Local calendar dates throughout (root CLAUDE.md's local-vs-UTC gotcha): the shop's
// months and days are the ones on its own wall calendar.
export function shopperClockStart(intakeDate: Date): Date {
  return new Date(intakeDate.getFullYear(), intakeDate.getMonth() + 1, 1);
}
function shopperStepDate(intakeDate: Date, months: number): Date {
  return new Date(intakeDate.getFullYear(), intakeDate.getMonth() + 1 + months, 1);
}
function consignorStepDate(intakeDate: Date, days: number): Date {
  return new Date(intakeDate.getFullYear(), intakeDate.getMonth(), intakeDate.getDate() + days);
}

function roundCents(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface ItemForPricing {
  price: number;
  intakeDate: Date;
  consignorPercent: number | null;
  account: { accountType: string; isStoreAccount: boolean; splitPercent: number | null };
}

// What Colored Tag Mode does to one item right now. `applies` false = it charges and
// credits the tag price (mode off, not a live consignment, or expired).
export interface ItemPricing {
  applies: boolean;
  expired: boolean; // a consignment past its period: the shop's, back to full price
  listPrice: number;
  shopperPrice: number;
  shopperPercentOff: number;
  nextShopperStep: { date: string; percentOff: number } | null;
  consignorPrice: number;
  consignorPercentOff: number;
  nextConsignorStep: { date: string; percentOff: number } | null;
  expiresAt: string | null;
}

// Consignments that the schedules cover: the same set expiredConsignmentWhere() in
// expiry.service.ts would expire (plus Lost & Found, whose proceeds go to a consignor
// once claimed).
export function isMarkdownEligible(item: ItemForPricing): boolean {
  const { account } = item;
  if (account.isStoreAccount) return false;
  if (account.accountType !== "CONSIGNOR" && account.accountType !== "HOLDING") return false;
  const share = item.consignorPercent ?? account.splitPercent ?? 100;
  return share > 0;
}

function currentStep<T extends { percentOff: number }>(steps: T[], dateOf: (s: T) => Date, now: Date) {
  const sorted = [...steps].sort((a, b) => dateOf(a).getTime() - dateOf(b).getTime());
  let percentOff = 0;
  let next: { date: string; percentOff: number } | null = null;
  for (const s of sorted) {
    const at = dateOf(s);
    if (at.getTime() <= now.getTime()) percentOff = s.percentOff;
    else {
      next = { date: at.toISOString(), percentOff: s.percentOff };
      break;
    }
  }
  return { percentOff, next };
}

export function priceItem(item: ItemForPricing, settings: ColoredTagSettings, now = new Date()): ItemPricing {
  const full: ItemPricing = {
    applies: false,
    expired: false,
    listPrice: item.price,
    shopperPrice: item.price,
    shopperPercentOff: 0,
    nextShopperStep: null,
    consignorPrice: item.price,
    consignorPercentOff: 0,
    nextConsignorStep: null,
    expiresAt: null,
  };
  if (!settings.coloredTagMode || !isMarkdownEligible(item)) return full;

  // Same expiry rule as expiredConsignmentWhere(): intake older than the period.
  const expiresAt = new Date(item.intakeDate.getTime() + settings.consignmentDays * DAY_MS);
  if (now.getTime() > expiresAt.getTime()) return { ...full, expired: true, expiresAt: expiresAt.toISOString() };

  const shopper = currentStep(settings.shopperMarkdowns, (s) => shopperStepDate(item.intakeDate, s.months), now);
  const consignor = currentStep(settings.consignorMarkdowns, (s) => consignorStepDate(item.intakeDate, s.days), now);
  return {
    applies: true,
    expired: false,
    listPrice: item.price,
    shopperPrice: roundCents((item.price * (100 - shopper.percentOff)) / 100),
    shopperPercentOff: shopper.percentOff,
    nextShopperStep: shopper.next,
    consignorPrice: roundCents((item.price * (100 - consignor.percentOff)) / 100),
    consignorPercentOff: consignor.percentOff,
    nextConsignorStep: consignor.next,
    expiresAt: expiresAt.toISOString(),
  };
}

// The consignor price to record on a Sale for a line charged `salePrice`: the
// consignor's schedule price, but never more than what was actually charged (a cashier
// who discounts deeper than the schedule shares that discount with the consignor, as
// Liberty did). Null = credit on salePrice (mode off / not a live consignment / same).
export function consignorPriceForSale(pricing: ItemPricing, salePrice: number): number | null {
  if (!pricing.applies) return null;
  const basis = Math.min(pricing.consignorPrice, salePrice);
  return basis === salePrice ? null : basis;
}
