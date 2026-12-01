import { useState, useEffect, useRef, useCallback } from 'react';
import { supabase } from '../supabaseClient';

/**
 * Resolves a room video URL (YouTube, Instagram, direct MP4, or Google Drive)
 * into an authorized Video.js stream URL + fallback URL, without duplicating
 * token-fetching logic between single-player and comparison modes.
 */
export function useDriveStreamUrl({ videoUrl, roomId }) {
  const safeUrl = typeof videoUrl === 'string' ? videoUrl : '';
  const isYouTube = safeUrl.includes('youtube.com') || safeUrl.includes('youtu.be');
  const isDrive = safeUrl.includes('drive.google.com');
  const isInstagram = safeUrl.includes('instagram.com');

  const baseUrl =
    import.meta.env.VITE_BACKEND_URL ||
    (import.meta.env.PROD
      ? 'https://cool-violet-8f68.ayushgatla.workers.dev'
      : 'http://localhost:3001');

  let driveFileId = null;
  let fallbackProxyUrl = null;
  let immediateUrl = safeUrl;

  if (isDrive) {
    const match = safeUrl.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?.*id=)([-\w]+)/);
    if (match && match[1]) {
      driveFileId = match[1];
      fallbackProxyUrl = `https://drive.usercontent.google.com/download?id=${driveFileId}&export=download&confirm=t`;
      immediateUrl = null;
    }
  } else if (isInstagram) {
    immediateUrl = `${baseUrl}/api/instagram?url=${encodeURIComponent(safeUrl)}`;
  }

  const [driveState, setDriveState] = useState({
    forUrl: '',
    resolvedUrl: null,
    hasFallenBack: false,
    authBlocked: false,
  });
  const [tokenRetryNonce, setTokenRetryNonce] = useState(0);

  const hasFallenBackRef = useRef(false);
  const fallbackProxyUrlRef = useRef(fallbackProxyUrl);
  const driveFileIdRef = useRef(driveFileId);

  useEffect(() => {
    hasFallenBackRef.current = false;
    fallbackProxyUrlRef.current = fallbackProxyUrl;
    driveFileIdRef.current = driveFileId;
  }, [safeUrl, fallbackProxyUrl, driveFileId]);

  useEffect(() => {
    if (!isDrive || !driveFileId) {
      return;
    }

    let cancelled = false;
    const roomQuery = roomId ? `?roomId=${encodeURIComponent(roomId)}` : '';
    const roomFallbackUrl = `${baseUrl}/api/video/${driveFileId}${roomQuery}`;

    async function resolveSignedDriveUrl() {
      if (!roomId) {
        if (!cancelled) {
          setDriveState({
            forUrl: safeUrl,
            resolvedUrl: roomFallbackUrl,
            hasFallenBack: false,
            authBlocked: false,
          });
        }
        return;
      }

      try {
        const headers = {};
        const {
          data: { session },
        } = await supabase.auth.getSession();
        if (session?.access_token) {
          headers.Authorization = `Bearer ${session.access_token}`;
        }

        const tokenEndpoint = `${baseUrl}/api/playback-token?roomId=${encodeURIComponent(
          roomId
        )}&videoId=${encodeURIComponent(driveFileId)}`;
        const resp = await fetch(tokenEndpoint, { method: 'GET', headers });

        if (cancelled) return;

        if (resp.ok) {
          const data = await resp.json();
          if (data?.token) {
            setDriveState({
              forUrl: safeUrl,
              resolvedUrl: `${baseUrl}/api/video/${driveFileId}?token=${encodeURIComponent(data.token)}`,
              hasFallenBack: false,
              authBlocked: false,
            });
            return;
          }
        }

        if (resp.status === 401 || resp.status === 403) {
          setDriveState({
            forUrl: safeUrl,
            resolvedUrl: null,
            hasFallenBack: false,
            authBlocked: true,
          });
          return;
        }

        setDriveState({
          forUrl: safeUrl,
          resolvedUrl: roomFallbackUrl,
          hasFallenBack: false,
          authBlocked: false,
        });
      } catch {
        if (!cancelled) {
          setDriveState({
            forUrl: safeUrl,
            resolvedUrl: roomFallbackUrl,
            hasFallenBack: false,
            authBlocked: false,
          });
        }
      }
    }

    resolveSignedDriveUrl();

    return () => {
      cancelled = true;
    };
  }, [isDrive, driveFileId, roomId, baseUrl, safeUrl, tokenRetryNonce]);

  const currentDriveState =
    driveState.forUrl === safeUrl
      ? driveState
      : { resolvedUrl: null, hasFallenBack: false, authBlocked: false };

  const initialUrl = isDrive && driveFileId ? currentDriveState.resolvedUrl : immediateUrl;
  const activeStreamUrl =
    currentDriveState.hasFallenBack && fallbackProxyUrl ? fallbackProxyUrl : initialUrl;

  const triggerFallback = useCallback(() => {
    if (fallbackProxyUrlRef.current && !hasFallenBackRef.current) {
      hasFallenBackRef.current = true;
      setDriveState((prev) => ({
        ...prev,
        forUrl: safeUrl,
        hasFallenBack: true,
      }));
      return fallbackProxyUrlRef.current;
    }
    return null;
  }, [safeUrl]);

  const retry = useCallback(() => {
    hasFallenBackRef.current = false;
    setDriveState({
      forUrl: safeUrl,
      resolvedUrl: null,
      hasFallenBack: false,
      authBlocked: false,
    });
    if (isDrive && driveFileId) {
      setTokenRetryNonce((n) => n + 1);
    }
  }, [safeUrl, isDrive, driveFileId]);

  return {
    isYouTube,
    isDrive,
    isInstagram,
    driveFileId,
    initialUrl,
    activeStreamUrl,
    fallbackProxyUrl,
    hasFallenBackRef,
    driveFileIdRef,
    authBlocked: currentDriveState.authBlocked,
    triggerFallback,
    retry,
  };
}
