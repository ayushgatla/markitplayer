import { useState, useRef, useEffect } from 'react';
import { ChevronDown, Check, Volume2, VolumeX } from 'lucide-react';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';

dayjs.extend(relativeTime);

/**
 * Compact upward-opening version picker & audio selector for a comparison pane.
 */
export const CompareVersionSelector = ({
  versions = [],
  selectedVersionNum,
  otherVersionNum,
  onSelectVersion,
  isAudioActive,
  onSelectAudio,
  sideLabel,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef(null);

  const selectedObj =
    versions.find((v) => v.version === selectedVersionNum) || versions[0];

  useEffect(() => {
    if (!isOpen) return;
    const handleOutside = (e) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [isOpen]);

  const getPlatformLabel = (ver) => {
    if (!ver) return 'Video';
    if (ver.platform === 'drive' || ver.url?.includes('drive.google.com')) return 'Google Drive';
    if (ver.platform === 'youtube' || ver.url?.includes('youtube.com') || ver.url?.includes('youtu.be')) {
      return 'YouTube';
    }
    return 'Video';
  };

  return (
    <div
      ref={dropdownRef}
      className="relative flex items-center justify-between gap-2 px-3 py-1.5 bg-[#0e0e11] border-t border-white/[0.08] min-w-0 select-none"
    >
      <div className="flex items-center gap-2 min-w-0">
        <button
          type="button"
          onClick={() => setIsOpen((prev) => !prev)}
          className="flex items-center gap-1.5 text-left group cursor-pointer min-w-0"
          title={`Select ${sideLabel} version`}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1 text-xs font-semibold text-zinc-100 group-hover:text-white transition-colors">
              <span className="truncate">
                {selectedObj?.title || `Version ${selectedVersionNum}`}
              </span>
              <ChevronDown
                size={13}
                className={`text-zinc-400 shrink-0 transition-transform ${isOpen ? 'rotate-180' : ''}`}
              />
            </div>
            <div className="text-[10px] text-zinc-500 font-mono truncate">
              {getPlatformLabel(selectedObj)}
              {selectedObj?.created_at ? ` • ${dayjs(selectedObj.created_at).fromNow()}` : ''}
            </div>
          </div>
        </button>
      </div>

      {/* Audio Source Toggle for this Pane */}
      <button
        type="button"
        onClick={onSelectAudio}
        className={`flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-medium transition-colors shrink-0 border cursor-pointer ${
          isAudioActive
            ? 'bg-purple-500/20 text-purple-200 border-purple-500/40'
            : 'bg-zinc-900/80 text-zinc-500 hover:text-zinc-300 border-white/[0.06]'
        }`}
        title={isAudioActive ? 'Audio active on this side (click to mute)' : 'Listen to audio from this side'}
      >
        {isAudioActive ? <Volume2 size={12} /> : <VolumeX size={12} />}
        <span className="hidden sm:inline">{isAudioActive ? 'Audio On' : 'Muted'}</span>
      </button>

      {/* Upward Version Popover */}
      {isOpen && (
        <div className="absolute bottom-full left-2 mb-1.5 w-60 bg-[#141417] border border-white/[0.12] rounded-xl shadow-2xl z-[160] overflow-hidden py-1 backdrop-blur-md">
          <div className="px-3 py-1.5 text-[10px] font-semibold text-zinc-400 uppercase tracking-wider border-b border-white/[0.06] flex items-center justify-between">
            <span>{sideLabel} Pane</span>
            <span className="font-mono text-zinc-500">{versions.length} versions</span>
          </div>
          <div className="max-h-52 overflow-y-auto divide-y divide-white/[0.04] custom-scrollbar">
            {versions
              .slice()
              .reverse()
              .map((ver) => {
                const isSelected = ver.version === selectedVersionNum;
                const isOther = ver.version === otherVersionNum;
                return (
                  <button
                    key={ver.version}
                    type="button"
                    onClick={() => {
                      onSelectVersion(ver.version);
                      setIsOpen(false);
                    }}
                    className={`w-full text-left flex items-center justify-between px-3 py-2 text-xs transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-purple-500/15 text-white'
                        : 'text-zinc-300 hover:bg-white/[0.05] hover:text-white'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="w-4 flex items-center justify-center shrink-0">
                        {isSelected && <Check size={13} className="text-purple-400" />}
                      </div>
                      <div className="min-w-0">
                        <div className="font-medium truncate">
                          {ver.title || `Version ${ver.version}`}
                        </div>
                        <div className="text-[10px] text-zinc-500 font-mono">
                          {getPlatformLabel(ver)}
                          {isOther ? ' • Other side' : ''}
                        </div>
                      </div>
                    </div>
                  </button>
                );
              })}
          </div>
        </div>
      )}
    </div>
  );
};

export default CompareVersionSelector;
