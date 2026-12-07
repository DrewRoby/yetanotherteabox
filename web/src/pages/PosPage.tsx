import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api/client";
import { Button, Card } from "../components/Card";
import { itemNo } from "../lib/itemNumber";
import { type ItemPricing, shopperLabel } from "../lib/coloredTags";
import { PhotoThumb } from "../components/PhotoThumb";

// Lazy: pulls in the @zxing/browser decoder, which is sizable and only needed once
// someone actually opens the camera scanner.
const BarcodeScanner = lazy(() => import("../components/BarcodeScanner").then((m) => ({ default: m.BarcodeScanner })));

interface CartItem {
  itemId: string;
  sku: string;
  itemNo: string; // "<account#>-<item#>" (or the SKU when an item has none)
  description: string;
  accountName: string;
  price: number; // what this line charges: the shopper price, or the cashier's override
  expectedPrice: number; // the shopper price (Colored Tag Mode) or tag price
  tagPrice: number;
  pricingNote: string | null; // shopperLabel() — markdown / expired note
  photoId: string | null; // main photo — to check the item against its tag
}

interface SearchResult {
  id: string;
  sku: string;
  tagAccountNumber: number | null;
  accountItemNumber: number | null;
  description: string;
  price: number;
  account: { name: string };
  pricing?: ItemPricing; // absent on a just-flipped item (store stock: tag price)
  photos?: { id: string }[]; // main photo only (server: MAIN_PHOTO in pos.routes.ts)
}
type PosItem = SearchResult;

