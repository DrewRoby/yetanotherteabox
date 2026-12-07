import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { STAFF_ROLES } from "../lib/enums";
import { MAX_PHOTOS_PER_JOB, VisionJobError, createVisionJob, loadJobForSession, serializeJob, visionSettings } from "../services/vision.service";

// Photo suggestions — see services/vision.service.ts. Same roles as intake.
export const visionRouter = Router();
visionRouter.use(authenticate);
visionRouter.use(requireRole(...STAFF_ROLES, "CONSIGNOR", "BOOTH_OWNER"));

// What the intake page needs to decide whether to ask for suggestions at all.
visionRouter.get("/status", async (req, res) => {
  const s = await visionSettings(req.session!.storeId);
  res.json({
    available: s.enabled && (s.credentials || s.stub),
    enabled: s.enabled,
    credentials: s.credentials || s.stub,
    fieldStyle: s.fieldStyle, // the intake form labels the Brand field "Item type" for LIBERTY
  });
});

visionRouter.post("/jobs", async (req, res) => {
  const parsed = z.object({ photoIds: z.array(z.string()).min(1).max(12) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  try {
    const job = await createVisionJob(req.session!, parsed.data.photoIds.slice(0, MAX_PHOTOS_PER_JOB));
    res.status(201).json(serializeJob(job));
  } catch (err) {
    if (err instanceof VisionJobError) return res.status(err.status).json({ error: err.message });
    throw err;
  }
});

visionRouter.get("/jobs/:id", async (req, res) => {
  const job = await loadJobForSession(req.session!, req.params.id);
  if (!job) return res.status(404).json({ error: "Not found" });
  res.json(serializeJob(job));
});
