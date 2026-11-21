import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api, ApiError } from "../api/client";
import { Button } from "./Card";
import { captureFromVideo, prepareFromBlob, type PreparedPhoto } from "../lib/photoImage";

// Intake photo capture (Docs/cv-intake-design.md §4). Two inputs, one pipeline:
// - a live camera view (USB webcam / document camera) — only on a secure context
//   (https or http://localhost, which is how the Teabox PC itself reaches the app);
// - a file picker with capture="environment", which on a phone opens its own camera
//   app and works over plain http too.
// Every shot is downscaled in the browser (lib/photoImage.ts) and uploaded at once,
// unattached; the intake's Save sends the ids in this order (first = main photo).
// Keys: Space = photo, L = label close-up (when focus isn't in a field).

export type PhotoRole = "FRONT" | "LABEL" | "BACK" | "DETAIL" | "OTHER";

export interface IntakePhoto {
  key: string;
  id?: string; // server Photo id once uploaded
  role: PhotoRole;
  localUrl: string; // object URL of the thumbnail, for instant display
  status: "uploading" | "done" | "error";
  error?: string;
}

const ROLE_LABEL: Record<PhotoRole, string> = {
  FRONT: "Front",
  LABEL: "Label",
  BACK: "Back",
  DETAIL: "Detail",
  OTHER: "Photo",
};
const CAMERA_ON_KEY = "teabox.photo.cameraOn";
const DEVICE_KEY = "teabox.photo.deviceId";

