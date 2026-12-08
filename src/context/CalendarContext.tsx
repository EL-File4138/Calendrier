import i18n from '../i18n/config';
import { createContext, useContext, useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type { ReactNode } from 'react';
import type { Course, CalendarData, Settings, Weekday, Session, SessionSchedule, SessionOverride, AcademicCalendar, AcademicPeriodKind } from '../types/Course';
import type { WSUpdateMessage, WSPresenceMessage } from '../api/types';
import { getNextColor } from '../utils/colors';
import { calendarAPI, WORKER_URL } from '../api/client';
import { clearRemoteCache, isRemoteUnavailable, readRemoteCache, remoteCacheIdentity, RemoteCalendarError, writeRemoteCache } from '../utils/remoteCalendar';
import { rememberCalendar } from '../utils/calendarHistory';
import { DEFAULT_EVENT_TYPE_ICONS } from '../utils/eventIcons';
import { changeSelectedSession, type SessionSelection } from '../utils/sessionSchedule';

const STORAGE_KEY = 'academic-calendar-data';
const USER_ID_KEY = 'calendrier-user-id';
const SESSION_TOKEN_KEY = 'calendrier-session-token';
const CALENDAR_ID_KEY = 'calendrier-calendar-id';
const USER_REGISTERED_KEY = 'calendrier-user-registered';
const WEEKDAYS: Weekday[] = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
export const MAX_CALENDAR_IMPORT_BYTES = 256 * 1024;

const safeLocalStorage = {
  getItem(key: string) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string) {
    window.localStorage.setItem(key, value);
  },
  removeItem(key: string) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Ignore unavailable storage during cleanup.
    }
  },
};

type SyncMode = 'local' | 'server' | 'public';
type CalendarSnapshot = Required<CalendarData>;
type EditHistory = { past: CalendarSnapshot[]; present: CalendarSnapshot; future: CalendarSnapshot[] };
const HISTORY_LIMIT = 50;

interface CalendarContextType {
  // Data
  courses: Course[];
  title: string;
  settings: Settings;
  darkMode: boolean;

  // Sync state
  syncMode: SyncMode;
  userId: string | null;
  sessionToken: string | null;
  calendarId: string | null;
  isRegistered: boolean;
  isLoaded: boolean;
  hasWriteAccess: boolean;
  isSyncing: boolean;
  isOffline: boolean;
  lastSyncError: string | null;
  dismissSyncError: () => void;
  localError: string | null;
  dismissLocalError: () => void;
  version: number;

  // CRUD operations
  addCourse: (course: Omit<Course, 'id'>) => Promise<void>;
  updateCourse: (id: string, course: Omit<Course, 'id'>) => Promise<void>;
  deleteCourse: (id: string) => Promise<void>;
  changeSession: (courseId: string, selection: SessionSelection, action: 'copy' | 'delete') => string | undefined;
  appendSession: (courseId: string, session: Session) => boolean;
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
  updateTitle: (title: string) => Promise<void>;
  updateSettings: (settings: Partial<Settings>) => Promise<void>;
  toggleDarkMode: () => void;
  newCalendar: () => Promise<void>;

  // Import/Export (local JSON)
  exportData: () => string;
  importData: (jsonString: string) => Promise<boolean>;

  // Server operations
  createServerCalendar: () => Promise<string>;
  registerUserSession: (userId: string, sessionToken: string) => Promise<void>;
  workOffline: () => void;
  logout: () => Promise<void>;
  loadServerCalendar: (calendarId: string) => Promise<void>;
  syncToServer: () => Promise<void>;
  deleteCalendar: () => Promise<void>;
  grantAccess: (targetUserId: string, level: 'owner' | 'write' | 'read') => Promise<boolean>;
  revokeAccess: (targetUserId: string) => Promise<{ success: boolean; message?: string; shouldDestroy?: boolean }>;
  listPrivileges: () => Promise<Array<{userId: string; level: string; grantedAt: number; grantedBy: string}>>;

  // Presence
  activeUsers: Array<{ userId: string; displayName?: string }>;
}

const CalendarContext = createContext<CalendarContextType | undefined>(undefined);

const defaultSettings: Settings = {
  timeFormat: '24h',
  weekStart: 'Monday',
  weekView: 'school',
  eventTypeIcons: DEFAULT_EVENT_TYPE_ICONS,
};

const sanitizeAcademicCalendar = (value: unknown): AcademicCalendar | undefined => {
  if (!isRecord(value) || typeof value.yearLabel !== 'string' || typeof value.startDate !== 'string' || typeof value.endDate !== 'string' || !Array.isArray(value.periods)) return undefined;
  const kinds: AcademicPeriodKind[] = ['semester', 'break', 'holiday', 'exams', 'retakeExams', 'other'];
  const periods = value.periods.flatMap((period): AcademicCalendar['periods'] => {
    if (!isRecord(period) || typeof period.label !== 'string' || typeof period.startDate !== 'string' || typeof period.endDate !== 'string') return [];
    return [{
      id: typeof period.id === 'string' ? period.id : crypto.randomUUID(),
      label: period.label,
      kind: kinds.includes(period.kind as AcademicPeriodKind) ? period.kind as AcademicPeriodKind : 'other',
      startDate: period.startDate,
      endDate: period.endDate,
    }];
  });
  const specialDates = isRecord(value.specialDates)
    ? Object.fromEntries(Object.entries(value.specialDates).flatMap(([date, label]): Array<[string, string]> => /^\d{4}-\d{2}-\d{2}$/.test(date) && typeof label === 'string' && label.trim() ? [[date, label]] : []))
    : undefined;
  return { yearLabel: value.yearLabel, startDate: value.startDate, endDate: value.endDate, periods, specialDates };
};

const isRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null
);

const sanitizeCalendarData = (value: unknown): CalendarData => {
  if (!isRecord(value)) {
    return { courses: [] };
  }

  const usedColors = Array.isArray(value.courses) ? value.courses.flatMap((course) => isRecord(course) && typeof course.color === 'string' ? [course.color] : []) : [];
  const courses = Array.isArray(value.courses)
    ? value.courses.flatMap((course): Course[] => {
      if (!isRecord(course)) return [];

      const sessions = Array.isArray(course.sessions)
        ? course.sessions.flatMap((session): Course['sessions'] => {
          if (!isRecord(session) || !WEEKDAYS.includes(session.meetDay as Weekday)) return [];

          const rawSchedule = isRecord(session.schedule) ? session.schedule : undefined;
          const rawOverrides = rawSchedule && isRecord(rawSchedule.overrides) ? rawSchedule.overrides : undefined;
          const overrides = rawOverrides ? Object.fromEntries(Object.entries(rawOverrides).flatMap(([date, raw]): Array<[string, SessionOverride]> => {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isRecord(raw)) return [];
            const override: SessionOverride = {};
            if (raw.cancelled === true) override.cancelled = true;
            for (const key of ['moveToDate', 'startTime', 'endTime', 'location', 'instructor'] as const) {
              if (typeof raw[key] === 'string' && raw[key]) override[key] = raw[key];
            }
            return [[date, override]];
          })) : undefined;
          const schedule: SessionSchedule | undefined = rawSchedule && (rawSchedule.mode === 'weekly' || rawSchedule.mode === 'once' || rawSchedule.mode === 'bounded')
            ? {
              mode: rawSchedule.mode,
              startDate: typeof rawSchedule.startDate === 'string' ? rawSchedule.startDate : undefined,
              endDate: typeof rawSchedule.endDate === 'string' ? rawSchedule.endDate : undefined,
              intervalWeeks: typeof rawSchedule.intervalWeeks === 'number' && rawSchedule.intervalWeeks > 0 ? Math.floor(rawSchedule.intervalWeeks) : 1,
              excludedDates: Array.isArray(rawSchedule.excludedDates) ? rawSchedule.excludedDates.filter((date): date is string => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) : [],
              overrides,
            } : undefined;

          return [{
            id: typeof session.id === 'string' ? session.id : crypto.randomUUID(),
            meetDay: session.meetDay as Weekday,
            startTime: typeof session.startTime === 'string' ? session.startTime : '09:00',
            endTime: typeof session.endTime === 'string' ? session.endTime : '10:00',
            sessionType: typeof session.sessionType === 'string' ? session.sessionType : undefined,
            icon: typeof session.icon === 'string' ? session.icon : undefined,
            instructor: typeof session.instructor === 'string' ? session.instructor : undefined,
            location: typeof session.location === 'string' ? session.location : undefined,
            schedule,
          }];
        })
        : [];

      const color = typeof course.color === 'string' ? course.color : getNextColor(usedColors);
      usedColors.push(color);
      return [{
        id: typeof course.id === 'string' ? course.id : crypto.randomUUID(),
        title: typeof course.title === 'string' ? course.title : i18n.t('calendar.untitledCourse'),
        color,
        icon: typeof course.icon === 'string' ? course.icon : undefined,
        sessions,
      }];
    })
    : [];

  const settings = isRecord(value.settings)
    ? {
      timeFormat: value.settings.timeFormat === '12h' ? '12h' : '24h',
      weekStart: value.settings.weekStart === 'Sunday' ? 'Sunday' : 'Monday',
      weekView: value.settings.weekView === 'full' ? 'full' : 'school',
      eventTypeIcons: isRecord(value.settings.eventTypeIcons)
        ? { ...DEFAULT_EVENT_TYPE_ICONS, ...Object.fromEntries(Object.entries(value.settings.eventTypeIcons).flatMap(([key, icon]): Array<[string, string]> => typeof icon === 'string' && icon.trim() ? [[key, icon.trim().slice(0, 32)]] : [])) }
        : { ...DEFAULT_EVENT_TYPE_ICONS },
      academicCalendar: sanitizeAcademicCalendar(value.settings.academicCalendar),
    } satisfies Settings
    : undefined;

  return {
    courses,
    title: typeof value.title === 'string' ? value.title : undefined,
    settings,
  };
};

// Public views use an isolated read-only provider with no account or server state.
export const PublicCalendarProvider = ({ children, data, version }: { children: ReactNode; data: CalendarData; version: number }) => {
  const clean = useMemo(() => sanitizeCalendarData(data), [data]);
  const [darkMode, setDarkMode] = useState(false);
  useEffect(() => {
    document.documentElement.classList.toggle('dark-mode', darkMode);
    document.documentElement.classList.toggle('pf-v6-theme-dark', darkMode);
  }, [darkMode]);
  const unavailable = async (): Promise<never> => { throw new Error('Public calendars are read-only'); };
  const value: CalendarContextType = {
    courses: clean.courses,
    title: clean.title ?? i18n.t('calendar.defaultTitle'),
    settings: clean.settings ?? defaultSettings,
    darkMode,
    syncMode: 'public', userId: null, sessionToken: null, calendarId: null, isRegistered: false,
    isLoaded: true, hasWriteAccess: false, isSyncing: false, isOffline: false, lastSyncError: null, localError: null, version,
    dismissSyncError: () => {}, dismissLocalError: () => {}, activeUsers: [],
    addCourse: unavailable, updateCourse: unavailable, deleteCourse: unavailable,
    changeSession: () => undefined, appendSession: () => false, canUndo: false, canRedo: false, undo: () => {}, redo: () => {},
    updateTitle: unavailable, updateSettings: unavailable, toggleDarkMode: () => setDarkMode((current) => !current), newCalendar: unavailable, importData: unavailable,
    exportData: () => JSON.stringify(clean), createServerCalendar: unavailable,
    registerUserSession: unavailable, workOffline: () => {}, logout: unavailable,
    loadServerCalendar: unavailable, syncToServer: unavailable, deleteCalendar: unavailable,
    grantAccess: unavailable, revokeAccess: unavailable, listPrivileges: unavailable,
  };
  return <CalendarContext.Provider value={value}>{children}</CalendarContext.Provider>;
};

