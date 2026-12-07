import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api/client";
import type { IntakePhoto } from "../components/PhotoCapture";

// Photo suggestions for the intake form (Docs/cv-intake-design.md §6.1; server:
// services/vision.service.ts). Once uploaded photos stop changing for a moment, asks
// the server for a suggestion (one job per distinct set of photos), polls it, and
// fills the form — but only fields that are empty or still hold an earlier,
// untouched suggestion. Never overwrites what the clerk typed; low-confidence values
// become hints under the field instead. Saving never waits for any of this.

export type VisionField = "description" | "category" | "subcategory" | "brand" | "size";
export const VISION_FIELDS: VisionField[] = ["description", "category", "subcategory", "brand", "size"];

export interface MappedSuggestion {
  fields: Partial<Record<VisionField, string>>;
  confidence: Partial<Record<VisionField, number>>;
  lowConfidence: VisionField[];
  flags: string[];
  note: string | null;
  itemsInPhoto: string;
}

interface Job {
  id: string;
  status: "QUEUED" | "RUNNING" | "DONE" | "FAILED" | "SKIPPED";
  waitingReason: string | null;
  error: string | null;
  suggestion: MappedSuggestion | null;
}

export interface VisionStatus {
  available: boolean;
  enabled: boolean;
  credentials: boolean;
  fieldStyle: "STANDARD" | "LIBERTY";
}

const SETTLE_MS = 1200; // a label shot right after the front shot lands in the same job
const MAX_PHOTOS = 4;

export const FLAG_TEXT: Record<string, string> = {
  multiple_items: "Looks like several separate items — one tag each?",
  damage_visible: "Damage visible — check condition.",
  possible_recall: "Possible recall — check before selling.",
  counterfeit_risk: "Counterfeit risk — check it's genuine.",
  needs_label_photo: "A label close-up (L) would help.",
  not_resellable: "May not be resellable.",
};

export function useVisionSuggestions({
  photos,
  values,
  setters,
  disabled,
}: {
  photos: IntakePhoto[];
  values: Record<VisionField, string>;
  setters: Record<VisionField, (v: string) => void>;
  disabled: boolean;
}) {
  const [status, setStatus] = useState<VisionStatus | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [suggested, setSuggested] = useState<Set<VisionField>>(new Set()); // filled from photos, not yet touched
  const [hints, setHints] = useState<Partial<Record<VisionField, string>>>({});
  const applied = useRef<Set<VisionField>>(new Set());
  const lastKey = useRef("");
  const latestJobId = useRef<string | null>(null);
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const suggestedRef = useRef(suggested);
  suggestedRef.current = suggested;
  // A ref, so a new setters object on every render doesn't restart polling.
  const settersRef = useRef(setters);
  settersRef.current = setters;

  useEffect(() => {
    api
      .get<VisionStatus>("/vision/status")
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  const ids = photos
    .filter((p) => p.status === "done" && p.id)
    .map((p) => p.id!)
    .slice(0, MAX_PHOTOS);
  const key = ids.join(",");

  // Queue a job once the set of uploaded photos settles.
  useEffect(() => {
    if (!status?.available || disabled || !key || key === lastKey.current) return;
    const timer = window.setTimeout(async () => {
      lastKey.current = key;
      setRequestError(null);
      try {
        const created = await api.post<Job>("/vision/jobs", { photoIds: key.split(",") });
        latestJobId.current = created.id;
        setJob(created);
      } catch (err) {
        setRequestError(err instanceof ApiError ? err.message : "Couldn't ask for suggestions");
      }
    }, SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [key, status?.available, disabled]);

  const apply = useCallback(
    (s: MappedSuggestion) => {
      const nextHints: Partial<Record<VisionField, string>> = {};
      const filled: VisionField[] = [];
      for (const f of VISION_FIELDS) {
        const v = s.fields[f];
        if (!v) continue;
        const current = valuesRef.current[f].trim();
        const replaceable = !current || suggestedRef.current.has(f);
        if (s.lowConfidence.includes(f) || !replaceable) {
          if (current.toLowerCase() !== v.toLowerCase()) nextHints[f] = v;
          continue;
        }
        settersRef.current[f](v);
        filled.push(f);
        applied.current.add(f);
      }
      setHints(nextHints);
      setSuggested((prev) => new Set([...prev, ...filled]));
    },
    []
  );

  // Poll the current job until it settles. Offline jobs wait (and retry server-side),
  // so poll those slowly.
  useEffect(() => {
    if (!job || job.status === "DONE" || job.status === "FAILED" || job.status === "SKIPPED") return;
    const timer = window.setTimeout(
      async () => {
        try {
          const next = await api.get<Job>(`/vision/jobs/${job.id}`);
          if (next.id !== latestJobId.current) return; // a newer set of photos replaced it
          setJob(next);
          if (next.status === "DONE" && next.suggestion) apply(next.suggestion);
        } catch {
          setJob({ ...job }); // poll again
        }
      },
      job.waitingReason ? 5000 : 1000
    );
    return () => window.clearTimeout(timer);
  }, [job, apply]);

  // The clerk edited a field: it's theirs now.
  const markEdited = useCallback((f: VisionField) => {
    setSuggested((prev) => {
      if (!prev.has(f)) return prev;
      const next = new Set(prev);
      next.delete(f);
      return next;
    });
  }, []);

  const acceptHint = useCallback(
    (f: VisionField) => {
      const v = hints[f];
      if (!v) return;
      settersRef.current[f](v);
      applied.current.add(f);
      setSuggested((prev) => new Set([...prev, f]));
      setHints((h) => {
        const next = { ...h };
        delete next[f];
        return next;
      });
    },
    [hints]
  );

  const reset = useCallback(() => {
    setJob(null);
    setRequestError(null);
    setSuggested(new Set());
    setHints({});
    applied.current = new Set();
    lastKey.current = "";
    latestJobId.current = null;
  }, []);

  return {
    status,
    job,
    requestError,
    suggested,
    hints,
    markEdited,
    acceptHint,
    reset,
    // For POST /items: which job and which fields came from it.
    saveFields: () => (job ? { visionJobId: job.id, visionApplied: [...applied.current] } : {}),
  };
}