function store(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* private mode — just don't remember */
  }
}
function recall(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

let keySeq = 0;
const nextKey = () => `p${Date.now()}-${keySeq++}`;

export function releasePhotos(photos: IntakePhoto[]) {
  for (const p of photos) URL.revokeObjectURL(p.localUrl);
}

export function photosReady(photos: IntakePhoto[]) {
  return photos.every((p) => p.status !== "uploading");
}

export function PhotoCapture({
  photos,
  setPhotos,
  disabled = false,
  itemId,
  onUploaded,
  hasFront: itemHasFront = false,
}: {
  photos: IntakePhoto[];
  setPhotos: Dispatch<SetStateAction<IntakePhoto[]>>;
  disabled?: boolean;
  // Set on a saved item's page: each photo is added to the item as soon as it's
  // uploaded (staff only, server-side), then dropped from the local strip.
  itemId?: string;
  onUploaded?: () => void;
  hasFront?: boolean; // the item already has photos, so new ones aren't its front shot
}) {
  const canLive = typeof window !== "undefined" && window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;
  const videoRef = useRef<HTMLVideoElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState<string>(() => recall(DEVICE_KEY) || "");
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState(false);

  const stopCamera = useCallback((remember = true) => {
    setStream((s) => {
      s?.getTracks().forEach((t) => t.stop());
      return null;
    });
    if (remember) store(CAMERA_ON_KEY, null);
  }, []);

  const startCamera = useCallback(
    async (id = deviceId) => {
      setCameraError(null);
      try {
        const s = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            ...(id ? { deviceId: { exact: id } } : { facingMode: "environment" }),
            width: { ideal: 3840 },
            height: { ideal: 2160 },
          },
        });
        setStream((old) => {
          old?.getTracks().forEach((t) => t.stop());
          return s;
        });
        store(CAMERA_ON_KEY, "1");
        const all = await navigator.mediaDevices.enumerateDevices();
        setDevices(all.filter((d) => d.kind === "videoinput"));
      } catch (err) {
        if (id) store(DEVICE_KEY, null); // a remembered camera that's gone shouldn't block the default one
        const name = err instanceof DOMException ? err.name : "";
        setCameraError(
          name === "NotAllowedError"
            ? "Camera permission was denied — allow it in the browser's site settings."
            : name === "NotFoundError" || name === "OverconstrainedError"
              ? "No camera found. Plug one in, or add photos from a file."
              : "Could not start the camera.",
        );
      }
    },
    [deviceId],
  );

  // Reopen the camera on later visits if it was on last time.
  useEffect(() => {
    if (canLive && recall(CAMERA_ON_KEY)) void startCamera();
    return () => stopCamera(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = stream;
  }, [stream]);

  const uploadPrepared = useCallback(
    async (prepared: PreparedPhoto, role: PhotoRole, source: "CAMERA" | "UPLOAD") => {
      const key = nextKey();
      setPhotos((ps) => [
        ...ps,
        {
          key,
          role,
          localUrl: URL.createObjectURL(prepared.thumb),
          status: "uploading",
        },
      ]);
      const form = new FormData();
      form.append("role", role);
      form.append("source", source);
      if (itemId) form.append("itemId", itemId);
      form.append("photo", prepared.full, "photo.jpg");
      form.append("thumb", prepared.thumb, "thumb.jpg");
      try {
        const saved = await api.upload<{ id: string }>("/photos", form);
        if (itemId) {
          setPhotos((ps) => {
            ps.filter((p) => p.key === key).forEach((p) => URL.revokeObjectURL(p.localUrl));
            return ps.filter((p) => p.key !== key);
          });
          onUploaded?.();
        } else {
          setPhotos((ps) => ps.map((p) => (p.key === key ? { ...p, id: saved.id, status: "done" } : p)));
        }
      } catch (err) {
        const message = err instanceof ApiError ? err.message : "Upload failed";
        setPhotos((ps) => ps.map((p) => (p.key === key ? { ...p, status: "error", error: message } : p)));
      }
    },
    [setPhotos, itemId, onUploaded],
  );

  const hasFrontShot = () => itemHasFront || photos.some((p) => p.role === "FRONT");
  const defaultRole = (): PhotoRole => (hasFrontShot() ? "OTHER" : "FRONT");

  const capture = useCallback(
    async (role: PhotoRole) => {
      const video = videoRef.current;
      if (!video || !stream || busy) return;
      setBusy(true);
      setFlash(true);
      window.setTimeout(() => setFlash(false), 120);
      try {
        const prepared = await captureFromVideo(video, stream.getVideoTracks()[0]);
        await uploadPrepared(prepared, role, "CAMERA");
      } catch (err) {
        setCameraError(err instanceof Error ? err.message : "Could not take the photo");
      } finally {
        setBusy(false);
      }
    },
    [stream, busy, uploadPrepared],
  );

  async function addFiles(files: FileList | null) {
    if (!files) return;
    setCameraError(null);
    // `photos` is this render's snapshot, so track the front shot locally across the loop.
    let hasFront = hasFrontShot();
    for (const file of Array.from(files)) {
      const role: PhotoRole = hasFront ? "OTHER" : "FRONT";
      hasFront = true;
      try {
        await uploadPrepared(await prepareFromBlob(file), role, "UPLOAD");
      } catch (err) {
        setCameraError(err instanceof Error ? err.message : "Could not read that file");
      }
    }
    if (fileRef.current) fileRef.current.value = "";
  }

  // Space / L while the live view is up and focus isn't in a field or on a button.
  useEffect(() => {
    if (!stream || disabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(t.tagName))) return;
      if (e.code === "Space") {
        e.preventDefault();
        void capture(itemHasFront || photos.some((p) => p.role === "FRONT") ? "OTHER" : "FRONT");
      } else if (e.key === "l" || e.key === "L") {
        e.preventDefault();
        void capture("LABEL");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stream, disabled, capture, photos, itemHasFront]);

  function remove(key: string) {
    setPhotos((ps) => {
      const p = ps.find((x) => x.key === key);
      if (p) {
        URL.revokeObjectURL(p.localUrl);
        if (p.id) api.del(`/photos/${p.id}`).catch(() => undefined); // unattached; the hourly sweep would get it anyway
      }
      return ps.filter((x) => x.key !== key);
    });
  }

  function makeMain(key: string) {
    setPhotos((ps) => {
      const p = ps.find((x) => x.key === key);
      return p ? [p, ...ps.filter((x) => x.key !== key)] : ps;
    });
  }

  return (
    <div>
      <div className="border border-ink h-56 flex items-center justify-center text-gray-400 relative bg-black/5 overflow-hidden">
        {stream ? (
          <>
            <video ref={videoRef} autoPlay playsInline muted className="w-full h-full object-contain bg-black" />
            <span className="absolute top-0 right-0 bg-crimson text-white text-[10px] px-2 py-1 font-bold uppercase">
              Live
            </span>
            {flash && <div className="absolute inset-0 bg-white/70" />}
          </>
        ) : (
          <div className="text-center px-4">
            <div className="text-4xl mb-2 text-gold">📷</div>
            {canLive ? (
              <Button variant="secondary" onClick={() => startCamera()} disabled={disabled}>
                Start camera
              </Button>
            ) : (
              <p className="text-[11px] text-gray-500">
                Live camera needs https or this PC's own browser. Use “Add photo” — on a phone it opens the camera.
              </p>
            )}
          </div>
        )}
      </div>

      {stream && devices.length > 1 && (
        <select
          value={deviceId || stream.getVideoTracks()[0]?.getSettings().deviceId || ""}
          onChange={(e) => {
            setDeviceId(e.target.value);
            store(DEVICE_KEY, e.target.value);
            void startCamera(e.target.value);
          }}
          className="w-full border border-ink p-1 mt-2 text-xs bg-white"
          aria-label="Camera"
        >
          {devices.map((d, i) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label || `Camera ${i + 1}`}
            </option>
          ))}
        </select>
      )}

      <div className="grid grid-cols-2 gap-2 mt-3">
        {stream ? (
          <>
            <Button onClick={() => capture(defaultRole())} disabled={disabled || busy} title="Space">
              Take Photo
            </Button>
            <Button variant="secondary" onClick={() => capture("LABEL")} disabled={disabled || busy} title="L">
              Label Close-up
            </Button>
          </>
        ) : null}
        <Button
          variant="outline"
          className={stream ? "" : "col-span-2"}
          onClick={() => fileRef.current?.click()}
          disabled={disabled}
        >
          Add Photo{stream ? " from File" : ""}
        </Button>
        {stream && (
          <Button variant="outline" onClick={() => stopCamera()} disabled={disabled}>
            Camera Off
          </Button>
        )}
      </div>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        capture="environment"
        multiple
        className="hidden"
        onChange={(e) => addFiles(e.target.files)}
      />
      {stream && <p className="text-[10px] text-gray-400 mt-1">Keys: Space = photo, L = label close-up</p>}
      {cameraError && <p className="text-[11px] text-crimson mt-2">{cameraError}</p>}

      {photos.length > 0 && (
        <div className="flex flex-wrap gap-2 mt-3">
          {photos.map((p, i) => (
            <div key={p.key} className="relative">
              <img
                src={p.localUrl}
                alt={ROLE_LABEL[p.role]}
                className={`w-16 h-16 object-cover border-2 ${i === 0 ? "border-crimson" : "border-ink"} ${p.status === "uploading" ? "opacity-50" : ""}`}
              />
              <span className="absolute bottom-0 left-0 bg-ink/80 text-white text-[9px] px-1 uppercase">
                {i === 0 ? "Main" : ROLE_LABEL[p.role]}
              </span>
              <button
                onClick={() => remove(p.key)}
                title="Remove photo"
                className="absolute -top-1 -right-1 bg-white border border-ink w-4 h-4 text-[10px] leading-none text-gray-600 hover:text-crimson"
              >
                ✕
              </button>
              {i > 0 && p.status === "done" && (
                <button
                  onClick={() => makeMain(p.key)}
                  title="Make this the main photo"
                  className="absolute -top-1 -left-1 bg-white border border-ink w-4 h-4 text-[10px] leading-none text-gold"
                >
                  ★
                </button>
              )}
              {p.status === "error" && (
                <div
                  className="absolute inset-0 bg-white/80 flex items-center justify-center text-[9px] text-crimson text-center p-1"
                  title={p.error}
                >
                  failed
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
