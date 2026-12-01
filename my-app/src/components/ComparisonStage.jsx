import { useState, useRef, useEffect, useCallback, useMemo, useImperativeHandle, forwardRef } from 'react';
import VideoPlayer from './VideoPlayer';
import AnnotationCanvas from './AnnotationCanvas';
import CompareVersionSelector from './CompareVersionSelector';
import { useDriveStreamUrl } from '../hooks/useDriveStreamUrl';
import { parseComment } from '../utils/commentHelper';
import { Columns2, SplitSquareHorizontal, AlertTriangle, RefreshCw } from 'lucide-react';

/**
 * Single pane inside ComparisonStage: resolves its own Drive/YouTube stream URL,
 * renders VideoPlayer + version-filtered read-only AnnotationCanvas.
 */
const ComparePane = ({
  side,
  versionObj,
  roomId,
  playerSlotRef,
  isAudioActive,
  masterMuted,
  masterVolume,
  comments,
  currentTime,
  showAnnotations,
  onReadyPlayer,
  onPaneTimeUpdate,
  onPaneDurationChange,
  onPaneStateChange,
  className = '',
  clipStyle = undefined,
}) => {
  const videoUrl = versionObj?.url || '';
  const {
    isYouTube,
    isDrive,
    driveFileId,
    initialUrl,
    activeStreamUrl,
    authBlocked,
    triggerFallback,
    retry,
  } = useDriveStreamUrl({ videoUrl, roomId });

  const [paneError, setPaneError] = useState(false);

  // Keep mute & volume synchronized with active audio side
  useEffect(() => {
    const raw = playerSlotRef.current;
    if (!raw || raw.isDisposed?.()) return;
    raw.volume(masterVolume);
    raw.muted(masterMuted || !isAudioActive);
  }, [isAudioActive, masterMuted, masterVolume, playerSlotRef]);

  const videoOptions = useMemo(
    () => ({
      autoplay: false,
      controls: false,
      responsive: true,
      fill: true,
      preload: 'auto',
      errorDisplay: false,
      techOrder: isYouTube ? ['youtube'] : ['html5'],
      sources: activeStreamUrl
        ? [
            {
              src: activeStreamUrl,
              type: isYouTube ? 'video/youtube' : 'video/mp4',
            },
          ]
        : [],
      youtube: {
        ytControls: 0,
        modestbranding: 1,
        showinfo: 0,
        rel: 0,
        iv_load_policy: 3,
        disablekb: 1,
        fs: 0,
      },
      userActions: {
        doubleClick: false,
      },
    }),
    [isYouTube, activeStreamUrl]
  );

  // Find active drawing annotation belonging to this pane's version
  const paneDrawingStrokes = useMemo(() => {
    if (!showAnnotations || !comments?.length) return null;
    const verNum = versionObj?.version;
    const match = comments.find((c) => {
      if (c.timestamp === -1) return false;
      const parsed = parseComment(c);
      const commentVer = parsed.version || 1;
      if (verNum && commentVer !== verNum) return false;
      if (!parsed.drawingData?.strokes?.length) return false;

      if (parsed.endTime !== null && parsed.endTime > c.timestamp) {
        return currentTime >= c.timestamp - 0.05 && currentTime <= parsed.endTime + 0.05;
      }
      return Math.abs(c.timestamp - currentTime) <= 0.3;
    });

    if (!match) return null;
    return parseComment(match).drawingData?.strokes || null;
  }, [showAnnotations, comments, versionObj?.version, currentTime]);

  const handleReady = useCallback(
    (player) => {
      playerSlotRef.current = player;
      player.volume(masterVolume);
      player.muted(masterMuted || !isAudioActive);

      player.on('loadedmetadata', () => {
        onPaneDurationChange?.(side, player.duration() || 0);
      });
      player.on('durationchange', () => {
        onPaneDurationChange?.(side, player.duration() || 0);
      });
      player.on('play', () => {
        player.muted(masterMuted || !isAudioActive);
        onPaneStateChange?.(side, 'play');
      });
      player.on('pause', () => {
        onPaneStateChange?.(side, 'pause');
      });
      player.on('error', () => {
        if (player.errorDisplay) player.errorDisplay.close();
        player.error(null);

        const nextFallback = triggerFallback();
        if (nextFallback) {
          const savedTime = player.currentTime() || 0;
          player.src({ src: nextFallback, type: 'video/mp4' });
          player.load();
          if (savedTime > 0) {
            player.one('loadedmetadata', () => player.currentTime(savedTime));
          }
          return;
        }
        setPaneError(true);
      });

      onReadyPlayer?.(side, player);
    },
    [
      side,
      playerSlotRef,
      masterVolume,
      masterMuted,
      isAudioActive,
      onPaneDurationChange,
      onPaneStateChange,
      onReadyPlayer,
      triggerFallback,
    ]
  );

  return (
    <div
      className={`relative w-full h-full min-h-0 bg-black overflow-hidden flex items-center justify-center ${className}`}
      style={clipStyle}
    >
      {activeStreamUrl ? (
        <VideoPlayer
          key={`${side}_${versionObj?.version}_${initialUrl}`}
          options={videoOptions}
          onReady={handleReady}
          onTimeUpdate={(t) => onPaneTimeUpdate?.(side, t)}
        />
      ) : (
        <div className="flex flex-col items-center gap-2 text-zinc-500 text-xs">
          <div className="w-6 h-6 border-2 border-zinc-700 border-t-purple-500 rounded-full animate-spin" />
          <span>Loading {versionObj?.title || `V${versionObj?.version}`}...</span>
        </div>
      )}

      {/* Read-only annotations specific to this version */}
      <AnnotationCanvas
        isDrawingMode={false}
        readOnlyStrokes={paneDrawingStrokes}
        showAnnotations={showAnnotations}
      />

      {/* Version Badge Overlay (top-right inside pane) */}
      <div className="absolute top-2.5 right-2.5 z-30 pointer-events-none flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-black/70 border border-white/10 text-[10px] font-mono text-zinc-200 backdrop-blur-sm">
        <span className="font-semibold">{versionObj?.title || `V${versionObj?.version}`}</span>
      </div>

      {(paneError || authBlocked) && (
        <div className="absolute inset-0 z-40 bg-zinc-950/90 flex flex-col items-center justify-center p-4 text-center">
          <AlertTriangle className="w-6 h-6 text-purple-400 mb-2" />
          <p className="text-xs text-zinc-300 mb-3 max-w-xs">
            {isDrive ? 'Google Drive restricted this stream.' : 'Unable to load this video version.'}
          </p>
          <button
            type="button"
            onClick={() => {
              setPaneError(false);
              retry();
            }}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-900 hover:bg-zinc-800 text-white text-xs rounded-lg border border-white/10 cursor-pointer"
          >
            <RefreshCw size={12} />
            Retry
          </button>
          {driveFileId && (
            <span className="sr-only">{driveFileId}</span>
          )}
        </div>
      )}
    </div>
  );
};

