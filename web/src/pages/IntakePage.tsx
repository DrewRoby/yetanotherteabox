import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, ApiError } from "../api/client";
import { useAuth } from "../auth/AuthContext";
import { Button, Card } from "../components/Card";
import { Barcode } from "../components/Barcode";
import { itemNo } from "../lib/itemNumber";
import { acquisitionLabel, COSTED_ACQUISITIONS, INTAKE_ACQUISITIONS } from "../lib/acquisition";
import { TagLabel } from "../components/TagLabel";
import { AccountPicker, type AccountOption } from "../components/AccountPicker";
import { PhotoCapture, photosReady, releasePhotos, type IntakePhoto } from "../components/PhotoCapture";
import { PhotoThumb } from "../components/PhotoThumb";
import { FLAG_TEXT, useVisionSuggestions, type VisionField } from "../lib/useVisionSuggestions";

interface QueuedTicket {
  itemId: string;
  sku: string;
  tagNumber: string;
  description: string;
  category: string;
  size: string;
  price: number;
  photoId: string | null; // main photo, shown beside the tag preview
}

const ACCOUNT_SCOPED_ROLES = ["CONSIGNOR", "BOOTH_OWNER"];


export function IntakePage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const isAccountScoped = user ? ACCOUNT_SCOPED_ROLES.includes(user.activeRole) : false;

  const [ownAccount, setOwnAccount] = useState<{ name: string; accountType: string } | null>(null);
  // Stays selected across saves, so a whole drop-off for one consignor is entered
  // without re-picking the account each time.
  const [selectedAccount, setSelectedAccount] = useState<AccountOption | null>(null);
  // How the store got a store-owned item (server: CONSIGNMENT_TYPES) — kept across saves
  // like the account, so a run of walk-in donations is entered without re-picking.
  const [acquired, setAcquired] = useState("");
  const [cost, setCost] = useState("");

  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("");
  const [subcategory, setSubcategory] = useState(""); // the department (LADIES, MENS, KITCHEN…)
  const [brand, setBrand] = useState("");
  const [size, setSize] = useState("");
  const [price, setPrice] = useState("");
  // Photos for the item being entered — uploaded as they're taken, attached on Save.
  const [photos, setPhotos] = useState<IntakePhoto[]>([]);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ sku: string; tagNumber: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [batch, setBatch] = useState<QueuedTicket[]>([]);
  const [printing, setPrinting] = useState(false);
  const [printError, setPrintError] = useState<string | null>(null);
  const [printedCount, setPrintedCount] = useState<number | null>(null);

  useEffect(() => {
    if (!user) return;
    if (isAccountScoped) {
      api.get<{ name: string; accountType: string }>("/accounts/me/profile").then(setOwnAccount);
    }
  }, [user, isAccountScoped]);

  const accountReady = isAccountScoped ? !!ownAccount : !!selectedAccount;
  const storeOwned =
    !isAccountScoped && !!selectedAccount && (selectedAccount.accountType === "STORE" || !!selectedAccount.isStoreAccount);
  const costed = COSTED_ACQUISITIONS.includes(acquired);

  const uploadedPhotoIds = photos.filter((p) => p.status === "done" && p.id).map((p) => p.id!);
  const photosBusy = !photosReady(photos);

  // Photo suggestions (lib/useVisionSuggestions.ts): fills empty fields from the photos.
  const vision = useVisionSuggestions({
    photos,
    values: { description, category, subcategory, brand, size },
    setters: {
      description: setDescription,
      category: setCategory,
      subcategory: setSubcategory,
      brand: setBrand,
      size: setSize,
    },
    disabled: !accountReady,
  });
  const fieldProps = (field: VisionField, value: string, set: (v: string) => void) => ({
    field,
    value,
    onChange: (v: string) => {
      set(v);
      vision.markEdited(field);
    },
    suggested: vision.suggested.has(field),
    hint: vision.hints[field],
    onUseHint: () => vision.acceptHint(field),
  });

  // Lists for the Category / Department boxes (staff only; account-scoped roles just type).
  const [categories, setCategories] = useState<string[]>([]);
  const [departments, setDepartments] = useState<string[]>([]);
  useEffect(() => {
    if (!user) return;
    api.get<string[]>("/items/subcategories").then(setDepartments).catch(() => undefined);
    if (!isAccountScoped) api.get<string[]>("/items/categories").then(setCategories).catch(() => undefined);
  }, [user, isAccountScoped]);

  async function handleSave() {
    setError(null);
    setSaving(true);
    try {
      const res = await api.post<{
        item: {
          id: string;
          sku: string;
          tagAccountNumber: number | null;
          accountItemNumber: number | null;
          description: string;
          category: string;
          size: string | null;
          price: number;
        };
      }>(
        "/items",
        {
          description,
          category,
          subcategory: subcategory || undefined,
          brand: brand || undefined,
          size: size || undefined,
          price: Number(price),
          accountId: isAccountScoped ? undefined : selectedAccount?.id,
          photoIds: uploadedPhotoIds.length ? uploadedPhotoIds : undefined,
          ...vision.saveFields(),
          ...(storeOwned ? { consignmentType: acquired, ...(costed && cost !== "" ? { cost: Number(cost) } : {}) } : {}),
        }
      );
      setResult({ sku: res.item.sku, tagNumber: itemNo(res.item) });
      setBatch((b) => [
        ...b,
        {
          itemId: res.item.id,
          sku: res.item.sku,
          tagNumber: itemNo(res.item),
          description: res.item.description,
          category: res.item.category,
          size: res.item.size || "",
          price: res.item.price,
          photoId: uploadedPhotoIds[0] ?? null,
        },
      ]);
      setPrintedCount(null);
      setDescription("");
      setCategory("");
      setSubcategory("");
      setBrand("");
      setSize("");
      setPrice("");
      setCost("");
      releasePhotos(photos);
      setPhotos([]);
      vision.reset();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save item.");
    } finally {
      setSaving(false);
    }
  }

  function removeFromBatch(itemId: string) {
    setBatch((b) => b.filter((t) => t.itemId !== itemId));
  }

  async function handlePrintBatch() {
    if (batch.length === 0) return;
    setPrintError(null);
    setPrinting(true);
    try {
      await api.post("/items/print-batch", { itemIds: batch.map((t) => t.itemId), source: "INTAKE" });
      setPrintedCount(batch.length);
      setBatch([]);
    } catch (err) {
      setPrintError(err instanceof ApiError ? err.message : "Could not send tags to the printer.");
    } finally {
      setPrinting(false);
    }
  }

  return (
    <div className="p-6">
      <div className="flex justify-between items-center mb-5">
        <h1 className="text-xl font-bold uppercase tracking-wide">Item Intake</h1>
        <div className="flex gap-3">
          <Button variant="secondary" onClick={() => navigate(-1)}>
            Discard
          </Button>
          <Button
            onClick={handleSave}
            disabled={
              !accountReady || !description || !category || !price || (storeOwned && !acquired) || saving || photosBusy
            }
          >
            {saving ? "Saving…" : photosBusy ? "Uploading photo…" : "Save Item"}
          </Button>
        </div>
      </div>

      {/* Intake For — locked for account-scoped roles, required selector for staff. */}
      <Card className="mb-5 bg-bone">
        <div className="text-xs uppercase font-bold tracking-wide mb-2">Intake For</div>
        {isAccountScoped ? (
          ownAccount ? (
            <div className="text-sm">
              <span className="font-bold">{ownAccount.name}</span>{" "}
              <span className="text-gray-500">({ownAccount.accountType})</span>
              <span className="ml-3 text-[10px] text-gray-400 uppercase">Locked to your own account</span>
            </div>
          ) : (
            <div className="text-sm text-gray-400">Loading your account…</div>
          )
        ) : (
          <div className="max-w-md">
            <AccountPicker
              value={selectedAccount}
              onChange={(a) => {
                setSelectedAccount(a);
                setAcquired("");
                setCost("");
              }}
              placeholder="Search for the target account (required) — name, email or phone"
              autoFocus
            />
          </div>
        )}
        {storeOwned && (
          <div className="flex flex-wrap items-end gap-4 mt-4">
            <div>
              <label className="block text-[10px] font-bold uppercase text-gray-500">How did the store get it? (required)</label>
              <select value={acquired} onChange={(e) => setAcquired(e.target.value)} className="border border-ink p-2 bg-white">
                <option value="">Choose…</option>
                {INTAKE_ACQUISITIONS.map((v) => (
                  <option key={v} value={v}>
                    {acquisitionLabel(v)}
                  </option>
                ))}
              </select>
            </div>
            {costed && (
              <div>
                <label className="block text-[10px] font-bold uppercase text-gray-500">Cost to the store (optional)</label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={cost}
                  onChange={(e) => setCost(e.target.value)}
                  className="border border-ink p-2 w-32"
                  placeholder="0.00"
                />
              </div>
            )}
            <p className="text-[11px] text-gray-500 max-w-sm">
              Store-owned stock records how and when the store got it — that date is what the year-end inventory counts.
            </p>
          </div>
        )}
      </Card>

      {result && (
        <Card className="mb-5 bg-white border-crimson">
          <span className="font-bold text-crimson">Saved.</span> Item <span className="font-bold">{result.tagNumber}</span> created and
          queued in the tag batch below.
        </Card>
      )}
      {printedCount != null && (
        <Card className="mb-5 bg-white border-crimson">
          <span className="font-bold text-crimson">Printed.</span> Sent {printedCount} tag{printedCount === 1 ? "" : "s"} to the
          printer.
        </Card>
      )}
      {error && (
        <Card className="mb-5 border-crimson">
          <span className="text-crimson font-semibold">{error}</span>
        </Card>
      )}

      <fieldset disabled={!accountReady} className="grid grid-cols-[400px_1fr] gap-6 disabled:opacity-50">
        <div className="flex flex-col gap-5">
          <Card>
            <h3 className="text-xs uppercase font-bold border-b border-gray-100 pb-2 mb-3">Intake Photos</h3>
            <PhotoCapture photos={photos} setPhotos={setPhotos} disabled={!accountReady} />
            <VisionBanner vision={vision} hasPhotos={uploadedPhotoIds.length > 0} />
          </Card>
          <Card>
            <label className="block text-xs font-bold uppercase mb-2">Barcode / SKU</label>
            {result ? (
              <Barcode value={result.sku} className="w-full" />
            ) : (
              <input
                disabled
                placeholder="Assigned automatically on save"
                className="w-full border-2 border-crimson px-3 py-2 font-mono text-gray-400 bg-gray-50"
              />
            )}
          </Card>
        </div>

        <div className="flex flex-col gap-5">
          <Card>
            <h3 className="text-xs uppercase font-bold mb-3">Description Draft</h3>
            <SuggestibleField
              {...fieldProps("description", description, setDescription)}
              label="Tag description"
              multiline
              placeholder="Vintage Levi's 501 Denim Jeans, Button Fly..."
            />
            <div className="grid grid-cols-2 gap-4 mt-4">
              <SuggestibleField {...fieldProps("category", category, setCategory)} label="Category" list="intake-categories" />
              <SuggestibleField
                {...fieldProps("subcategory", subcategory, setSubcategory)}
                label="Department"
                list="intake-departments"
                placeholder="e.g. LADIES"
              />
              <SuggestibleField
                {...fieldProps("brand", brand, setBrand)}
                label={vision.status?.fieldStyle === "LIBERTY" ? "Item type (Brand field)" : "Brand"}
                placeholder={vision.status?.fieldStyle === "LIBERTY" ? "e.g. Top, Pants" : undefined}
              />
              <SuggestibleField {...fieldProps("size", size, setSize)} label="Size" placeholder="e.g. M, 32x30" />
            </div>
            <datalist id="intake-categories">
              {categories.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
            <datalist id="intake-departments">
              {departments.map((d) => (
                <option key={d} value={d} />
              ))}
            </datalist>
          </Card>
          <Card>
            <h3 className="text-xs uppercase font-bold mb-3">Price</h3>
            <input
              type="number"
              step="0.01"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              className="w-full border-2 border-ink p-3 text-lg font-bold"
              placeholder="0.00"
            />
          </Card>
        </div>
      </fieldset>

      <Card className="mt-6">
        <div className="flex justify-between items-center mb-4">
          <h3 className="text-xs uppercase font-bold tracking-wide">
            Tag Batch {batch.length > 0 && <span className="text-crimson">({batch.length} pending)</span>}
          </h3>
          <Button onClick={handlePrintBatch} disabled={batch.length === 0 || printing}>
            {printing ? "Sending…" : `Print Batch${batch.length > 0 ? ` (${batch.length})` : ""}`}
          </Button>
        </div>
        {printError && <p className="text-crimson text-sm mb-3">{printError}</p>}
        {batch.length === 0 ? (
          <p className="text-sm text-gray-400">
            Saved items are queued here for printing. Enter a batch of items, then print all their tags at once.
          </p>
        ) : (
          <div className="flex flex-wrap gap-4">
            {batch.map((ticket) => (
              <TagPreview key={ticket.itemId} ticket={ticket} onRemove={() => removeFromBatch(ticket.itemId)} />
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

function TagPreview({ ticket, onRemove }: { ticket: QueuedTicket; onRemove: () => void }) {
  return (
    <div className="flex gap-2 items-start">
      {ticket.photoId && <PhotoThumb id={ticket.photoId} size={56} />}
      <TagLabel
        tag={ticket}
        corner={
          <button
            onClick={onRemove}
            title="Remove from batch (won't delete the item)"
            className="text-gray-400 hover:text-crimson text-xs leading-none"
          >
            ✕
          </button>
        }
      />
    </div>
  );
}

// One intake field that photo suggestions can fill: a gold left edge while it holds an
// untouched suggestion, and a "Suggested: … Use" hint when the suggestion wasn't applied
// (the clerk had typed something else, or the model wasn't sure).
function SuggestibleField({
  label,
  value,
  onChange,
  suggested,
  hint,
  onUseHint,
  placeholder,
  list,
  multiline = false,
}: {
  field: VisionField;
  label: string;
  value: string;
  onChange: (v: string) => void;
  suggested: boolean;
  hint?: string;
  onUseHint: () => void;
  placeholder?: string;
  list?: string;
  multiline?: boolean;
}) {
  const cls = `w-full border border-ink p-2 ${suggested ? "border-l-4 border-l-gold bg-gold/5" : multiline ? "bg-gray-50" : ""}`;
  return (
    <div>
      <label className="block text-[10px] font-bold uppercase text-gray-500">
        {label}
        {suggested && <span className="ml-2 normal-case font-normal text-gold">from photos</span>}
      </label>
      {multiline ? (
        <textarea value={value} onChange={(e) => onChange(e.target.value)} className={`${cls} h-20`} placeholder={placeholder} />
      ) : (
        <input value={value} onChange={(e) => onChange(e.target.value)} className={cls} placeholder={placeholder} list={list} />
      )}
      {hint && (
        <div className="text-[11px] text-gray-500 mt-1">
          Suggested: <span className="font-semibold text-ink">{hint}</span>{" "}
          <button type="button" onClick={onUseHint} className="underline text-crimson">
            Use
          </button>
        </div>
      )}
    </div>
  );
}

// What the photo suggestion is doing, under the photos.
function VisionBanner({ vision, hasPhotos }: { vision: ReturnType<typeof useVisionSuggestions>; hasPhotos: boolean }) {
  const { status, job, requestError } = vision;
  if (!status?.available || !hasPhotos) return null;
  const line = (text: string, tone = "text-gray-500") => <p className={`text-[11px] mt-2 ${tone}`}>{text}</p>;
  if (requestError) return line(`Suggestions: ${requestError}`, "text-crimson");
  if (!job) return line("Reading photos…");
  if (job.status === "QUEUED" && job.waitingReason) return line("Suggestions offline — enter by hand; they'll arrive if the connection comes back.");
  if (job.status === "QUEUED" || job.status === "RUNNING") return line("Reading photos…");
  if (job.status === "FAILED" || job.status === "SKIPPED") return line(`No suggestions: ${job.error ?? "unavailable"}.`);
  const s = job.suggestion;
  if (!s) return null;
  const filled = Object.keys(s.fields).length;
  return (
    <div className="mt-2 space-y-1">
      {line(
        filled
          ? "Filled from photos — check the gold fields before saving."
          : "Couldn't suggest anything from these photos — try a label close-up (L)."
      )}
      {s.flags.map((f) => (
        <p key={f} className="text-[11px] text-crimson font-semibold">
          {FLAG_TEXT[f] ?? f}
        </p>
      ))}
      {s.note && <p className="text-[11px] text-gray-600 italic">{s.note}</p>}
    </div>
  );
}