export const CalendarProvider = ({ children }: { children: ReactNode }) => {
  const [isLoaded, setIsLoaded] = useState(false);
  const [history, setHistory] = useState<EditHistory>(() => ({
    past: [], present: { courses: [], title: i18n.t('calendar.defaultTitle'), settings: defaultSettings }, future: [],
  }));
  const historyRef = useRef(history);
  const { courses, title, settings } = history.present;
  const applyHistory = useCallback((next: EditHistory) => {
    historyRef.current = next;
    setHistory(next);
  }, []);
  const resetHistory = useCallback((present = historyRef.current.present) => {
    applyHistory({ past: [], present, future: [] });
  }, [applyHistory]);
  const [darkMode, setDarkMode] = useState(false);

  // Sync state
  const [syncMode, setSyncMode] = useState<SyncMode>('local');
  const [userId, setUserId] = useState<string | null>(null);
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [calendarId, setCalendarId] = useState<string | null>(null);
  const [isRegistered, setIsRegistered] = useState(false);
  const [hasWriteAccess, setHasWriteAccess] = useState(false);
  const [hasCalendarAccess, setHasCalendarAccess] = useState(false); // Any access (read/write/owner)
  const [isSyncing, setIsSyncing] = useState(false);
  const [isOffline, setIsOffline] = useState(false);
  const [hasPendingChanges, setHasPendingChanges] = useState(false);
  const [lastSyncError, setLastSyncError] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [version, setVersionState] = useState(1);
  const versionRef = useRef(1);
  const setVersion = useCallback((next: number) => {
    versionRef.current = next;
    setVersionState(next);
  }, []);
  const [activeUsers, setActiveUsers] = useState<Array<{ userId: string; displayName?: string }>>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const syncTimeoutRef = useRef<number | null>(null);
  const reconnectTimeoutRef = useRef<number | null>(null);
  const reconnectAttemptsRef = useRef<number>(0);
  const syncStateRef = useRef({ syncMode, calendarId, userId, sessionToken });
  const sessionGenerationRef = useRef(0);
  const cacheIdentityRef = useRef<string | null>(null);
  const writeRef = useRef<{ generation: number; version: number; data: CalendarSnapshot; retry: boolean } | null>(null);

  const installSnapshot = useCallback((data: CalendarData, nextVersion: number) => {
    resetHistory({
      courses: data.courses,
      title: data.title ?? i18n.t('calendar.defaultTitle'),
      settings: { ...defaultSettings, ...data.settings },
    });
    setVersion(nextVersion);
  }, [resetHistory, setVersion]);

  const restoreLocalData = useCallback(() => {
    let data: CalendarData = { courses: [] };
    try {
      const saved = safeLocalStorage.getItem(STORAGE_KEY);
      if (saved) data = sanitizeCalendarData(JSON.parse(saved));
    } catch (error) { console.error('Failed to restore local calendar:', error); }
    installSnapshot(data, 1);
  }, [installSnapshot]);

  const enterOffline = useCallback(() => {
    sessionGenerationRef.current += 1;
    if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
    if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.onmessage = null;
      wsRef.current.close();
      wsRef.current = null;
    }
    setIsOffline(true);
    setHasWriteAccess(false);
    setHasCalendarAccess(false);
    setActiveUsers([]);
    setIsSyncing(false);
    resetHistory();
  }, [resetHistory]);

  useEffect(() => {
    syncStateRef.current = { syncMode, calendarId, userId, sessionToken };
  }, [syncMode, calendarId, userId, sessionToken]);

  useEffect(() => {
    return () => {
      if (syncTimeoutRef.current) {
        clearTimeout(syncTimeoutRef.current);
      }
    };
  }, []);

  // Load from localStorage on mount
  useEffect(() => {
    const initializeCalendar = async () => {
      const generation = sessionGenerationRef.current;
      try {
        const savedDarkMode = safeLocalStorage.getItem('dark-mode');
        setDarkMode(savedDarkMode ? savedDarkMode === 'true' : window.matchMedia('(prefers-color-scheme: dark)').matches);
        // Load user ID
        const savedUserId = safeLocalStorage.getItem(USER_ID_KEY);
        if (savedUserId) {
          setUserId(savedUserId);
          setSessionToken(safeLocalStorage.getItem(SESSION_TOKEN_KEY));

          // Load registration status
          const savedRegistered = safeLocalStorage.getItem(USER_REGISTERED_KEY);
          if (savedRegistered === 'true') {
            setIsRegistered(true);
          }
        }

        // Load calendar ID and fetch from server if available
        const savedCalendarId = safeLocalStorage.getItem(CALENDAR_ID_KEY);
        const savedSessionToken = safeLocalStorage.getItem(SESSION_TOKEN_KEY);
        if (savedCalendarId && savedUserId && savedSessionToken) {
          setCalendarId(savedCalendarId);
          setSyncMode('server');

          // Load calendar from server
          try {
            const identity = await remoteCacheIdentity([WORKER_URL, savedCalendarId, savedUserId, savedSessionToken]);
            if (generation !== sessionGenerationRef.current) return;
            cacheIdentityRef.current = identity;
            const cached = readRemoteCache('private', identity);
            if (!navigator.onLine && cached) {
              installSnapshot(sanitizeCalendarData(cached.data), cached.version);
              enterOffline();
              return;
            }
            const response = await calendarAPI.readCalendar(savedCalendarId, savedUserId, savedSessionToken);
            if (generation !== sessionGenerationRef.current) return;
            if (!navigator.onLine) throw new TypeError('Offline');
            installSnapshot(response.data, response.version);
            setHasWriteAccess(response.hasWriteAccess);
            setHasCalendarAccess(true);
            writeRemoteCache('private', identity, response);
            rememberCalendar(`${window.location.origin}${window.location.pathname}?calendar=${savedCalendarId}`, window.location.href, response.data.title);
          } catch (error) {
            if (generation !== sessionGenerationRef.current) return;
            console.error('Failed to load saved calendar:', error);
            const cached = cacheIdentityRef.current ? readRemoteCache('private', cacheIdentityRef.current) : null;
            if (isRemoteUnavailable(error) && cached) {
              installSnapshot(sanitizeCalendarData(cached.data), cached.version);
              enterOffline();
            } else {
              if (!isRemoteUnavailable(error)) clearRemoteCache('private');
              setSyncMode('local');
              safeLocalStorage.removeItem(CALENDAR_ID_KEY);
              restoreLocalData();
              setLastSyncError(i18n.t('remoteCalendar.noCache'));
            }
          }
        } else {
          // Load local data if no server calendar
          restoreLocalData();
        }

      } catch (error) {
        console.error('Failed to load data from localStorage:', error);
      } finally {
        setIsLoaded(true);
      }
    };

    initializeCalendar();
  }, [enterOffline, installSnapshot, restoreLocalData]);

  // Save to localStorage whenever data changes (local mode only)
  useEffect(() => {
    if (!isLoaded) return;

    if (syncMode === 'local') {
      try {
        const data: CalendarData = { title, courses, settings };
        safeLocalStorage.setItem(STORAGE_KEY, JSON.stringify(data));
      } catch (error) {
        console.error('Failed to save data to localStorage:', error);

        // Handle QuotaExceededError
        if (error instanceof DOMException && error.name === 'QuotaExceededError') {
          setLocalError('errors.storageFull');
        }
      }
    }
  }, [courses, title, settings, isLoaded, syncMode]);

  // Update URL when calendar ID changes
  useEffect(() => {
    if (!isLoaded) return;

    if (calendarId && syncMode === 'server') {
      // Add calendar ID to URL
      const url = new URL(window.location.href);
      if (url.searchParams.get('calendar') !== calendarId) {
        url.searchParams.set('calendar', calendarId);
        window.history.replaceState({}, '', url.toString());
      }
    } else {
      // Remove calendar ID from URL if in local mode
      const url = new URL(window.location.href);
      if (url.searchParams.has('calendar')) {
        url.searchParams.delete('calendar');
        window.history.replaceState({}, '', url.toString());
      }
    }
  }, [calendarId, syncMode, isLoaded]);

  // Save dark mode preference
  useEffect(() => {
    if (!isLoaded) return;

    try {
      safeLocalStorage.setItem('dark-mode', darkMode.toString());
    } catch {
      // Keep rendering even when browser storage is unavailable.
    }
    if (darkMode) {
      document.documentElement.classList.add('dark-mode', 'pf-v6-theme-dark');
    } else {
      document.documentElement.classList.remove('dark-mode', 'pf-v6-theme-dark');
    }
  }, [darkMode, isLoaded]);

  // Connect WebSocket when in server mode (only if user has access)
  useEffect(() => {
    // Only connect WebSocket if user has successfully loaded a calendar (has any access level)
    if (syncMode === 'server' && calendarId && userId && isRegistered && hasCalendarAccess) {
      connectWebSocket();
    }

    return () => {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
      reconnectAttemptsRef.current = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncMode, calendarId, userId, isRegistered, hasCalendarAccess]);

  const connectWebSocket = () => {
    if (!calendarId || !userId) return;

    try {
      if (!sessionToken) return;
      const ws = calendarAPI.connectWebSocket(calendarId, userId, sessionToken);

      ws.onopen = () => {
        reconnectAttemptsRef.current = 0; // Reset on successful connection
      };

      ws.onmessage = (event) => {
        if (syncStateRef.current.syncMode !== 'server' || wsRef.current !== ws) return;
        const message = JSON.parse(event.data);

        if (message.type === 'update') {
          const updateMsg = message as WSUpdateMessage;
          if (updateMsg.version <= versionRef.current) return;
          const write = writeRef.current;
          const isOwnUpdate = write?.generation === sessionGenerationRef.current &&
            updateMsg.version === write.version + 1 && JSON.stringify(updateMsg.data) === JSON.stringify(write.data);
          if (isOwnUpdate) {
            setVersion(updateMsg.version);
          } else {
            // A collaborator's snapshot invalidates local history and any queued snapshot based on it.
            if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
            if (write) write.retry = false;
            installSnapshot(updateMsg.data, updateMsg.version);
            setHasPendingChanges(false);
          }
          if (cacheIdentityRef.current) writeRemoteCache('private', cacheIdentityRef.current, {
            data: updateMsg.data, version: updateMsg.version, updatedAt: Date.now(), hasWriteAccess: false,
          });
        } else if (message.type === 'presence') {
          const presenceMsg = message as WSPresenceMessage;
          if (presenceMsg.action === 'join') {
            setActiveUsers(prev => [
              ...prev.filter(u => u.userId !== presenceMsg.userId),
              { userId: presenceMsg.userId, displayName: presenceMsg.displayName },
            ]);
          } else if (presenceMsg.action === 'leave') {
            setActiveUsers(prev => prev.filter(u => u.userId !== presenceMsg.userId));
          }
        }
      };

      ws.onerror = (error) => {
        console.error('WebSocket error:', error);
      };

      ws.onclose = () => {
        // Clear any existing reconnect timeout
        if (reconnectTimeoutRef.current) {
          clearTimeout(reconnectTimeoutRef.current);
        }

        // Implement exponential backoff with max attempts
        const MAX_RECONNECT_ATTEMPTS = 10;
        const BASE_DELAY = 1000; // 1 second
        const MAX_DELAY = 30000; // 30 seconds

        if (reconnectAttemptsRef.current < MAX_RECONNECT_ATTEMPTS) {
          const delay = Math.min(
            BASE_DELAY * Math.pow(2, reconnectAttemptsRef.current),
            MAX_DELAY
          );

          reconnectAttemptsRef.current += 1;

          reconnectTimeoutRef.current = window.setTimeout(() => {
            const current = syncStateRef.current;
            if (current.syncMode === 'server' && current.calendarId && current.userId && current.sessionToken) {
              connectWebSocket();
            }
          }, delay);
        } else {
          console.error('Max WebSocket reconnection attempts reached');
          setLastSyncError(i18n.t('errors.connectionLost'));
        }
      };

      wsRef.current = ws;
    } catch (error) {
      console.error('Failed to connect WebSocket:', error);
    }
  };

  const syncToServer = useCallback(async function syncCalendar() {
    const generation = sessionGenerationRef.current;
    if (syncStateRef.current.syncMode !== 'server' || syncStateRef.current.calendarId !== calendarId || syncMode !== 'server' || !calendarId || !userId || !sessionToken || !hasWriteAccess) {
      return;
    }
    const activeWrite = writeRef.current;
    if (activeWrite?.generation === generation) {
      activeWrite.retry = true;
      return;
    }

    const data = historyRef.current.present;
    const write = { generation, version: versionRef.current, data, retry: false };
    writeRef.current = write;
    setIsSyncing(true);
    setLastSyncError(null);

    try {
      const response = await calendarAPI.writeCalendar(calendarId, userId, sessionToken, data, write.version);
      if (generation !== sessionGenerationRef.current || syncStateRef.current.syncMode !== 'server' || syncStateRef.current.calendarId !== calendarId) return;

      if (response.success && response.version >= versionRef.current) {
        setVersion(response.version);
        if (cacheIdentityRef.current) writeRemoteCache('private', cacheIdentityRef.current, {
          data, version: response.version, updatedAt: Date.now(), hasWriteAccess: false,
        });
        if (historyRef.current.present === data) {
          write.retry = false;
          setHasPendingChanges(false);
        }
      } else if (!response.success) {
        write.retry = false;
        setLastSyncError(i18n.t('errors.syncConflict'));
        // Version conflict - the WebSocket will receive the latest version
      }
    } catch (error: unknown) {
      write.retry = false;
      console.error('Failed to sync to server:', error);
      if (generation !== sessionGenerationRef.current || syncStateRef.current.syncMode !== 'server' || syncStateRef.current.calendarId !== calendarId) return;
      const errorMessage = error instanceof Error ? error.message : String(error);
      setLastSyncError(errorMessage);
      if (isRemoteUnavailable(error)) enterOffline();
      else if (error instanceof RemoteCalendarError && [401, 403, 404, 410].includes(error.status)) {
        clearRemoteCache('private');
        workOffline();
        restoreLocalData();
        setLastSyncError(errorMessage);
      }
    } finally {
      if (writeRef.current === write) writeRef.current = null;
      if (generation === sessionGenerationRef.current) {
        setIsSyncing(false);
        if (write.retry) void syncCalendar();
      }
    }
    // workOffline is stable; it is declared below the calendar mutation functions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncMode, calendarId, userId, sessionToken, hasWriteAccess, enterOffline, restoreLocalData, setVersion]);

  const debouncedSync = useCallback(() => {
    setHasPendingChanges(true);
    if (syncTimeoutRef.current) {
      clearTimeout(syncTimeoutRef.current);
    }

    syncTimeoutRef.current = window.setTimeout(() => {
      syncToServer();
    }, 1000); // Debounce for 1 second
  }, [syncToServer]);

  const canEdit = !isOffline && (syncMode === 'local' || hasWriteAccess);

  const commitEdit = (edit: (current: CalendarSnapshot) => CalendarSnapshot) => {
    if (!canEdit) return false;
    const { past, present } = historyRef.current;
    const next = edit(present);
    if (next === present || JSON.stringify(next) === JSON.stringify(present)) return true;
    applyHistory({ past: [...past.slice(1 - HISTORY_LIMIT), present], present: next, future: [] });
    if (syncMode === 'server') debouncedSync();
    return true;
  };

  const undo = () => {
    const { past, present, future } = historyRef.current;
    if (!canEdit || !past.length) return;
    applyHistory({ past: past.slice(0, -1), present: past[past.length - 1], future: [present, ...future] });
    if (syncMode === 'server') debouncedSync();
  };

  const redo = () => {
    const { past, present, future } = historyRef.current;
    if (!canEdit || !future.length) return;
    applyHistory({ past: [...past, present], present: future[0], future: future.slice(1) });
    if (syncMode === 'server') debouncedSync();
  };

  const addCourse = async (courseData: Omit<Course, 'id'>) => {
    const newCourse: Course = {
      ...courseData,
      id: crypto.randomUUID(),
      color: courseData.color || getNextColor(historyRef.current.present.courses.map(c => c.color)),
      sessions: courseData.sessions.map(session => ({
        ...session,
        id: crypto.randomUUID(),
      })),
    };
    commitEdit(current => ({ ...current, courses: [...current.courses, newCourse] }));
  };

  const updateCourse = async (id: string, courseData: Omit<Course, 'id'>) => {
    commitEdit(current => ({
      ...current,
      courses: current.courses.map(course =>
        course.id === id
          ? {
              ...courseData,
              id,
              sessions: courseData.sessions.map(session => ({
                ...session,
                id: session.id || crypto.randomUUID(),
              })),
            }
          : course
      ),
    }));
  };

  const deleteCourse = async (id: string) => {
    commitEdit(current => ({ ...current, courses: current.courses.filter(course => course.id !== id) }));
  };

  const changeSession: CalendarContextType['changeSession'] = (courseId, selection, action) => {
    let duplicateId: string | undefined;
    commitEdit(current => {
      const course = current.courses.find(item => item.id === courseId);
      if (!course) return current;
      const sessions = changeSelectedSession(course.sessions, selection, action);
      if (sessions === course.sessions) return current;
      if (action === 'copy') duplicateId = sessions.at(-1)?.id;
      return { ...current, courses: current.courses.map(item => item === course ? { ...course, sessions } : item) };
    });
    return duplicateId;
  };

  const appendSession: CalendarContextType['appendSession'] = (courseId, session) => commitEdit(current => {
    const course = current.courses.find(item => item.id === courseId);
    if (!course) return current;
    return { ...current, courses: current.courses.map(item => item === course ? { ...course, sessions: [...course.sessions, session] } : item) };
  });

  const updateTitle = async (newTitle: string) => {
    commitEdit(current => ({ ...current, title: newTitle }));
  };

  const updateSettings = async (newSettings: Partial<Settings>) => {
    commitEdit(current => ({ ...current, settings: { ...current.settings, ...newSettings } }));
  };

  const toggleDarkMode = () => {
    setDarkMode(prev => !prev);
  };

  const newCalendar = async () => {
    // Invalidate any in-flight server load before switching to a new local calendar.
    sessionGenerationRef.current += 1;
    if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);

    // Auto-revoke from current calendar if in server mode
    if (syncMode === 'server' && calendarId && userId) {
      try {
        if (sessionToken) {
          await calendarAPI.revokePrivilege(calendarId, userId, sessionToken, userId); // Self-revoke
        }
      } catch (error) {
        console.error('Failed to auto-revoke on new calendar:', error);
        // Continue anyway - user wanted to create new calendar
      }
    }

    installSnapshot({ courses: [] }, 1);
    setCalendarId(null);
    setSyncMode('local');
    setHasWriteAccess(false);
    setHasCalendarAccess(false);
    setIsSyncing(false);
    setHasPendingChanges(false);
    setLastSyncError(null);
    safeLocalStorage.removeItem(CALENDAR_ID_KEY);

    // Remove calendar ID from URL
    const url = new URL(window.location.href);
    if (url.searchParams.has('calendar')) {
      url.searchParams.delete('calendar');
      window.history.pushState({}, '', url.toString());
    }
  };

  const exportData = (): string => {
    const data: CalendarData = { title, courses, settings };
    return JSON.stringify(data, null, 2);
  };

  const importData = async (jsonString: string) => {
    if (!canEdit) return false;
    try {
      if (new TextEncoder().encode(jsonString).length > MAX_CALENDAR_IMPORT_BYTES) {
        setLocalError('errors.importTooLarge');
        return false;
      }
      const data = sanitizeCalendarData(JSON.parse(jsonString));
      commitEdit(() => ({
        courses: data.courses,
        title: data.title || i18n.t('calendar.defaultTitle'),
        settings: { ...defaultSettings, ...data.settings },
      }));
      setLocalError(null);
      return true;
    } catch (error) {
      console.error('Failed to import data:', error);
      setLocalError('errors.invalidJson');
      return false;
    }
  };

  const createServerCalendar = async (): Promise<string> => {
    let generation = sessionGenerationRef.current;
    if (!userId || !sessionToken) {
      throw new Error(i18n.t('toolbar.saveToServerError'));
    }

    // Auto-revoke from current calendar if switching
    const previousCalendarId = calendarId;
    if (syncMode === 'server' && previousCalendarId) {
      try {
        await calendarAPI.revokePrivilege(previousCalendarId, userId, sessionToken, userId); // Self-revoke
      } catch (error) {
        console.error('Failed to auto-revoke from previous calendar:', error);
        // Continue anyway - user wanted to create new calendar
      }
    }

    try {
      if (generation !== sessionGenerationRef.current) throw new Error(i18n.t('userPanel.accountActionCancelled'));
      const data: CalendarData = { title, courses, settings };
      const response = await calendarAPI.createCalendar(userId, sessionToken, data);
      if (generation !== sessionGenerationRef.current) throw new Error(i18n.t('userPanel.accountActionCancelled'));
      generation = ++sessionGenerationRef.current;
      if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
      resetHistory();
      setIsSyncing(false);
      setHasPendingChanges(false);
      setCalendarId(response.calendarId);
      setSyncMode('server');
      setHasWriteAccess(true);
      setHasCalendarAccess(true); // Owner has full access
      setVersion(1);
      setLastSyncError(null);
      safeLocalStorage.setItem(CALENDAR_ID_KEY, response.calendarId);
      cacheIdentityRef.current = await remoteCacheIdentity([WORKER_URL, response.calendarId, userId, sessionToken]);
      if (generation !== sessionGenerationRef.current) return response.calendarId;
      writeRemoteCache('private', cacheIdentityRef.current, { data, version: 1, updatedAt: Date.now(), hasWriteAccess: false });

      // Update URL to include calendar ID
      const url = new URL(window.location.href);
      url.searchParams.set('calendar', response.calendarId);
      window.history.pushState({}, '', url.toString());

      return response.calendarId;
    } catch (error: unknown) {
      console.error('Failed to create server calendar:', error);
      throw error;
    }
  };

  const loadServerCalendar = async (calId: string): Promise<void> => {
    const generation = sessionGenerationRef.current;
    // Auto-revoke from current calendar if switching
    const previousCalendarId = calendarId;
    if (syncMode === 'server' && previousCalendarId && previousCalendarId !== calId && userId && sessionToken) {
      try {
        await calendarAPI.revokePrivilege(previousCalendarId, userId, sessionToken, userId); // Self-revoke
      } catch (error) {
        console.error('Failed to auto-revoke from previous calendar:', error);
        // Continue anyway - user wanted to load different calendar
      }
    }

    try {
      if (generation !== sessionGenerationRef.current) return;
      const identity = userId && sessionToken ? await remoteCacheIdentity([WORKER_URL, calId, userId, sessionToken]) : null;
      if (generation !== sessionGenerationRef.current) return;
      const response = await calendarAPI.readCalendar(calId, userId || undefined, sessionToken || undefined);
      if (generation !== sessionGenerationRef.current) return;
      sessionGenerationRef.current += 1;
      if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
      installSnapshot(response.data, response.version);
      setIsSyncing(false);
      setHasWriteAccess(response.hasWriteAccess);
      setHasCalendarAccess(true); // Successfully loaded = has access
      setCalendarId(calId);
      setSyncMode('server');
      setIsOffline(false);
      setHasPendingChanges(false);
      setLastSyncError(null);
      cacheIdentityRef.current = identity;
      if (identity) writeRemoteCache('private', identity, response);
      rememberCalendar(`${window.location.origin}${window.location.pathname}?calendar=${calId}`, window.location.href, response.data.title);
      safeLocalStorage.setItem(CALENDAR_ID_KEY, calId);

      // Update URL to include calendar ID
      const url = new URL(window.location.href);
      url.searchParams.set('calendar', calId);
      window.history.pushState({}, '', url.toString());
    } catch (error: unknown) {
      console.error('Failed to load server calendar:', error);
      if (generation !== sessionGenerationRef.current) return;
      if (isRemoteUnavailable(error) && userId && sessionToken) {
        const identity = await remoteCacheIdentity([WORKER_URL, calId, userId, sessionToken]);
        if (generation !== sessionGenerationRef.current) return;
        const cached = readRemoteCache('private', identity);
        if (cached) {
          cacheIdentityRef.current = identity;
          installSnapshot(sanitizeCalendarData(cached.data), cached.version);
          setCalendarId(calId);
          setSyncMode('server');
          safeLocalStorage.setItem(CALENDAR_ID_KEY, calId);
          enterOffline();
          return;
        }
      }
      if (!isRemoteUnavailable(error) && userId && sessionToken) {
        const identity = await remoteCacheIdentity([WORKER_URL, calId, userId, sessionToken]);
        if (generation !== sessionGenerationRef.current) return;
        if (readRemoteCache('private', identity)) clearRemoteCache('private');
      }
      if (!isRemoteUnavailable(error) && calId === calendarId) {
        workOffline();
        restoreLocalData();
      }
      throw error;
    }
  };

  const grantAccess = async (targetUserId: string, level: 'owner' | 'write' | 'read'): Promise<boolean> => {
    if (!calendarId || !userId || !sessionToken) {
      throw new Error(i18n.t('errors.calendarNotFound'));
    }

    try {
      const response = await calendarAPI.grantPrivilege(calendarId, userId, sessionToken, targetUserId, level);
      return response.success;
    } catch (error: unknown) {
      console.error('Failed to grant access:', error);
      throw error;
    }
  };

  const revokeAccess = async (targetUserId: string): Promise<{ success: boolean; message?: string; shouldDestroy?: boolean }> => {
    if (!calendarId || !userId || !sessionToken) {
      throw new Error(i18n.t('errors.calendarNotFound'));
    }

    try {
      return await calendarAPI.revokePrivilege(calendarId, userId, sessionToken, targetUserId);
    } catch (error: unknown) {
      console.error('Failed to revoke access:', error);
      throw error;
    }
  };

  const listPrivileges = async (): Promise<Array<{userId: string; level: string; grantedAt: number; grantedBy: string}>> => {
    if (!calendarId || !userId || !sessionToken) {
      throw new Error(i18n.t('errors.calendarNotFound'));
    }

    try {
      const response = await calendarAPI.listPrivileges(calendarId, userId, sessionToken);
      if (response.success && response.privileges) {
        return response.privileges;
      }
      throw new Error(i18n.t('errors.loadPrivileges'));
    } catch (error: unknown) {
      console.error('Failed to list privileges:', error);
      throw error;
    }
  };

  const deleteCalendar = async (): Promise<void> => {
    if (!calendarId || !userId || !sessionToken) {
      throw new Error(i18n.t('errors.calendarNotFound'));
    }

    try {
      await calendarAPI.deleteCalendar(calendarId, userId, sessionToken);
      clearRemoteCache('private');

      // Reset to local mode after deletion
      sessionGenerationRef.current += 1;
      if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
      installSnapshot({ courses: [] }, 1);
      setCalendarId(null);
      setSyncMode('local');
      setHasWriteAccess(false);
      setHasCalendarAccess(false);
      setIsSyncing(false);
      setHasPendingChanges(false);
      setLastSyncError(null);
      safeLocalStorage.removeItem(CALENDAR_ID_KEY);

      // Remove calendar ID from URL
      const url = new URL(window.location.href);
      if (url.searchParams.has('calendar')) {
        url.searchParams.delete('calendar');
        window.history.pushState({}, '', url.toString());
      }
    } catch (error: unknown) {
      console.error('Failed to delete calendar:', error);
      throw error;
    }
  };

  const workOffline = useCallback(() => {
    sessionGenerationRef.current += 1;
    syncStateRef.current = { ...syncStateRef.current, syncMode: 'local', calendarId: null };
    if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
    if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.onmessage = null;
      wsRef.current.close();
      wsRef.current = null;
    }
    setSyncMode('local');
    setIsOffline(false);
    setHasPendingChanges(false);
    cacheIdentityRef.current = null;
    setCalendarId(null);
    setHasWriteAccess(false);
    setHasCalendarAccess(false);
    setActiveUsers([]);
    setIsSyncing(false);
    setLastSyncError(null);
    setVersion(1);
    resetHistory();
    safeLocalStorage.removeItem(CALENDAR_ID_KEY);
    const url = new URL(window.location.href);
    url.searchParams.delete('calendar');
    window.history.replaceState({}, '', url.toString());
  }, [resetHistory, setVersion]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage ||
          (event.key !== null && ![USER_ID_KEY, SESSION_TOKEN_KEY, USER_REGISTERED_KEY].includes(event.key))) return;
      const storedUserId = safeLocalStorage.getItem(USER_ID_KEY);
      const storedToken = safeLocalStorage.getItem(SESSION_TOKEN_KEY);
      const nextUserId = storedUserId && storedToken ? storedUserId : null;
      const nextToken = nextUserId ? storedToken : null;
      if (syncStateRef.current.userId === nextUserId && syncStateRef.current.sessionToken === nextToken) return;
      workOffline();
      syncStateRef.current = { syncMode: 'local', calendarId: null, userId: nextUserId, sessionToken: nextToken };
      setUserId(nextUserId);
      setSessionToken(nextToken);
      setIsRegistered(Boolean(nextUserId));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [workOffline]);

  const logout = async () => {
    clearRemoteCache('private');
    workOffline();
    setUserId(null);
    setSessionToken(null);
    setIsRegistered(false);
    syncStateRef.current = { syncMode: 'local', calendarId: null, userId: null, sessionToken: null };
    safeLocalStorage.removeItem(USER_ID_KEY);
    safeLocalStorage.removeItem(SESSION_TOKEN_KEY);
    safeLocalStorage.removeItem(USER_REGISTERED_KEY);
  };

  const registerUserSession = async (nextUserId: string, nextSessionToken: string): Promise<void> => {
    if (syncStateRef.current.syncMode === 'server') {
      throw new Error(i18n.t('userPanel.credentialsLocalOnly'));
    }
    sessionGenerationRef.current += 1;
    clearRemoteCache('private');
    syncStateRef.current = { ...syncStateRef.current, userId: nextUserId, sessionToken: nextSessionToken };
    setUserId(nextUserId);
    setSessionToken(nextSessionToken);
    setIsRegistered(true);
    safeLocalStorage.setItem(USER_ID_KEY, nextUserId);
    safeLocalStorage.setItem(SESSION_TOKEN_KEY, nextSessionToken);
    safeLocalStorage.setItem(USER_REGISTERED_KEY, 'true');
  };

  useEffect(() => {
    const offline = () => { if (isLoaded && syncStateRef.current.syncMode === 'server') enterOffline(); };
    const online = () => {
      if (isOffline && calendarId && !hasPendingChanges) void loadServerCalendar(calendarId).catch(() => setLastSyncError(i18n.t('errors.connectionLost')));
    };
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    return () => { window.removeEventListener('offline', offline); window.removeEventListener('online', online); };
    // Keep the reconnect action bound to the current account and snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, isOffline, hasPendingChanges, calendarId, userId, sessionToken, enterOffline]);

  const writable = <A extends unknown[], R,>(action: (...args: A) => Promise<R>) => (...args: A): Promise<R> =>
    isOffline ? Promise.reject(new Error(i18n.t('remoteCalendar.offline'))) : action(...args);

  return (
    <CalendarContext.Provider
      value={{
        courses,
        title,
        settings,
        darkMode,
        syncMode,
        userId,
        sessionToken,
        calendarId,
        isRegistered,
        isLoaded,
        hasWriteAccess,
        isSyncing,
        isOffline,
        lastSyncError,
        dismissSyncError: () => setLastSyncError(null),
        localError,
        dismissLocalError: () => setLocalError(null),
        version,
        addCourse: writable(addCourse),
        updateCourse: writable(updateCourse),
        deleteCourse: writable(deleteCourse),
        changeSession,
        appendSession,
        canUndo: canEdit && history.past.length > 0,
        canRedo: canEdit && history.future.length > 0,
        undo,
        redo,
        updateTitle: writable(updateTitle),
        updateSettings: writable(updateSettings),
        toggleDarkMode,
        newCalendar: writable(newCalendar),
        exportData,
        importData: writable(importData),
        createServerCalendar: writable(createServerCalendar),
        registerUserSession,
        workOffline,
        logout,
        loadServerCalendar,
        syncToServer,
        deleteCalendar: writable(deleteCalendar),
        grantAccess: writable(grantAccess),
        revokeAccess: writable(revokeAccess),
        listPrivileges,
        activeUsers,
      }}
    >
      {children}
    </CalendarContext.Provider>
  );
};

// eslint-disable-next-line react-refresh/only-export-components
export const useCalendar = () => {
  const context = useContext(CalendarContext);
  if (!context) {
    throw new Error('useCalendar must be used within CalendarProvider');
  }
  return context;
};
