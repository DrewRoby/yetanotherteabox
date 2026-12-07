import { useEffect, useState } from "react";
import { api } from "../api/client";

// Photos are served only with the session's bearer token (GET /api/photos/:id), which
// a plain <img src> can't send — so fetch the bytes and show an object URL. Thumbnails
// are cached for the page's lifetime (a few KB each; photo files never change).
const thumbCache = new Map<string, Promise<string>>();

function loadUrl(id: string, thumb: boolean): Promise<string> {
  const key = `${id}:${thumb ? "t" : "f"}`;
  const cached = thumbCache.get(key);
  if (cached) return cached;
  const p = api.blob(`/photos/${id}${thumb ? "?thumb=1" : ""}`).then((b) => URL.createObjectURL(b));
  p.catch(() => thumbCache.delete(key));
  if (thumb) thumbCache.set(key, p); // full-size images aren't cached: they're big and shown one at a time
  return p;
}

export function usePhotoUrl(id: string | null | undefined, thumb = true) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    let owned: string | null = null;
    setUrl(null);
    setFailed(false);
    loadUrl(id, thumb).then(
      (u) => {
        if (!thumb) owned = u;
        if (cancelled) {
          if (owned) URL.revokeObjectURL(owned);
          return;
        }
        setUrl(u);
      },
      () => !cancelled && setFailed(true),
    );
    return () => {
      cancelled = true;
      if (owned) URL.revokeObjectURL(owned);
    };
  }, [id, thumb]);
  return { url, failed };
}

export function PhotoThumb({
  id,
  size = 48,
  className = "",
  alt = "Item photo",
  onClick,
}: {
  id: string | null | undefined;
  size?: number;
  className?: string;
  alt?: string;
  onClick?: () => void;
}) {
  const { url, failed } = usePhotoUrl(id, true);
  const box = { width: size, height: size };
  if (!id) {
    return (
      <div
        style={box}
        className={`border border-gray-200 bg-gray-50 flex items-center justify-center text-gray-300 text-[10px] ${className}`}
      >
        no photo
      </div>
    );
  }
  return url ? (
    <img
      src={url}
      alt={alt}
      style={box}
      onClick={onClick}
      className={`object-cover border border-ink bg-white ${onClick ? "cursor-pointer" : ""} ${className}`}
    />
  ) : (
    <div style={box} className={`border border-gray-200 bg-gray-50 ${failed ? "" : "animate-pulse"} ${className}`} />
  );
}