/**
 * Side-by-side / Wipe comparison stage with synchronized dual Video.js playback
 * and a PlayerControls-compatible adapter exposed via ref.
 */
export const ComparisonStage = forwardRef(
  (
    {
      versions = [],
      leftVersionNum,
      rightVersionNum,
      onChangeLeftVersion,
      onChangeRightVersion,
      roomId,
      comments = [],
      showAnnotations = true,
      onTimeUpdate,
      onDurationChange,
    },
    ref
  ) => {
    const [layoutMode, setLayoutMode] = useState('side-by-side'); // 'side-by-side' | 'wipe'
    const [wipePercent, setWipePercent] = useState(50);
    const [audioSide, setAudioSide] = useState('right'); // 'left' | 'right'
    const [masterMuted, setMasterMuted] = useState(false);
    const [masterVolume, setMasterVolume] = useState(1);
    const [playbackRate, setPlaybackRate] = useState(1);
    const [currentTime, setCurrentTime] = useState(0);
    const [durations, setDurations] = useState({ left: 0, right: 0 });

    const leftPlayerRef = useRef(null);
    const rightPlayerRef = useRef(null);
    const wipeContainerRef = useRef(null);
    const isDraggingWipeRef = useRef(false);
    const listenersRef = useRef({
      play: new Set(),
      pause: new Set(),
      timeupdate: new Set(),
      durationchange: new Set(),
      volumechange: new Set(),
      ratechange: new Set(),
    });
    const isPlayingSyncRef = useRef(false);
    const audioSideRef = useRef(audioSide);
    const masterMutedRef = useRef(masterMuted);
    const masterVolumeRef = useRef(masterVolume);
    const playbackRateRef = useRef(playbackRate);
    const durationsRef = useRef(durations);

    useEffect(() => {
      audioSideRef.current = audioSide;
      masterMutedRef.current = masterMuted;
      masterVolumeRef.current = masterVolume;
      playbackRateRef.current = playbackRate;
      durationsRef.current = durations;
    }, [audioSide, masterMuted, masterVolume, playbackRate, durations]);

    const emitEvent = useCallback((eventName) => {
      const set = listenersRef.current[eventName];
      if (!set) return;
      set.forEach((cb) => {
        try {
          cb();
        } catch {
          // Ignore listener errors
        }
      });
    }, []);

    const getPrimaryPlayer = useCallback(() => {
      const preferred = audioSideRef.current === 'left' ? leftPlayerRef.current : rightPlayerRef.current;
      const fallback = audioSideRef.current === 'left' ? rightPlayerRef.current : leftPlayerRef.current;
      if (preferred && !preferred.isDisposed?.()) return preferred;
      if (fallback && !fallback.isDisposed?.()) return fallback;
      return null;
    }, []);

    const getSecondaryPlayer = useCallback(() => {
      const primary = getPrimaryPlayer();
      if (primary === leftPlayerRef.current) {
        return rightPlayerRef.current && !rightPlayerRef.current.isDisposed?.()
          ? rightPlayerRef.current
          : null;
      }
      return leftPlayerRef.current && !leftPlayerRef.current.isDisposed?.()
        ? leftPlayerRef.current
        : null;
    }, [getPrimaryPlayer]);

    const applyAudioSettings = useCallback((vol, muted) => {
      const l = leftPlayerRef.current;
      const r = rightPlayerRef.current;
      if (l && !l.isDisposed?.()) {
        l.volume(vol);
        l.muted(muted || audioSideRef.current !== 'left');
      }
      if (r && !r.isDisposed?.()) {
        r.volume(vol);
        r.muted(muted || audioSideRef.current !== 'right');
      }
    }, []);

    const syncSeekAll = useCallback((targetTime) => {
      const t = Math.max(0, Number(targetTime) || 0);
      [leftPlayerRef.current, rightPlayerRef.current].forEach((p) => {
        if (!p || p.isDisposed?.()) return;
        const dur = p.duration?.();
        const clamped = dur && !isNaN(dur) && dur > 0 ? Math.min(t, dur) : t;
        p.currentTime(clamped);
      });
      setCurrentTime(t);
      emitEvent('timeupdate');
    }, [emitEvent]);

    const syncPlayAll = useCallback(() => {
      isPlayingSyncRef.current = true;
      applyAudioSettings(masterVolumeRef.current, masterMutedRef.current);
      const t = getPrimaryPlayer()?.currentTime?.() || 0;
      [leftPlayerRef.current, rightPlayerRef.current].forEach((p) => {
        if (!p || p.isDisposed?.()) return;
        p.playbackRate(playbackRateRef.current);
        const dur = p.duration?.();
        if (!dur || isNaN(dur) || t < dur - 0.05) {
          p.play()?.catch?.(() => {});
        }
      });
      emitEvent('play');
    }, [applyAudioSettings, getPrimaryPlayer, emitEvent]);

    const syncPauseAll = useCallback(() => {
      isPlayingSyncRef.current = false;
      [leftPlayerRef.current, rightPlayerRef.current].forEach((p) => {
        if (p && !p.isDisposed?.()) p.pause();
      });
      emitEvent('pause');
    }, [emitEvent]);

    // Adapter matching Video.js Player API consumed by PlayerControls.jsx
    const syncAdapter = useMemo(
      () => ({
        isDisposed: () => false,
        play: () => {
          syncPlayAll();
          return Promise.resolve();
        },
        pause: () => syncPauseAll(),
        paused: () => !isPlayingSyncRef.current,
        currentTime: (val) => {
          if (val !== undefined) {
            syncSeekAll(val);
            return val;
          }
          return getPrimaryPlayer()?.currentTime?.() || 0;
        },
        duration: () => Math.max(durationsRef.current.left || 0, durationsRef.current.right || 0),
        volume: (val) => {
          if (val !== undefined) {
            const v = Math.max(0, Math.min(1, Number(val)));
            masterVolumeRef.current = v;
            setMasterVolume(v);
            applyAudioSettings(v, masterMutedRef.current);
            emitEvent('volumechange');
            return v;
          }
          return masterVolumeRef.current;
        },
        muted: (val) => {
          if (val !== undefined) {
            const m = Boolean(val);
            masterMutedRef.current = m;
            setMasterMuted(m);
            applyAudioSettings(masterVolumeRef.current, m);
            emitEvent('volumechange');
            return m;
          }
          return masterMutedRef.current;
        },
        playbackRate: (val) => {
          if (val !== undefined) {
            const r = Number(val) || 1;
            playbackRateRef.current = r;
            setPlaybackRate(r);
            [leftPlayerRef.current, rightPlayerRef.current].forEach((p) => {
              if (p && !p.isDisposed?.()) p.playbackRate(r);
            });
            emitEvent('ratechange');
            return r;
          }
          return playbackRateRef.current;
        },
        on: (event, cb) => {
          listenersRef.current[event]?.add(cb);
        },
        off: (event, cb) => {
          listenersRef.current[event]?.delete(cb);
        },
        textTracks: () => [],
        isFullscreen: () => false,
      }),
      [syncPlayAll, syncPauseAll, syncSeekAll, getPrimaryPlayer, applyAudioSettings, emitEvent]
    );

    useImperativeHandle(
      ref,
      () => ({
        seekTo: (time) => syncSeekAll(time),
        pause: () => syncPauseAll(),
        play: () => syncPlayAll(),
        getCurrentTime: () => getPrimaryPlayer()?.currentTime?.() || 0,
        getDuration: () => Math.max(durationsRef.current.left || 0, durationsRef.current.right || 0),
        getRawPlayer: () => syncAdapter,
      }),
      [syncSeekAll, syncPauseAll, syncPlayAll, getPrimaryPlayer, syncAdapter]
    );

    const handlePaneDurationChange = useCallback(
      (side, dur) => {
        setDurations((prev) => {
          const next = { ...prev, [side]: dur || 0 };
          durationsRef.current = next;
          onDurationChange?.(Math.max(next.left || 0, next.right || 0));
          return next;
        });
        emitEvent('durationchange');
      },
      [onDurationChange, emitEvent]
    );

    const handlePaneTimeUpdate = useCallback(
      (side, time) => {
        const primarySide = audioSideRef.current === 'left' ? 'left' : 'right';
        const hasPrimary =
          primarySide === 'left'
            ? leftPlayerRef.current && !leftPlayerRef.current.isDisposed?.()
            : rightPlayerRef.current && !rightPlayerRef.current.isDisposed?.();

        if (side !== primarySide && hasPrimary) return;

        setCurrentTime(time);
        onTimeUpdate?.(time);
        emitEvent('timeupdate');

        // Gentle drift correction for the secondary video while playing
        if (isPlayingSyncRef.current) {
          const sec = getSecondaryPlayer();
          if (sec) {
            const secDur = sec.duration?.() || 0;
            const secTime = sec.currentTime?.() || 0;
            if ((!secDur || time < secDur - 0.25) && Math.abs(secTime - time) > 0.35) {
              sec.currentTime(time);
            }
          }
        }
      },
      [onTimeUpdate, emitEvent, getSecondaryPlayer]
    );

    const handleReadyPlayer = useCallback(
      (side, player) => {
        // Align newly loaded pane to current compare timestamp
        const target = currentTime;
        if (target > 0) {
          player.one('loadedmetadata', () => {
            const dur = player.duration?.() || 0;
            if (!dur || target < dur) player.currentTime(target);
          });
        }
        player.playbackRate(playbackRateRef.current);
        if (isPlayingSyncRef.current) {
          player.play()?.catch?.(() => {});
        }
        if (side === 'left' || side === 'right') {
          applyAudioSettings(masterVolumeRef.current, masterMutedRef.current);
        }
      },
      [currentTime, applyAudioSettings]
    );

    const handlePaneStateChange = useCallback(
      (side, state) => {
        const primarySide = audioSideRef.current === 'left' ? 'left' : 'right';
        if (side !== primarySide) return;
        if (state === 'play' && !isPlayingSyncRef.current) {
          isPlayingSyncRef.current = true;
          emitEvent('play');
        } else if (state === 'pause' && isPlayingSyncRef.current) {
          const p = getPrimaryPlayer();
          const dur = p?.duration?.() || 0;
          const t = p?.currentTime?.() || 0;
          if (dur > 0 && t >= dur - 0.1) {
            isPlayingSyncRef.current = false;
            emitEvent('pause');
          }
        }
      },
      [emitEvent, getPrimaryPlayer]
    );

    // Wipe slider pointer dragging
    useEffect(() => {
      const handleMove = (e) => {
        if (!isDraggingWipeRef.current || !wipeContainerRef.current) return;
        const rect = wipeContainerRef.current.getBoundingClientRect();
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const pct = Math.max(5, Math.min(95, ((clientX - rect.left) / rect.width) * 100));
        setWipePercent(pct);
      };
      const handleUp = () => {
        isDraggingWipeRef.current = false;
      };
      window.addEventListener('mousemove', handleMove);
      window.addEventListener('mouseup', handleUp);
      window.addEventListener('touchmove', handleMove);
      window.addEventListener('touchend', handleUp);
      return () => {
        window.removeEventListener('mousemove', handleMove);
        window.removeEventListener('mouseup', handleUp);
        window.removeEventListener('touchmove', handleMove);
        window.removeEventListener('touchend', handleUp);
      };
    }, []);

    const leftVersionObj = versions.find((v) => v.version === leftVersionNum) || versions[0];
    const rightVersionObj =
      versions.find((v) => v.version === rightVersionNum) || versions[versions.length - 1];

    const handleSelectAudioSide = (targetSide) => {
      if (audioSide === targetSide && !masterMuted) {
        masterMutedRef.current = true;
        setMasterMuted(true);
        applyAudioSettings(masterVolumeRef.current, true);
      } else {
        audioSideRef.current = targetSide;
        setAudioSide(targetSide);
        masterMutedRef.current = false;
        setMasterMuted(false);
        applyAudioSettings(masterVolumeRef.current, false);
      }
      emitEvent('volumechange');
    };

    return (
      <div className="w-full h-full flex flex-col min-h-0 bg-black relative">
        {/* Top-left Mode Toggle Pill (Side-by-Side vs Wipe Slider) */}
        <div className="absolute top-2.5 left-2.5 z-40 flex items-center bg-black/75 backdrop-blur-md border border-white/15 rounded-lg p-0.5 shadow-lg">
          <button
            type="button"
            onClick={() => setLayoutMode('side-by-side')}
            className={`flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-medium transition-colors cursor-pointer ${
              layoutMode === 'side-by-side'
                ? 'bg-purple-600 text-white'
                : 'text-zinc-400 hover:text-white'
            }`}
            title="Side-by-side comparison"
          >
            <Columns2 size={12} />
            <span className="hidden sm:inline">Side by Side</span>
          </button>
          <button
            type="button"
            onClick={() => setLayoutMode('wipe')}
            className={`flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-medium transition-colors cursor-pointer ${
              layoutMode === 'wipe'
                ? 'bg-purple-600 text-white'
                : 'text-zinc-400 hover:text-white'
            }`}
            title="Split-screen wipe slider"
          >
            <SplitSquareHorizontal size={12} />
            <span className="hidden sm:inline">Wipe</span>
          </button>
        </div>

        {/* Comparison Stage */}
        {layoutMode === 'side-by-side' ? (
          <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-white/10 bg-black">
            <ComparePane
              key={`left_${leftVersionObj?.version}`}
              side="left"
              versionObj={leftVersionObj}
              roomId={roomId}
              playerSlotRef={leftPlayerRef}
              isAudioActive={audioSide === 'left'}
              masterMuted={masterMuted}
              masterVolume={masterVolume}
              comments={comments}
              currentTime={currentTime}
              showAnnotations={showAnnotations}
              onReadyPlayer={handleReadyPlayer}
              onPaneTimeUpdate={handlePaneTimeUpdate}
              onPaneDurationChange={handlePaneDurationChange}
              onPaneStateChange={handlePaneStateChange}
            />
            <ComparePane
              key={`right_${rightVersionObj?.version}`}
              side="right"
              versionObj={rightVersionObj}
              roomId={roomId}
              playerSlotRef={rightPlayerRef}
              isAudioActive={audioSide === 'right'}
              masterMuted={masterMuted}
              masterVolume={masterVolume}
              comments={comments}
              currentTime={currentTime}
              showAnnotations={showAnnotations}
              onReadyPlayer={handleReadyPlayer}
              onPaneTimeUpdate={handlePaneTimeUpdate}
              onPaneDurationChange={handlePaneDurationChange}
              onPaneStateChange={handlePaneStateChange}
            />
          </div>
        ) : (
          <div ref={wipeContainerRef} className="flex-1 min-h-0 relative bg-black overflow-hidden">
            {/* Base Right Pane */}
            <ComparePane
              key={`right_${rightVersionObj?.version}`}
              side="right"
              versionObj={rightVersionObj}
              roomId={roomId}
              playerSlotRef={rightPlayerRef}
              isAudioActive={audioSide === 'right'}
              masterMuted={masterMuted}
              masterVolume={masterVolume}
              comments={comments}
              currentTime={currentTime}
              showAnnotations={showAnnotations}
              onReadyPlayer={handleReadyPlayer}
              onPaneTimeUpdate={handlePaneTimeUpdate}
              onPaneDurationChange={handlePaneDurationChange}
              onPaneStateChange={handlePaneStateChange}
              className="absolute inset-0"
            />
            {/* Clipped Left Pane Overlay */}
            <ComparePane
              key={`left_${leftVersionObj?.version}`}
              side="left"
              versionObj={leftVersionObj}
              roomId={roomId}
              playerSlotRef={leftPlayerRef}
              isAudioActive={audioSide === 'left'}
              masterMuted={masterMuted}
              masterVolume={masterVolume}
              comments={comments}
              currentTime={currentTime}
              showAnnotations={showAnnotations}
              onReadyPlayer={handleReadyPlayer}
              onPaneTimeUpdate={handlePaneTimeUpdate}
              onPaneDurationChange={handlePaneDurationChange}
              onPaneStateChange={handlePaneStateChange}
              className="absolute inset-0"
              clipStyle={{ clipPath: `inset(0 ${100 - wipePercent}% 0 0)` }}
            />
            {/* Draggable Vertical Wipe Handle */}
            <div
              className="absolute top-0 bottom-0 z-40 w-0.5 bg-purple-400 shadow-[0_0_10px_rgba(168,85,247,0.9)] cursor-ew-resize"
              style={{ left: `${wipePercent}%` }}
              onMouseDown={(e) => {
                e.stopPropagation();
                isDraggingWipeRef.current = true;
              }}
              onTouchStart={(e) => {
                e.stopPropagation();
                isDraggingWipeRef.current = true;
              }}
            >
              <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-6 h-10 rounded-full bg-zinc-900/90 border border-purple-400 flex items-center justify-center shadow-lg">
                <div className="w-0.5 h-4 bg-white/70 rounded-full mx-0.5" />
                <div className="w-0.5 h-4 bg-white/70 rounded-full mx-0.5" />
              </div>
            </div>
          </div>
        )}

        {/* Split Version Selector Footer Bar (matches screenshot's Version 1 / Version 3 bar) */}
        <div className="grid grid-cols-2 divide-x divide-white/10 shrink-0 bg-[#0e0e11]">
          <CompareVersionSelector
            versions={versions}
            selectedVersionNum={leftVersionObj?.version}
            otherVersionNum={rightVersionObj?.version}
            onSelectVersion={onChangeLeftVersion}
            isAudioActive={audioSide === 'left' && !masterMuted}
            onSelectAudio={() => handleSelectAudioSide('left')}
            sideLabel="Left"
          />
          <CompareVersionSelector
            versions={versions}
            selectedVersionNum={rightVersionObj?.version}
            otherVersionNum={leftVersionObj?.version}
            onSelectVersion={onChangeRightVersion}
            isAudioActive={audioSide === 'right' && !masterMuted}
            onSelectAudio={() => handleSelectAudioSide('right')}
            sideLabel="Right"
          />
        </div>
      </div>
    );
  }
);

export default ComparisonStage;
