import { useState } from 'react';
import { RELEASES } from '../data/changelog';
import { submitUserReport } from '../utils/reportsHelper';

const CATEGORIES = ['Bug', 'Playback / Drive Issue', 'Feature Request', 'Other'];

export function WhatsNewSection({ user }) {
  const [showReportForm, setShowReportForm] = useState(false);
  const [category, setCategory] = useState('Bug');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState(null);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!title.trim() || !description.trim() || submitting) return;

    setSubmitting(true);
    setFeedback(null);
    const res = await submitUserReport({
      user,
      category,
      title,
      description,
    });
    setSubmitting(false);

    if (res.success) {
      setTitle('');
      setDescription('');
      setShowReportForm(false);
      setFeedback({
        type: 'success',
        text: 'Report submitted. Admins can now see it in the Admin Console.',
      });
    } else {
      setFeedback({
        type: 'error',
        text: res.error || 'Failed to submit report.',
      });
    }
  };

  return (
    <div className="max-w-4xl space-y-8 animate-in fade-in duration-200">
      {/* Header */}
      <div className="border-b border-white/[0.08] pb-5">
        <div className="text-[11px] font-mono uppercase tracking-wider text-purple-400 mb-1">
          Changelog
        </div>
        <h1 className="text-xl md:text-2xl font-bold text-white tracking-tight">
          What&apos;s New in Blasync
        </h1>
        <p className="text-xs md:text-sm text-zinc-400 mt-1">
          Release notes, new features, and fixes shipped across versions.
        </p>
      </div>

      {/* GitHub-Releases Style Timeline */}
      <div className="space-y-8">
        {RELEASES.map((release) => (
          <article
            key={release.version}
            className="grid grid-cols-1 md:grid-cols-[160px_1fr] gap-4 md:gap-8 pb-8 border-b border-white/[0.06] last:border-b-0"
          >
            {/* Left Version & Date Rail */}
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <span className="font-mono text-sm font-bold text-white">
                  {release.version}
                </span>
                {release.tag === 'Latest' && (
                  <span className="px-2 py-0.5 text-[10px] font-mono font-semibold rounded-full bg-purple-500/15 text-purple-300 border border-purple-500/30">
                    Latest
                  </span>
                )}
              </div>
              <div className="text-xs text-zinc-500 font-mono">{release.date}</div>
            </div>

            {/* Right Release Body */}
            <div className="bg-[#0e0e11] border border-white/[0.08] rounded-xl p-5 md:p-6 space-y-5">
              <div>
                <h2 className="text-base md:text-lg font-semibold text-white">
                  {release.title}
                </h2>
                <p className="text-xs md:text-sm text-zinc-400 mt-1.5 leading-relaxed">
                  {release.summary}
                </p>
              </div>

              {release.whatsNew?.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-200">
                    What&apos;s New
                  </h3>
                  <ul className="space-y-1.5 text-xs md:text-[13px] text-zinc-300 list-disc pl-5">
                    {release.whatsNew.map((item, idx) => (
                      <li key={idx} className="leading-relaxed">
                        {item}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {release.whatsFixed?.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-200">
                    What&apos;s Fixed
                  </h3>
                  <ul className="space-y-1.5 text-xs md:text-[13px] text-zinc-400 list-disc pl-5">
                    {release.whatsFixed.map((item, idx) => (
                      <li key={idx} className="leading-relaxed">
                        {item}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </article>
        ))}
      </div>

      {/* Bottom Report Something Section */}
      <div className="bg-[#0e0e11] border border-white/[0.08] rounded-xl p-5 md:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-white">
              Spotted a bug or want something improved?
            </h3>
            <p className="text-xs text-zinc-400 mt-0.5">
              Send a report directly to the Blasync admin team.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setShowReportForm((v) => !v);
              setFeedback(null);
            }}
            className="px-4 py-2 rounded-lg bg-white hover:bg-zinc-200 text-zinc-950 font-semibold text-xs transition-colors cursor-pointer shrink-0 self-start sm:self-auto"
          >
            {showReportForm ? 'Cancel' : 'Report Something'}
          </button>
        </div>

        {feedback && (
          <div
            className={`px-3.5 py-2.5 rounded-lg text-xs border ${
              feedback.type === 'success'
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
            }`}
          >
            {feedback.text}
          </div>
        )}

        {showReportForm && (
          <form onSubmit={handleSubmit} className="space-y-4 pt-3 border-t border-white/[0.08]">
            <div className="grid grid-cols-1 sm:grid-cols-[180px_1fr] gap-3">
              <div>
                <label className="block text-[11px] font-medium text-zinc-400 mb-1">
                  Category
                </label>
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  className="w-full bg-zinc-950 border border-white/[0.1] rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-purple-500"
                >
                  {CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-medium text-zinc-400 mb-1">
                  Title
                </label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Short summary of the issue or request"
                  className="w-full bg-zinc-950 border border-white/[0.1] rounded-lg px-3 py-2 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-purple-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-zinc-400 mb-1">
                Details
              </label>
              <textarea
                required
                rows={4}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Describe what happened, which browser or video source you used, or what you'd like to see added..."
                className="w-full bg-zinc-950 border border-white/[0.1] rounded-lg px-3 py-2 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-purple-500 resize-y"
              />
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="submit"
                disabled={submitting || !title.trim() || !description.trim()}
                className="px-4 py-2 rounded-lg bg-purple-600 hover:bg-purple-500 disabled:bg-zinc-800 disabled:text-zinc-500 text-white font-semibold text-xs transition-colors cursor-pointer"
              >
                {submitting ? 'Submitting...' : 'Submit Report'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

export default WhatsNewSection;
