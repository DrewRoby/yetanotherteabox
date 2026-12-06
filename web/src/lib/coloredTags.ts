// Colored Tag Mode (server: services/coloredTags.service.ts). The register, item page
// and Settings read an item's `pricing`; the tag colors themselves are tracked outside
// Teabox, so this only ever talks about discounts and dates.

export interface ItemPricing {
  applies: boolean;
  expired: boolean;
  listPrice: number;
  shopperPrice: number;
  shopperPercentOff: number;
  nextShopperStep: { date: string; percentOff: number } | null;
  consignorPrice: number;
  consignorPercentOff: number;
  nextConsignorStep: { date: string; percentOff: number } | null;
  expiresAt: string | null;
}

export interface ShopperStep {
  months: number;
  percentOff: number;
}
export interface ConsignorStep {
  days: number;
  percentOff: number;
}

const shortDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

// One line for the register / item page: "Tag 25% off · next 50% off Jan 1, 2027".
export function shopperLabel(p: ItemPricing): string | null {
  if (p.expired) return "Consignment expired — full price (discount at your discretion)";
  if (!p.applies) return null;
  const now = p.shopperPercentOff > 0 ? `Tag ${p.shopperPercentOff}% off` : "Full price";
  const next = p.nextShopperStep ? ` · ${p.nextShopperStep.percentOff}% off from ${shortDate(p.nextShopperStep.date)}` : "";
  return now + next;
}

export function consignorLabel(p: ItemPricing): string | null {
  if (!p.applies) return null;
  const now = p.consignorPercentOff > 0 ? `${p.consignorPercentOff}% off` : "full price";
  const next = p.nextConsignorStep ? ` · ${p.nextConsignorStep.percentOff}% off from ${shortDate(p.nextConsignorStep.date)}` : "";
  return `Consignor split on ${now}${next}`;
}

export { shortDate };
