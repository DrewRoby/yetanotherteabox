-- Expired consignments now go to store inventory automatically instead of being donated
-- (Store.autoDonate -> Store.autoFlipToStore, same meaning of "on"). A plain rename: no
-- table redefine, so no other Store column is touched.
ALTER TABLE "Store" RENAME COLUMN "autoDonate" TO "autoFlipToStore";
