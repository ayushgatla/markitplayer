import { supabase } from '../supabaseClient';

export const REPORTS_FOLDER = '__system_user_reports__';
export const REPORT_STATUSES_FOLDER = '__system_report_statuses__';

const SUPABASE_URL =
  import.meta.env.VITE_SUPABASE_URL || 'https://yfhpubzwhrvvyspswizj.supabase.co';
const SUPABASE_ANON_KEY =
  import.meta.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InlmaHB1Ynp3aHJ2dnlzcHN3aXpqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODE4NzA2OTcsImV4cCI6MjA5NzQ0NjY5N30.vPCSohWRyqsAnvjZD1ux4f1CldwmWGRg8IDI0N4j6XE';

const LOCAL_REPORTS_KEY = 'markit_local_user_reports';
const LOCAL_STATUSES_KEY = 'markit_report_statuses_map';

export async function submitUserReport({ user, category, title, description }) {
  const cleanTitle = (title || '').trim();
  const cleanDescription = (description || '').trim();
  if (!cleanTitle || !cleanDescription) {
    return { success: false, error: 'Please fill in both title and details.' };
  }

  const reporterName =
    user?.user_metadata?.full_name ||
    user?.user_metadata?.name ||
    user?.email?.split('@')[0] ||
    'Creator';
  const reporterEmail = user?.email || user?.user_metadata?.email || '';

  const payload = {
    category: category || 'Bug',
    title: cleanTitle,
    description: cleanDescription,
    reporterId: user?.id || null,
    reporterName,
    reporterEmail,
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    pageUrl: typeof window !== 'undefined' ? window.location.href : '',
    createdAt: new Date().toISOString(),
    status: 'open',
  };

  try {
    const { data, error } = await supabase
      .from('rooms')
      .insert([
        {
          title: `Report: ${cleanTitle.slice(0, 80)}`,
          user_id: user?.id,
          folder: REPORTS_FOLDER,
          state: 'open',
          video_url: JSON.stringify(payload),
        },
      ])
      .select()
      .single();

    if (error) throw error;
    return { success: true, report: { id: data.id, ...payload } };
  } catch (err) {
    // Save locally as backup if DB insert fails
    try {
      const existing = JSON.parse(localStorage.getItem(LOCAL_REPORTS_KEY) || '[]');
      const localItem = { id: `local-${Date.now()}`, ...payload };
      localStorage.setItem(LOCAL_REPORTS_KEY, JSON.stringify([localItem, ...existing]));
    } catch {
      // Ignore storage error
    }
    return { success: false, error: err?.message || 'Could not submit report.' };
  }
}

export function parseReportsFromRooms(allRooms = [], statusMap = {}) {
  const dbReports = (allRooms || [])
    .filter((r) => r.folder === REPORTS_FOLDER)
    .map((r) => {
      let parsed;
      try {
        parsed = r.video_url ? JSON.parse(r.video_url) : {};
      } catch {
        parsed = { description: r.video_url || '' };
      }
      return {
        id: r.id,
        category: parsed.category || 'Other',
        title: parsed.title || (r.title || '').replace(/^Report:\s*/i, '') || 'Untitled Report',
        description: parsed.description || '',
        reporterId: parsed.reporterId || r.user_id || null,
        reporterName: parsed.reporterName || 'User',
        reporterEmail: parsed.reporterEmail || '',
        userAgent: parsed.userAgent || '',
        pageUrl: parsed.pageUrl || '',
        createdAt: parsed.createdAt || r.created_at,
        status: statusMap[r.id] || r.state || parsed.status || 'open',
      };
    });

  let localReports = [];
  try {
    const stored = JSON.parse(localStorage.getItem(LOCAL_REPORTS_KEY) || '[]');
    if (Array.isArray(stored)) {
      localReports = stored.map((item) => ({
        ...item,
        status: statusMap[item.id] || item.status || 'open',
      }));
    }
  } catch {
    localReports = [];
  }

  return [...dbReports, ...localReports].sort(
    (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
  );
}

export async function syncReportStatusesWithDatabase(allRooms = null) {
  try {
    let rows = null;
    if (Array.isArray(allRooms)) {
      rows = allRooms.filter((r) => r.folder === REPORT_STATUSES_FOLDER);
    } else {
      const res = await fetch(
        `${SUPABASE_URL}/rest/v1/rooms?folder=eq.${REPORT_STATUSES_FOLDER}&select=id,video_url,created_at&order=created_at.desc`,
        {
          headers: {
            apikey: SUPABASE_ANON_KEY,
            Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
          },
        }
      );
      if (res.ok) rows = await res.json();
    }

    if (Array.isArray(rows) && rows.length > 0 && rows[0].video_url) {
      const parsed = JSON.parse(rows[0].video_url);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        try {
          localStorage.setItem(LOCAL_STATUSES_KEY, JSON.stringify(parsed));
        } catch {
          // Ignore storage error
        }
        return parsed;
      }
    }
  } catch {
    // Fall back to local cache
  }

  try {
    return JSON.parse(localStorage.getItem(LOCAL_STATUSES_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

export async function updateReportStatus(reportId, nextStatus, adminUserId, currentMap = {}) {
  const updatedMap = { ...currentMap, [reportId]: nextStatus };
  try {
    localStorage.setItem(LOCAL_STATUSES_KEY, JSON.stringify(updatedMap));
  } catch {
    // Ignore storage error
  }

  try {
    // Persist status in global status map record so admins can update status regardless of per-row RLS
    const { data: existing } = await supabase
      .from('rooms')
      .select('id')
      .eq('folder', REPORT_STATUSES_FOLDER)
      .limit(1);

    if (existing && existing.length > 0) {
      await supabase
        .from('rooms')
        .update({ video_url: JSON.stringify(updatedMap) })
        .eq('id', existing[0].id);
    } else if (adminUserId) {
      await supabase.from('rooms').insert([
        {
          title: 'System Config: Report Statuses',
          user_id: adminUserId,
          folder: REPORT_STATUSES_FOLDER,
          video_url: JSON.stringify(updatedMap),
        },
      ]);
    }
  } catch (err) {
    console.warn('Could not persist report status:', err);
  }

  return updatedMap;
}
