import { randomUUID } from "crypto";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { recordAudit } from "../lib/audit";
import { parseTagNumber } from "../lib/barcode";
import { consignorShareOf, creditBasisOf, isBalanceBearing } from "../services/accounts.service";
import { coloredTagSettings, consignorPriceForSale, priceItem, type ColoredTagSettings } from "../services/coloredTags.service";

// Every item the register shows carries `pricing` (Colored Tag Mode's shopper/consignor
// prices — services/coloredTags.service.ts); with the mode off it's the tag price.
const ACCOUNT_FOR_PRICING = { select: { name: true, accountType: true, isStoreAccount: true, splitPercent: true } } as const;
function withPricing<T extends Parameters<typeof priceItem>[0]>(item: T, settings: ColoredTagSettings) {
  return { ...item, pricing: priceItem(item, settings) };
}

export const posRouter = Router();

// The item's main photo, so the register can check the item against its tag.
const MAIN_PHOTO = { orderBy: { sortOrder: "asc" as const }, take: 1, select: { id: true } };
posRouter.use(authenticate, requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER", "EMPLOYEE", "REGISTER"));

// Exact-match lookup for the scan/SKU field: a scanned barcode (the sku) or a typed tag
// number ("4545-12").
posRouter.get("/lookup", async (req, res) => {
  const code = String(req.query.code || "").trim();
  const tag = parseTagNumber(code);
  const item = await prisma.item.findFirst({
    where: { storeId: req.session!.storeId, status: "AVAILABLE", ...(tag ?? { sku: code }) },
    include: { account: ACCOUNT_FOR_PRICING, photos: MAIN_PHOTO },
  });
  if (!item) {
    // A donated item scanned at the till is still on the floor (a mass donate in
    // Inventory Audit marks items without anyone pulling them): offer to flip it to store
    // inventory and sell it (POST /items/:id/flip-to-store), rather than "not found".
    const donated = await prisma.item.findFirst({
      where: { storeId: req.session!.storeId, status: "DONATED", ...(tag ?? { sku: code }) },
      include: { account: { select: { name: true } }, photos: MAIN_PHOTO },
    });
    if (donated) {
      return res.status(409).json({ error: "This item was marked donated", donated });
    }
    return res.status(404).json({ error: "No available item with that tag number or SKU" });
  }
  res.json(withPricing(item, await coloredTagSettings(req.session!.storeId)));
});

// "Search Inventory" modal for tagless items (tasks 373b9ec4 / 1f21c808) — searches
// description/brand/category rather than requiring an exact code.
posRouter.get("/inventory-search", async (req, res) => {
  const { q, category, size, brand, page } = req.query;
  const pageNum = Math.max(1, Number(page) || 1);
  const pageSize = 20;
  const where = {
    storeId: req.session!.storeId,
    status: "AVAILABLE",
    ...(category ? { category: String(category) } : {}),
    ...(size ? { size: String(size) } : {}),
    ...(brand ? { brand: { contains: String(brand) } } : {}),
    ...(q
      ? (parseTagNumber(String(q)) ?? {
          OR: [
            { description: { contains: String(q) } },
            { brand: { contains: String(q) } },
            { category: { contains: String(q) } },
          ],
        })
      : {}),
  };
  const [results, total] = await Promise.all([
    prisma.item.findMany({
      where,
      include: { account: ACCOUNT_FOR_PRICING, photos: MAIN_PHOTO },
      orderBy: { intakeDate: "desc" },
      skip: (pageNum - 1) * pageSize,
      take: pageSize,
    }),
    prisma.item.count({ where }),
  ]);
  const settings = await coloredTagSettings(req.session!.storeId);
  res.json({ results: results.map((i) => withPricing(i, settings)), total, page: pageNum, pageSize });
});

const checkoutItemSchema = z.object({ itemId: z.string(), salePrice: z.number().positive() });
const checkoutSchema = z.object({
  items: z.array(checkoutItemSchema).min(1),
  paymentType: z.enum(["CASH", "CARD", "STORE_CREDIT"]),
  registerName: z.string().optional(),
});

// Checkout: creates one Sale per cart line, flips each Item to SOLD, and credits the
// owning Account's balance by its split (skipped for DONOR/STORE accounts, matching
// "no payouts for Donors" from tasks.json's account-type task).
// `salePrice` is what the shopper is charged: the register sends the item's pricing
// .shopperPrice unless the cashier overrode it (a discount — audited as PRICE_OVERRIDE).
// With Colored Tag Mode on, the consignor's credit is figured on Sale.consignorPrice
// (their own markdown schedule, never above what was charged) — computed here from the
// server's own clock, never taken from the client.
posRouter.post("/checkout", async (req, res) => {
  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const session = req.session!;

  // One checkout = one transaction (ticket): every line shares its id and timestamp, so
  // reports count tickets, not lines (Sale.transactionId — see schema.prisma).
  const transactionId = randomUUID();
  const saleDate = new Date();
  const settings = await coloredTagSettings(session.storeId);
  const sales = [];
  for (const line of parsed.data.items) {
    const item = await prisma.item.findFirst({
      where: { id: line.itemId, storeId: session.storeId, status: "AVAILABLE" },
      include: { account: true },
    });
    if (!item) {
      return res.status(409).json({ error: `Item ${line.itemId} is not available for sale` });
    }

    const pricing = priceItem(item, settings, saleDate);
    const consignorPrice = consignorPriceForSale(pricing, line.salePrice);
    const sale = await prisma.sale.create({
      data: {
        itemId: item.id,
        salePrice: line.salePrice,
        listPrice: item.price,
        consignorPrice,
        paymentType: parsed.data.paymentType,
        registerName: parsed.data.registerName,
        processedById: session.sub,
        storeId: session.storeId,
        transactionId,
        saleDate,
      },
    });

    await prisma.item.update({
      where: { id: item.id },
      data: {
        status: "SOLD",
        soldAt: sale.saleDate, // denormalized for Inventory sorting — see schema.prisma
        history: {
          create: [
            {
              changeType: "STATUS_CHANGE",
              oldValue: "AVAILABLE",
              newValue: "SOLD",
              changedById: session.sub,
              activeRole: session.activeRole,
            },
          ],
        },
      },
    });

    // lastSaleAt for every account type (the Accounts list shows it on all tabs); the
    // balance credit only for balance-bearing ones.
    const credit = isBalanceBearing(item.account)
      ? consignorShareOf(creditBasisOf(sale), item.consignorPercent ?? item.account.splitPercent)
      : null;
    await prisma.account.update({
      where: { id: item.account.id },
      data: {
        lastSaleAt: sale.saleDate,
        ...(credit !== null ? { currentBalance: { increment: credit } } : {}),
      },
    });

    await recordAudit(session, "Sale", sale.id, "CHECKOUT", {
      itemId: item.id,
      salePrice: line.salePrice,
      ...(pricing.applies ? { shopperPrice: pricing.shopperPrice, consignorPrice: sale.consignorPrice ?? line.salePrice } : {}),
    });
    if (Math.abs(line.salePrice - pricing.shopperPrice) >= 0.005) {
      await recordAudit(session, "Sale", sale.id, "PRICE_OVERRIDE", {
        itemId: item.id,
        listPrice: item.price,
        expectedPrice: pricing.shopperPrice,
        salePrice: line.salePrice,
      });
    }
    sales.push(sale);
  }

  res.status(201).json({ sales });
});