export function PosPage() {
  const [scanCode, setScanCode] = useState("");
  const [cart, setCart] = useState<CartItem[]>([]);
  const [scanError, setScanError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [saleComplete, setSaleComplete] = useState(false);
  const scanInputRef = useRef<HTMLInputElement>(null);

  const total = cart.reduce((sum, i) => sum + i.price, 0);

  function focusScanInput() {
    scanInputRef.current?.focus();
  }

  // A USB HID scanner (e.g. the NetumScan NSA5) is just a keyboard that types the
  // decoded code + a terminator (Enter, by that device's default) into whatever
  // element currently has focus — there's no driver or serial protocol involved, so
  // this plain input is the entire integration. That means focus has to stay pinned
  // here during normal register use, or a clerk clicking anywhere else on the page
  // (without deliberately reopening a modal) would swallow the next scan into the
  // void. Re-focus after every state change that could have moved it, and on any
  // stray click outside another field/button/modal.
  useEffect(() => {
    focusScanInput();
  }, []);

  useEffect(() => {
    if (modalOpen || cameraOpen) return;
    function handleDocumentClick(e: MouseEvent) {
      const target = e.target as HTMLElement;
      if (target.closest("input, textarea, select, button, a")) return;
      focusScanInput();
    }
    document.addEventListener("click", handleDocumentClick);
    return () => document.removeEventListener("click", handleDocumentClick);
  }, [modalOpen, cameraOpen]);

  async function lookupCode(code: string) {
    setScanError(null);
    try {
      const item = await api.get<PosItem>(
        `/pos/lookup?code=${encodeURIComponent(code)}`
      );
      addToCart(item);
    } catch (err) {
      // An auto-donated consignment that's still on the floor: offer to flip it to store
      // inventory and ring it up (server: POST /items/:id/flip-to-store).
      const donated = err instanceof ApiError && err.status === 409 ? (err.body as { donated?: PosItem } | null)?.donated : undefined;
      if (donated) {
        await offerFlip(donated);
      } else {
        setScanError(err instanceof ApiError ? "No available item with that code." : "Lookup failed.");
      }
    } finally {
      focusScanInput();
    }
  }

  async function handleScan(e: React.FormEvent) {
    e.preventDefault();
    if (!scanCode.trim()) return;
    await lookupCode(scanCode);
    setScanCode("");
  }

  async function offerFlip(item: PosItem) {
    const ok = window.confirm(
      `${itemNo(item)} "${item.description}" is marked donated — its consignment expired.

` +
        "It's still here, so flip it to store inventory and ring it up? The store keeps the sale."
    );
    if (!ok) {
      setScanError(`${itemNo(item)} is marked donated — not added.`);
      return;
    }
    try {
      addToCart(await api.post<PosItem>(`/items/${item.id}/flip-to-store`, {}));
    } catch (err) {
      setScanError(err instanceof ApiError ? `Couldn't flip ${itemNo(item)}: ${err.message}` : "Flip failed.");
    }
  }

  function addToCart(item: PosItem) {
    // Colored Tag Mode: charge the shopper's markdown price (server-computed); the
    // consignor's lower price is the server's business at checkout.
    const expected = item.pricing?.shopperPrice ?? item.price;
    setCart((c) => [
      ...c,
      {
        itemId: item.id,
        sku: item.sku,
        itemNo: itemNo(item),
        description: item.description,
        accountName: item.account.name,
        price: expected,
        expectedPrice: expected,
        tagPrice: item.price,
        pricingNote: item.pricing ? shopperLabel(item.pricing) : null,
        photoId: item.photos?.[0]?.id ?? null,
      },
    ]);
  }

  // Cashier's price override (a discount at their discretion — e.g. an expired
  // consignment, which is back at full price). Audited server-side as PRICE_OVERRIDE.
  function setLinePrice(itemId: string, price: number) {
    setCart((c) => c.map((i) => (i.itemId === itemId ? { ...i, price } : i)));
  }

  function removeFromCart(itemId: string) {
    setCart((c) => c.filter((i) => i.itemId !== itemId));
  }

  async function checkout(paymentType: "CASH" | "CARD" | "STORE_CREDIT") {
    if (cart.length === 0) return;
    await api.post("/pos/checkout", {
      items: cart.map((i) => ({ itemId: i.itemId, salePrice: i.price })),
      paymentType,
      registerName: "Main Terminal",
    });
    setCart([]);
    setSaleComplete(true);
    focusScanInput();
  }

  return (
    <div className="p-6 max-w-6xl mx-auto">
      {saleComplete && (
        <Card className="mb-4 border-crimson">
          <div className="flex justify-between items-center">
            <span className="font-bold text-crimson">Sale complete.</span>
            <Button
              variant="outline"
              onClick={() => {
                setSaleComplete(false);
                focusScanInput();
              }}
            >
              New Sale
            </Button>
          </div>
        </Card>
      )}

      <div className="flex gap-4">
        <Card className="flex-[2] p-0 overflow-hidden">
          <div className="p-4 border-b border-ink flex gap-3">
            <form onSubmit={handleScan} className="flex-1">
              <label className="block text-[11px] font-bold uppercase text-gray-500 mb-1">Scan Input</label>
              <input
                ref={scanInputRef}
                value={scanCode}
                onChange={(e) => setScanCode(e.target.value)}
                autoFocus
                placeholder="Scan barcode or enter item # (4545-12)..."
                className="w-full border border-ink p-3 focus:border-crimson"
              />
            </form>
            <div className="flex items-end gap-2">
              <Button variant="outline" onClick={() => setCameraOpen(true)}>
                Scan with Camera
              </Button>
              <Button variant="secondary" onClick={() => setModalOpen(true)}>
                Search Inventory
              </Button>
            </div>
          </div>
          {scanError && <div className="px-4 py-2 text-crimson text-sm">{scanError}</div>}
          <table className="w-full text-sm">
            <thead>
              <tr>
                <th className="text-left p-3 border-b-2 border-gold text-xs uppercase">Item Details</th>
                <th className="p-3 border-b-2 border-gold text-xs uppercase w-32">Price</th>
                <th className="p-3 border-b-2 border-gold w-10" />
              </tr>
            </thead>
            <tbody>
              {cart.map((item) => (
                <tr key={item.itemId} className="border-b border-gray-100 even:bg-bone/40">
                  <td className="p-3">
                    <div className="flex gap-3 items-center">
                      {item.photoId && <PhotoThumb id={item.photoId} size={44} />}
                      <div>
                        <span className="font-bold block">{item.description}</span>
                        <span className="text-[10px] text-gray-500">
                          Item # {item.itemNo} <span className="text-gold font-bold">|</span> {item.accountName}
                        </span>
                        {item.pricingNote && (
                          <span className="block text-[11px] font-bold text-crimson">
                            {item.pricingNote}
                            {item.expectedPrice !== item.tagPrice && (
                              <span className="font-normal text-gray-500"> (tag ${item.tagPrice.toFixed(2)})</span>
                            )}
                          </span>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="p-3">
                    <PriceCell
                      price={item.price}
                      expected={item.expectedPrice}
                      onChange={(p) => setLinePrice(item.itemId, p)}
                      onDone={focusScanInput}
                    />
                  </td>
                  <td className="p-3 text-crimson cursor-pointer text-center" onClick={() => removeFromCart(item.itemId)}>
                    ✕
                  </td>
                </tr>
              ))}
              {cart.length === 0 && (
                <tr>
                  <td colSpan={3} className="p-8 text-center text-gray-400">
                    Cart is empty — scan an item or search inventory.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </Card>

        <Card className="flex-1 flex flex-col">
          <div className="text-xs font-bold uppercase mb-1">Total Amount</div>
          <div className="text-5xl font-black text-crimson text-right mb-8">${total.toFixed(2)}</div>
          <div className="flex-1" />
          <div className="flex flex-col gap-3">
            <Button onClick={() => checkout("CASH")} disabled={cart.length === 0} variant="secondary">
              Cash Payment
            </Button>
            <Button onClick={() => checkout("CARD")} disabled={cart.length === 0}>
              Card / Electronic
            </Button>
            <Button onClick={() => checkout("STORE_CREDIT")} disabled={cart.length === 0} variant="outline">
              Store Credit
            </Button>
          </div>
        </Card>
      </div>

      {modalOpen && (
        <SearchModal
          onClose={() => {
            setModalOpen(false);
            focusScanInput();
          }}
          onSelect={(item) => {
            addToCart(item);
            setModalOpen(false);
            focusScanInput();
          }}
        />
      )}

      {cameraOpen && (
        <Suspense fallback={null}>
          <BarcodeScanner
            onClose={() => {
              setCameraOpen(false);
              focusScanInput();
            }}
            onDetect={(code) => lookupCode(code)}
          />
        </Suspense>
      )}
    </div>
  );
}

function SearchModal({
  onClose,
  onSelect,
}: {
  onClose: () => void;
  onSelect: (item: PosItem) => void;
}) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);

  async function runSearch(query: string) {
    setLoading(true);
    try {
      const res = await api.get<{ results: SearchResult[] }>(`/pos/inventory-search?q=${encodeURIComponent(query)}`);
      setResults(res.results);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div
      className="fixed inset-0 bg-black/40 flex items-center justify-center z-50"
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <Card className="w-[600px] max-h-[80vh] flex flex-col">
        <div className="flex justify-between items-center mb-4">
          <h3 className="font-bold uppercase text-sm">Search Inventory (tagless item)</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-crimson">
            ✕
          </button>
        </div>
        <input
          autoFocus
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            runSearch(e.target.value);
          }}
          placeholder="Search by item #, description, brand, category..."
          className="border border-ink p-3 mb-4"
        />
        <div className="overflow-y-auto flex-1">
          {loading && <p className="text-gray-400 text-sm">Searching…</p>}
          {!loading && results.length === 0 && q && <p className="text-gray-400 text-sm">No available items match.</p>}
          {results.map((r) => (
            <button
              key={r.id}
              onClick={() => onSelect(r)}
              className="w-full text-left border-b border-gray-100 py-3 px-2 hover:bg-bone flex justify-between items-center"
            >
              <div className="flex gap-3 items-center">
                {r.photos?.[0] && <PhotoThumb id={r.photos[0].id} size={40} />}
                <div>
                  <div className="font-bold text-sm">{r.description}</div>
                  <div className="text-[11px] text-gray-500">
                    Item # {itemNo(r)} · {r.account.name}
                  </div>
                </div>
              </div>
              <div className="text-right">
                <div className="font-bold">${(r.pricing?.shopperPrice ?? r.price).toFixed(2)}</div>
                {r.pricing && r.pricing.shopperPrice !== r.price && (
                  <div className="text-[10px] text-gray-500 line-through">${r.price.toFixed(2)}</div>
                )}
              </div>
            </button>
          ))}
        </div>
      </Card>
    </div>
  );
}

// A cart line's price: shows the expected price; click to override (Enter or leaving the
// field keeps it, Escape reverts). Overridden lines show the expected price struck out.
function PriceCell({
  price,
  expected,
  onChange,
  onDone,
}: {
  price: number;
  expected: number;
  onChange: (price: number) => void;
  onDone: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const overridden = Math.abs(price - expected) >= 0.005;

  function commit() {
    const value = Math.round(Number(draft) * 100) / 100;
    if (Number.isFinite(value) && value > 0) onChange(value);
    setEditing(false);
    onDone();
  }

  if (editing) {
    return (
      <input
        autoFocus
        type="number"
        step="0.01"
        min="0.01"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          // preventDefault: commit() moves focus to the scan input, and the Enter
          // would otherwise go on to submit its (empty) form.
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          }
          if (e.key === "Escape") {
            e.preventDefault();
            setEditing(false);
            onDone();
          }
        }}
        className="w-24 border border-crimson p-1 text-right"
        aria-label="Override price"
      />
    );
  }
  return (
    <button
      type="button"
      title="Change this line's price"
      onClick={() => {
        setDraft(price.toFixed(2));
        setEditing(true);
      }}
      className="text-left hover:text-crimson"
    >
      ${price.toFixed(2)}
      {overridden && (
        <span className="block text-[10px] text-gray-500">
          <span className="line-through">${expected.toFixed(2)}</span>{" "}
          <span
            className="underline cursor-pointer"
            onClick={(e) => {
              e.stopPropagation();
              onChange(expected);
              onDone();
            }}
          >
            undo
          </span>
        </span>
      )}
    </button>
  );
}
