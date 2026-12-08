import TextInput from './ValidatedTextInput';
import { isValidDate, focusFirstError } from '../utils/formValidation';
import { useMemo, useState, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { BookOpenIcon, CoffeeIcon, CalendarAltIcon, ClipboardCheckIcon, RedoIcon, QuestionCircleIcon } from '@patternfly/react-icons';
import { Alert, AlertActionCloseButton, AlertActionLink, AlertGroup, Modal, ModalVariant, ModalHeader, ModalBody, ModalFooter, Button, ButtonVariant, Form, FormGroup, FormSelect, FormSelectOption, ToggleGroup, ToggleGroupItem } from '@patternfly/react-core';
import { useCalendar } from '../context/CalendarContext';
import { getOrderedWeekdays, timeToMinutes, minutesToTime, calculateTimeRange, formatTime } from '../utils/timeUtils';
import type { Weekday, Course, Session, AcademicPeriod, AcademicPeriodKind } from '../types/Course';
import { consolidateSession, dateKey, formatWeekRange, resolveSessionForDate, weekStartDate, moveSessionOccurrence, pasteSessionOccurrence, type ResolvedSession } from '../utils/sessionSchedule';
import InlineAlert from './InlineAlert';
import { academicPeriodsForDate, academicWeekNumber, academicSpecialDateLabel } from '../utils/academicCalendar';
import CourseBlock from './CourseBlock';
import SessionDetailDialog from './SessionDetailDialog';
import WeekDatePicker from './WeekDatePicker';
import './WeekCalendar.css';

const periodIcons = {
  semester: BookOpenIcon,
  break: CoffeeIcon,
  holiday: CalendarAltIcon,
  exams: ClipboardCheckIcon,
  retakeExams: RedoIcon,
  other: QuestionCircleIcon,
};

interface WeekCalendarProps {
  onEditCourse: (courseId: string, sessionId?: string) => void;
  onDragCreate: (day: Weekday, startTime: string, endTime: string) => void;
  readOnly?: boolean;
  displayMode?: 'week' | 'consolidated';
  onDisplayModeChange?: (mode: 'week' | 'consolidated') => void;
}

type ContextMenuState = {
  x: number;
  y: number;
} & ({ courseId: string; session: Session } | { date: string; startTime: string });

interface SessionDetailState {
  visible: boolean;
  course: Course | null;
  session: Session | null;
}

interface PositionedSession {
  course: Course;
  session: Session;
  start: number;
  end: number;
  column: number;
  columns: number;
}

const WeekCalendar = ({ onEditCourse, onDragCreate, readOnly = false, displayMode: controlledDisplayMode, onDisplayModeChange }: WeekCalendarProps) => {
  const { t, i18n } = useTranslation();
  const { courses, settings, updateSettings, updateCourse, changeSession, appendSession, title, syncMode, calendarId, hasWriteAccess } = useCalendar();
  const canEditOccurrence = !readOnly && (syncMode !== 'server' || hasWriteAccess);
  const [occurrenceError, setOccurrenceError] = useState<string | null>(null);
  const occurrenceDrag = useRef<{ courseId: string; session: ResolvedSession; x: number; y: number; pointerId: number; copy: boolean; active: boolean } | null>(null);
  const suppressClickUntil = useRef(0);
  const suppressContextMenu = useRef(false);
  const [movePreview, setMovePreview] = useState<{ day: Weekday; startTime: string; endTime: string; copy: boolean } | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [copied, setCopied] = useState<{ courseId: string; session: Session; calendarId: string | null } | null>(null);
  const clipboard = copied && copied.calendarId === calendarId && courses.some(course => course.id === copied.courseId) ? copied : null;
  const [pasteTarget, setPasteTarget] = useState<{ date: string; startTime: string } | null>(null);
  const [sessionDetail, setSessionDetail] = useState<SessionDetailState>({
    visible: false,
    course: null,
    session: null,
  });
  const [academicDialog, setAcademicDialog] = useState<{
    periodId?: string;
    label: string;
    kind: AcademicPeriodKind;
    startDate: string;
    endDate: string;
  } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState<{ day: Weekday; y: number } | null>(null);
  const [dragEnd, setDragEnd] = useState<{ day: Weekday; y: number } | null>(null);
  const [displayedWeek, setDisplayedWeek] = useState(() => weekStartDate(new Date(), settings.weekStart));
  const [localDisplayMode, setLocalDisplayMode] = useState<'week' | 'consolidated'>('week');
  const displayMode = controlledDisplayMode ?? localDisplayMode;
  const setDisplayMode = onDisplayModeChange ?? setLocalDisplayMode;
  const consolidated = displayMode === 'consolidated';
  const [now, setNow] = useState(() => new Date());
  const [todayRequest, setTodayRequest] = useState(0);
  const centeredRequest = useRef(-1);
  useEffect(() => {
    const refresh = () => setNow(new Date());
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, []);
  const displayedSessions = useMemo(() => courses.flatMap(course => course.sessions.flatMap(session =>
    (consolidated ? consolidateSession(session) : [session]).map(session => ({ course, session }))
  )), [courses, consolidated]);
  const calendarRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);


  const orderedWeekdays = useMemo(
    () => getOrderedWeekdays(settings.weekStart),
    [settings.weekStart]
  );

  useEffect(() => {
    setDisplayedWeek((current) => weekStartDate(current, settings.weekStart));
  }, [settings.weekStart]);

  const datesByDay = useMemo(() => new Map(orderedWeekdays.map((day, index) => {
    const date = new Date(displayedWeek.getFullYear(), displayedWeek.getMonth(), displayedWeek.getDate() + index);
    return [day, date] as const;
  })), [displayedWeek, orderedWeekdays]);

  const { start: startMinutes, end: endMinutes } = useMemo(() => {
    const sessions = consolidated
      ? displayedSessions.map(({ session }) => session)
      : courses.flatMap(course => course.sessions.flatMap(session =>
        [...datesByDay.values()].flatMap(date => {
          const resolved = resolveSessionForDate(session, date);
          return resolved ? [resolved] : [];
        })
      ));
    const range = calculateTimeRange(sessions);
    if (!consolidated && [...datesByDay.values()].some(date => dateKey(date) === dateKey(now))) {
      const hour = now.getHours() * 60;
      return { start: Math.min(range.start, hour), end: Math.max(range.end, hour + 60) };
    }
    return range;
  }, [consolidated, displayedSessions, courses, datesByDay, now]);

  const visibleSemesters = (settings.academicCalendar?.periods ?? []).filter((period) =>
    period.kind === 'semester' && [...datesByDay.values()].some((date) =>
      dateKey(date) >= period.startDate && dateKey(date) <= period.endDate
    )
  );

  // Check if there are any sessions on Saturday or Sunday
  const hasWeekendSessions = useMemo(() => {
    return orderedWeekdays.some((day) => {
      if (day !== 'Saturday' && day !== 'Sunday') return false;
      if (consolidated) return displayedSessions.some(({ session }) => session.meetDay === day);
      const date = datesByDay.get(day);
      return date ? courses.some((course) => course.sessions.some((session) => resolveSessionForDate(session, date))) : false;
    });
  }, [courses, datesByDay, orderedWeekdays, consolidated, displayedSessions]);

  // Filter weekdays to hide Saturday/Sunday if no sessions
  const visibleWeekdays = useMemo(() => {
    if (settings.weekView === 'full' || hasWeekendSessions) {
      return orderedWeekdays;
    }
    return orderedWeekdays.filter(day => day !== 'Saturday' && day !== 'Sunday');
  }, [orderedWeekdays, hasWeekendSessions, settings.weekView]);

  const timeSlots = useMemo(() => {
    const slots: number[] = [];
    for (let i = startMinutes; i < endMinutes; i += 60) {
      slots.push(i);
    }
    return slots;
  }, [startMinutes, endMinutes]);

  const currentDay = !consolidated
    ? visibleWeekdays.find(day => dateKey(datesByDay.get(day)!) === dateKey(now))
    : undefined;
  const isCurrentWeek = !consolidated && [...datesByDay.values()].some(date => dateKey(date) === dateKey(now));
  const currentTimePosition = ((now.getHours() * 60 + now.getMinutes() - startMinutes) / (endMinutes - startMinutes)) * 100;

  useEffect(() => {
    if (!currentDay) {
      centeredRequest.current = -1;
      return;
    }
    if (!window.matchMedia('(max-width: 960px)').matches || centeredRequest.current === todayRequest) return;
    const frame = requestAnimationFrame(() => {
      const grid = calendarRef.current?.querySelector<HTMLElement>('.calendar-grid');
      const column = grid?.querySelector<HTMLElement>(`.day-column[data-day="${currentDay}"]`);
      if (!grid || !column) return;
      const viewport = grid.getBoundingClientRect();
      const bounds = column.getBoundingClientRect();
      grid.scrollLeft += bounds.left + bounds.width / 2 - viewport.left - grid.clientWidth / 2;
      grid.scrollTop += bounds.top + bounds.height * currentTimePosition / 100 - viewport.top - grid.clientHeight / 2;
      centeredRequest.current = todayRequest;
    });
    return () => cancelAnimationFrame(frame);
  }, [currentDay, currentTimePosition, todayRequest]);

  const sessionsByDay = useMemo(() => {
    const layouts = new Map<Weekday, PositionedSession[]>();

    visibleWeekdays.forEach((day) => {
      const date = datesByDay.get(day);
      const daySessions = displayedSessions
        .map(({ course, session }) => ({ course, session: consolidated ? (session.meetDay === day ? session : null) : date ? resolveSessionForDate(session, date) : null }))
        .filter((item): item is { course: Course; session: Session } => item.session !== null)
        .map(({ course, session }) => ({ course, session, start: timeToMinutes(session.startTime), end: timeToMinutes(session.endTime), column: 0, columns: 1 }))
        .sort((a, b) => a.start - b.start || b.end - a.end);

      const positioned: PositionedSession[] = [];
      let group: PositionedSession[] = [];
      let groupEnd = -Infinity;

      const flushGroup = () => {
        if (group.length === 0) return;

        const columnEnds: number[] = [];
        group.forEach((item) => {
          const column = columnEnds.findIndex((end) => end <= item.start);
          item.column = column === -1 ? columnEnds.length : column;
          columnEnds[item.column] = item.end;
        });

        const columns = columnEnds.length || 1;
        group.forEach((item) => {
          item.columns = columns;
          positioned.push(item);
        });

        group = [];
        groupEnd = -Infinity;
      };

      daySessions.forEach((item) => {
        if (group.length > 0 && item.start >= groupEnd) {
          flushGroup();
        }

        group.push(item);
        groupEnd = Math.max(groupEnd, item.end);
      });
      flushGroup();

      layouts.set(day, positioned);
    });

    return layouts;
  }, [displayedSessions, consolidated, datesByDay, visibleWeekdays]);

  useEffect(() => {
    const handleClickOutside = () => {
      setContextMenu(null);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setContextMenu(null);
      }
    };
    document.addEventListener('click', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('click', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, []);

  useEffect(() => {
    if (contextMenu) {
      contextMenuRef.current?.focus();
    }
  }, [contextMenu]);

  const openSessionMenu = (x: number, y: number, courseId: string, session: Session) => {
    const menuWidth = 200;
    const menuHeight = 160;
    setContextMenu({
      x: Math.min(x, window.innerWidth - menuWidth),
      y: Math.min(y, window.innerHeight - menuHeight),
      courseId,
      session,
    });
  };

  const handleContextMenu = (event: React.MouseEvent, courseId: string, session: Session) => {
    if (!canEditOccurrence) return;
    event.preventDefault();
    event.stopPropagation();
    openSessionMenu(event.clientX, event.clientY, courseId, session);
  };

  const handleSessionClick = (course: Course, session: Session) => {
    setSessionDetail({
      visible: true,
      course,
      session,
    });
  };

  const mutateOccurrence = async (courseId: string, session: ResolvedSession, target: { date: string; startTime: string }) => {
    if (!canEditOccurrence || consolidated) return;
    const course = courses.find(item => item.id === courseId);
    const original = course?.sessions.find(item => item.id === session.id);
    if (!course || !original) return;
    const changed = moveSessionOccurrence(original, session, target.date, target.startTime);
    await updateCourse(course.id, { ...course, sessions: course.sessions.map(item => item.id === original.id ? changed : item) });
    setSessionDetail({ visible: false, course: null, session: null });
    // The occurrence trigger may have disappeared; use a stable calendar control.
    requestAnimationFrame(() => calendarRef.current?.querySelector<HTMLButtonElement>('.calendar-week-controls button')?.focus());
  };

  const startOccurrenceDrag = (event: React.PointerEvent, course: Course, session: Session) => {
    const copy = event.pointerType === 'mouse' && event.button === 2;
    if (!canEditOccurrence || consolidated || (event.button !== 0 && !copy) || !('sourceDate' in session)) return;
    if (event.pointerType !== 'mouse' && !(event.target as HTMLElement).closest('.session-move-handle')) return;
    event.stopPropagation();
    const block = event.currentTarget.querySelector<HTMLButtonElement>('.course-block');
    if (copy) block?.focus({ preventScroll: true });
    block?.setPointerCapture(event.pointerId);
    occurrenceDrag.current = { courseId: course.id, session: session as ResolvedSession, x: event.clientX, y: event.clientY, pointerId: event.pointerId, copy, active: false };
    setOccurrenceError(null);
  };

  const occurrenceDragTarget = (event: React.PointerEvent) => {
    const drag = occurrenceDrag.current;
    if (!drag) return null;
    const grid = calendarRef.current?.querySelector('.calendar-time-grid')?.getBoundingClientRect();
    if (!grid || event.clientY < grid.top || event.clientY > grid.bottom) return null;
    const column = [...(calendarRef.current?.querySelectorAll<HTMLElement>('.day-column') ?? [])].find(element => {
      const rect = element.getBoundingClientRect();
      return event.clientX >= rect.left && event.clientX < rect.right;
    });
    const day = column?.dataset.day as Weekday | undefined;
    if (!day) return null;
    const duration = timeToMinutes(drag.session.endTime) - timeToMinutes(drag.session.startTime);
    const start = Math.max(startMinutes, Math.min(endMinutes - duration, timeToMinutes(drag.session.startTime) + getTimeFromY(event.clientY) - getTimeFromY(drag.y)));
    return { day, startTime: minutesToTime(start), endTime: minutesToTime(start + duration), copy: drag.copy };
  };

  const moveOccurrenceDrag = (event: React.PointerEvent) => {
    const drag = occurrenceDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!drag.active && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
    if (!drag.active) setContextMenu(null);
    drag.active = true;
    setMovePreview(occurrenceDragTarget(event));
  };

  const finishOccurrenceDrag = (event: React.PointerEvent) => {
    const drag = occurrenceDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const target = occurrenceDragTarget(event);
    occurrenceDrag.current = null;
    setMovePreview(null);
    if (drag.copy) {
      // Some browsers dispatch contextmenu on press, others on release.
      suppressContextMenu.current = true;
      if (!drag.active) {
        openSessionMenu(drag.x, drag.y, drag.courseId, drag.session);
        return;
      }
      const date = target && datesByDay.get(target.day);
      if (canEditOccurrence && !consolidated && target && date &&
          (dateKey(date) !== drag.session.occurrenceDate || target.startTime !== drag.session.startTime)) {
        pasteOccurrence(drag.courseId, drag.session, dateKey(date), target.startTime);
      }
      return;
    }
    if (!drag.active) return;
    suppressClickUntil.current = Date.now() + 400;
    const date = target && datesByDay.get(target.day);
    if (target && date) void mutateOccurrence(drag.courseId, drag.session, { date: dateKey(date), startTime: target.startTime }).catch((error: unknown) => {
      setOccurrenceError(t(`calendar.${error instanceof Error && error.message === 'moveConflict' ? 'moveConflict' : 'invalidMove'}`));
    });
  };

  const handleSessionAction = (courseId: string, session: Session, action: 'copy' | 'duplicate' | 'delete') => {
    if (!canEditOccurrence) return;
    setContextMenu(null);
    setSessionDetail({ visible: false, course: null, session: null });
    if (action === 'copy') {
      setCopied({ courseId, session, calendarId });
      requestAnimationFrame(() => {
        if (!calendarRef.current?.contains(document.activeElement)) calendarRef.current?.focus();
      });
      return;
    }
    const duplicateId = changeSession(courseId, session, action === 'duplicate' ? 'copy' : 'delete');
    if (duplicateId) onEditCourse(courseId, duplicateId);
    if (action === 'delete') requestAnimationFrame(() => calendarRef.current?.focus());
  };

  const pasteOccurrence = (courseId: string, source: Session, date: string, startTime: string) => {
    try {
      return appendSession(courseId, pasteSessionOccurrence(source, date, startTime));
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'invalidPaste') throw error;
      setOccurrenceError(t('calendar.invalidPaste'));
      return false;
    }
  };

  const pasteSession = (date: string, startTime: string) => {
    if (!canEditOccurrence || !clipboard || !pasteOccurrence(clipboard.courseId, clipboard.session, date, startTime)) return;
    setPasteTarget(null);
    setOccurrenceError(null);
    setDisplayMode('week');
    setDisplayedWeek(weekStartDate(new Date(`${date}T12:00:00`), settings.weekStart));
  };

  const openPasteDialog = (date = dateKey(displayedWeek)) => {
    if (!canEditOccurrence || !clipboard) return;
    setOccurrenceError(null);
    setPasteTarget({ date, startTime: clipboard.session.startTime });
  };

  const dismissCopiedSession = () => {
    setCopied(null);
    setContextMenu(null);
    calendarRef.current?.focus();
  };

  const handleAcademicContextMenu = (event: React.MouseEvent, date: Date, period?: AcademicPeriod) => {
    if (readOnly) return;
    event.preventDefault();
    event.stopPropagation();
    const key = dateKey(date);
    setAcademicSubmitted(false);
    setAcademicDialog({
      periodId: period?.id,
      label: period?.label ?? '',
      kind: period?.kind ?? 'other',
      startDate: period?.startDate ?? key,
      endDate: period?.endDate ?? key,
    });
  };

  const [academicSubmitted, setAcademicSubmitted] = useState(false);
  const academicErrors: Record<string, string> = {};
  if (academicDialog) {
    if (!academicDialog.label.trim()) academicErrors['period-name'] = t('validation.required');
    if (!isValidDate(academicDialog.startDate)) academicErrors['period-start'] = t('validation.date');
    if (!isValidDate(academicDialog.endDate)) academicErrors['period-end'] = t('validation.date');
    else if (isValidDate(academicDialog.startDate) && academicDialog.endDate < academicDialog.startDate) academicErrors['period-end'] = t('validation.dateOrder');
  }

  const saveAcademicPeriod = () => {
    if (!academicDialog) return;
    setAcademicSubmitted(true);
    if (Object.keys(academicErrors).length) { focusFirstError(academicErrors); return; }
    const nextCalendar = settings.academicCalendar ?? { yearLabel: '', startDate: academicDialog.startDate, endDate: academicDialog.endDate, periods: [] };
    const periods = academicDialog.periodId
      ? nextCalendar.periods.map((period) => period.id === academicDialog.periodId ? { ...period, label: academicDialog.label.trim(), kind: academicDialog.kind, startDate: academicDialog.startDate, endDate: academicDialog.endDate } : period)
      : [...nextCalendar.periods, { id: crypto.randomUUID(), label: academicDialog.label.trim(), kind: academicDialog.kind, startDate: academicDialog.startDate, endDate: academicDialog.endDate }];
    updateSettings({ academicCalendar: { ...nextCalendar, startDate: nextCalendar.startDate || academicDialog.startDate, endDate: nextCalendar.endDate || academicDialog.endDate, periods } });
    setAcademicDialog(null);
  };

  const deleteAcademicPeriod = () => {
    if (!academicDialog?.periodId || !settings.academicCalendar) return;
    updateSettings({
      academicCalendar: {
        ...settings.academicCalendar,
        periods: settings.academicCalendar.periods.filter((period) => period.id !== academicDialog.periodId),
      },
    });
    setAcademicDialog(null);
  };

  const getPositionForSession = (startTime: string, endTime: string) => {
    const startMins = timeToMinutes(startTime);
    const endMins = timeToMinutes(endTime);
    const totalMinutes = endMinutes - startMinutes;
    const topPercent = ((startMins - startMinutes) / totalMinutes) * 100;
    const heightPercent = ((endMins - startMins) / totalMinutes) * 100;
    return { top: topPercent, height: heightPercent };
  };

  const getTimeFromY = (y: number): number => {
    const rect = calendarRef.current?.getBoundingClientRect();
    if (!rect) return startMinutes;

    // Find the calendar-body element to get its bounds
    const calendarBody = calendarRef.current?.querySelector('.calendar-time-grid');
    const bodyRect = calendarBody?.getBoundingClientRect();
    if (!bodyRect) return startMinutes;

    const relativeY = y - bodyRect.top;
    const bodyHeight = bodyRect.height;
    const totalMinutes = endMinutes - startMinutes;

    // Calculate percentage and convert to minutes
    const percent = relativeY / bodyHeight;
    const minutes = Math.round((startMinutes + (percent * totalMinutes)) / 15) * 15;
    return Math.max(startMinutes, Math.min(endMinutes, minutes));
  };

  const getDayFromX = (x: number): Weekday | null => {
    const column = [...(calendarRef.current?.querySelectorAll<HTMLElement>('.day-column') ?? [])].find(element => {
      const rect = element.getBoundingClientRect();
      return x >= rect.left && x < rect.right;
    });
    return column?.dataset.day as Weekday | undefined ?? null;
  };

  const resetDragState = () => {
    setIsDragging(false);
    setDragStart(null);
    setDragEnd(null);
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    if (readOnly) return;
    if (e.button !== 0) return;
    const day = getDayFromX(e.clientX);
    if (!day) return;

    const time = getTimeFromY(e.clientY);
    setIsDragging(true);
    setDragStart({ day, y: time });
    setDragEnd({ day, y: time });
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!isDragging || !dragStart) return;
    const time = getTimeFromY(e.clientY);
    setDragEnd({ day: dragStart.day, y: time });
  };

  const handleMouseUp = () => {
    if (isDragging && dragStart && dragEnd && dragStart.day === dragEnd.day) {
      const startTime = Math.min(dragStart.y, dragEnd.y);
      const endTime = Math.max(dragStart.y, dragEnd.y);

      if (endTime - startTime >= 15) {
        onDragCreate(dragStart.day, minutesToTime(startTime), minutesToTime(endTime));
      }
    }
    resetDragState();
  };

  const renderDragPreview = () => {
    if (!isDragging || !dragStart || !dragEnd || dragStart.day !== dragEnd.day) return null;

    const startTime = Math.min(dragStart.y, dragEnd.y);
    const endTime = Math.max(dragStart.y, dragEnd.y);
    const { top, height } = getPositionForSession(minutesToTime(startTime), minutesToTime(endTime));

    return (
      <div
        className="drag-preview"
        style={{
          top: `${top}%`,
          height: `${height}%`,
        }}
      />
    );
  };

  return (
    <div className="week-calendar" ref={calendarRef} tabIndex={-1} onMouseMove={handleMouseMove} onMouseUp={handleMouseUp} onMouseLeave={resetDragState}
      onPointerDownCapture={() => {
        suppressClickUntil.current = 0;
        suppressContextMenu.current = false;
      }}
      onContextMenuCapture={(event) => {
        if (event.button === 2 && (occurrenceDrag.current?.copy || suppressContextMenu.current)) {
          event.preventDefault();
          event.stopPropagation();
          suppressContextMenu.current = false;
        }
      }}
      onPointerMove={moveOccurrenceDrag} onPointerUp={finishOccurrenceDrag}
      onPointerCancel={() => { occurrenceDrag.current = null; setMovePreview(null); }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          suppressContextMenu.current = occurrenceDrag.current?.copy ?? false;
          occurrenceDrag.current = null;
          setMovePreview(null);
        }
        const target = event.target;
        if (!event.defaultPrevented && !event.repeat && !event.altKey && !event.shiftKey &&
            (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v' && clipboard && canEditOccurrence &&
            target instanceof HTMLElement && calendarRef.current?.contains(target) &&
            !target.isContentEditable && !target.closest('input, textarea, select, [role="textbox"], [aria-modal="true"]')) {
          event.preventDefault();
          const day = target.closest<HTMLElement>('.day-column')?.dataset.day as Weekday | undefined;
          const date = day && datesByDay.get(day);
          openPasteDialog(date && !consolidated ? dateKey(date) : undefined);
        }
      }}
      onClickCapture={(event) => { if (Date.now() < suppressClickUntil.current) { event.stopPropagation(); event.preventDefault(); } }}>
      {occurrenceError && !pasteTarget && <div role="alert"><InlineAlert variant="danger" title={occurrenceError} onClose={() => setOccurrenceError(null)} /></div>}
      <h2 className="calendar-title print-only">{title}</h2>
      <div className={`calendar-week-toolbar${onDisplayModeChange && consolidated ? ' calendar-week-toolbar--compact-empty' : ''}`} aria-label={t('calendar.weekNavigation')}>
        <ToggleGroup className={`calendar-display-mode${onDisplayModeChange ? ' calendar-display-mode--desktop' : ''}`} aria-label={t('calendar.displayMode')}>
          <ToggleGroupItem text={t('calendar.weekView')} isSelected={displayMode === 'week'} onChange={() => setDisplayMode('week')} />
          <ToggleGroupItem text={t('calendar.consolidatedView')} isSelected={displayMode === 'consolidated'} onChange={() => setDisplayMode('consolidated')} />
        </ToggleGroup>
        {!consolidated && <div className="calendar-week-navigation">
        <div className="calendar-week-controls" role="group" aria-label={t('calendar.weekNavigation')}>
        <Button variant="secondary" onClick={() => setDisplayedWeek((date) => new Date(date.getFullYear(), date.getMonth(), date.getDate() - 7))} aria-label={t('calendar.previousWeek')}>←</Button>
        <Button variant="secondary" onClick={() => {
          const today = new Date();
          setNow(today);
          setDisplayedWeek(weekStartDate(today, settings.weekStart));
          setTodayRequest(request => request + 1);
        }}>{t('calendar.today')}</Button>
        <Button variant="secondary" onClick={() => setDisplayedWeek((date) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + 7))} aria-label={t('calendar.nextWeek')}>→</Button>
        </div>
        <div className="calendar-week-heading">
          <WeekDatePicker date={displayedWeek} label={formatWeekRange(displayedWeek, i18n.resolvedLanguage)} weekStart={settings.weekStart} onSelect={(date) => setDisplayedWeek(weekStartDate(date, settings.weekStart))} />
          {visibleSemesters.map((period) => (
              <button type="button" key={period.id} className="academic-period academic-period-semester" onClick={(event) => handleAcademicContextMenu(event, displayedWeek, period)} onContextMenu={(event) => handleAcademicContextMenu(event, displayedWeek, period)} title={`${t('settings.periodKinds.semester')}: ${period.label}`} disabled={readOnly}>
              <BookOpenIcon aria-hidden="true" /><span>{period.label}</span>
            </button>
          ))}
        </div>
         </div>}
       </div>
      <AlertGroup className="session-copy-toast" isToast isLiveRegion>
        {canEditOccurrence && clipboard && !pasteTarget && <Alert
          variant="success"
          variantLabel={t('notifications.success')}
          title={t('calendar.sessionCopied')}
          actionClose={<AlertActionCloseButton aria-label={t('notifications.close')} onClose={dismissCopiedSession} />}
          actionLinks={<AlertActionLink onClick={() => openPasteDialog()} aria-keyshortcuts="Control+V Meta+V">{t('calendar.pasteSession')}</AlertActionLink>}
        />}
      </AlertGroup>
      <div className="calendar-grid">
        <div className="calendar-header">
          <div className="time-label-header"></div>
          {visibleWeekdays.map(day => (
            <div key={day} className={`day-header${day === currentDay ? ' day-header--today' : ''}`} aria-current={day === currentDay ? 'date' : undefined}>
              <span>{t(`weekdays.${day.toLowerCase()}`)}</span>
              {!consolidated && <small>{datesByDay.get(day) ? new Intl.DateTimeFormat(i18n.resolvedLanguage, { month: 'short', day: 'numeric' }).format(datesByDay.get(day)!) : ''}</small>}
            </div>
          ))}
         </div>

         {!consolidated && <div className="all-day-row" aria-label={t('calendar.academicSchedule')}>
           <div className="all-day-label">
             <span>{t('calendar.allDay')}</span>
             {visibleSemesters.map((period) => (
               <span key={period.id} title={period.label}>
                 {t('calendar.academicWeek', { week: academicWeekNumber(period, displayedWeek, settings.weekStart) })}
               </span>
             ))}
           </div>
           {visibleWeekdays.map((day) => {
             const date = datesByDay.get(day);
              const periods = date ? academicPeriodsForDate(settings.academicCalendar, date).filter((period) => period.kind !== 'semester') : [];
              const special = date ? academicSpecialDateLabel(settings.academicCalendar, date) : undefined;
              return (
                 <div key={day} className="all-day-cell" onContextMenu={(event) => date && handleAcademicContextMenu(event, date)} title={readOnly ? undefined : t('calendar.addPeriod')}>
                  {periods.map((period) => {
                    const PeriodIcon = periodIcons[period.kind];
                     return <button type="button" key={period.id} className={`academic-period academic-period-${period.kind}`} onClick={(event) => date && handleAcademicContextMenu(event, date, period)} onContextMenu={(event) => date && handleAcademicContextMenu(event, date, period)} title={`${t(`settings.periodKinds.${period.kind}`)}: ${period.label}`} disabled={readOnly}><PeriodIcon aria-hidden="true" /><span>{period.label}</span></button>;
                  })}
                  {special && <span className="academic-special-date">{special}</span>}
                   {!readOnly && <button type="button" className="all-day-add" aria-label={`${t('calendar.addPeriod')} ${date ? dateKey(date) : ''}`} title={t('calendar.addPeriod')} onClick={(event) => date && handleAcademicContextMenu(event, date)} onContextMenu={(event) => date && handleAcademicContextMenu(event, date)}><span aria-hidden="true">+</span></button>}
                </div>
             );
           })}
         </div>}

         <div className="calendar-body">
          <div className="calendar-time-grid" style={{ minHeight: `${timeSlots.length * 60}px` }}>
          {isCurrentWeek && (
            <div className="current-time-guide" aria-hidden="true" style={{
              top: `${currentTimePosition}%`,
              width: '100%',
            }} />
          )}
          <div className="time-labels">
            {timeSlots.map(minutes => (
              <div key={minutes} className="time-label">
                {formatTime(minutesToTime(minutes), settings.timeFormat)}
              </div>
            ))}
          </div>

          <div className="days-grid">
            {visibleWeekdays.map(day => (
                <div
                  key={day}
                  className="day-column"
                  data-day={day}
                    onMouseDown={handleMouseDown}
                    onContextMenu={(event) => {
                      const date = datesByDay.get(day);
                      if (!canEditOccurrence || !clipboard || consolidated || !date) return;
                      event.preventDefault();
                      setContextMenu({ x: Math.max(0, Math.min(event.clientX, window.innerWidth - 200)), y: Math.min(event.clientY, window.innerHeight - 60), date: dateKey(date), startTime: minutesToTime(getTimeFromY(event.clientY)) });
                    }}
                 >
                 {!consolidated && academicPeriodsForDate(settings.academicCalendar, datesByDay.get(day)!).filter((period) => ['break', 'holiday', 'exams', 'retakeExams'].includes(period.kind)).map((period) => (
                   <span key={period.id} aria-hidden="true" className={`day-period-mask day-period-mask-${period.kind}`} />
                 ))}
                  {timeSlots.map(minutes => (
                   <div key={minutes} className="time-slot" />
                 ))}
                 {day === currentDay && (
                   <div className="current-time-indicator" style={{ top: `${currentTimePosition}%` }} aria-label={t('calendar.currentTime', { time: formatTime(minutesToTime(now.getHours() * 60 + now.getMinutes()), settings.timeFormat) })} role="img">
                     <span className="current-time-dot" />
                   </div>
                 )}

                {(sessionsByDay.get(day) || []).map(({ course, session, column, columns }) => {
                      const { top, height } = getPositionForSession(
                        session.startTime,
                        session.endTime
                      );
                      const width = 100 / columns;
                      const left = column * width;

                      return (
                        <div
                          key={JSON.stringify([course.id, session.id, session.meetDay, session.startTime, session.endTime, session.location, session.instructor])}
                          className="course-block-wrapper"
                           onPointerDown={(event) => startOccurrenceDrag(event, course, session)}
                           onKeyDown={(event) => {
                             if (!canEditOccurrence || event.repeat || event.altKey || event.shiftKey) return;
                             const modified = event.ctrlKey || event.metaKey;
                             if (modified && event.key.toLowerCase() === 'c' && !window.getSelection()?.toString()) {
                               event.preventDefault();
                               handleSessionAction(course.id, session, 'copy');
                             } else if (!modified && !consolidated && (event.key === 'Delete' || event.key === 'Backspace')) {
                               event.preventDefault();
                               handleSessionAction(course.id, session, 'delete');
                             }
                           }}
                          style={{
                            top: `${top}%`,
                            height: `${height}%`,
                            left: `calc(${left}% + 2px)`,
                            right: 'auto',
                            width: `calc(${width}% - 4px)`,
                          }}
                        >
                          <CourseBlock
                            course={course}
                            session={session}
                            onContextMenu={(event, courseId) => handleContextMenu(event, courseId, session)}
                            onClick={() => handleSessionClick(course, session)}
                            timeFormat={settings.timeFormat}
                            movable={canEditOccurrence && !consolidated}
                          />
                        </div>
                      );
                    })}

                {isDragging && dragStart?.day === day && renderDragPreview()}
                 {movePreview?.day === day && <div className="drag-preview session-move-preview" aria-hidden="true" style={{ top: `${getPositionForSession(movePreview.startTime, movePreview.endTime).top}%`, height: `${getPositionForSession(movePreview.startTime, movePreview.endTime).height}%` }}>{movePreview.copy && '+ '}{formatTime(movePreview.startTime, settings.timeFormat)} – {formatTime(movePreview.endTime, settings.timeFormat)}</div>}
              </div>
            ))}
          </div>
          </div>
        </div>
      </div>

       {canEditOccurrence && contextMenu && (
        <div
          className="context-menu"
          ref={contextMenuRef}
          role="menu"
          tabIndex={-1}
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
           {'courseId' in contextMenu ? <>
             <button role="menuitem" aria-keyshortcuts="Control+C Meta+C" onClick={() => handleSessionAction(contextMenu.courseId, contextMenu.session, 'copy')}>{t('contextMenu.copySession')}</button>
             <button role="menuitem" onClick={() => handleSessionAction(contextMenu.courseId, contextMenu.session, 'duplicate')}>{t(consolidated ? 'contextMenu.duplicateSeries' : 'contextMenu.duplicateSession')}</button>
             <button role="menuitem" onClick={() => {
               onEditCourse(contextMenu.courseId);
               setContextMenu(null);
             }}>{t('contextMenu.edit')}</button>
             <button role="menuitem" onClick={() => handleSessionAction(contextMenu.courseId, contextMenu.session, 'delete')}>{t(consolidated ? 'contextMenu.deleteSeries' : 'contextMenu.deleteSession')}</button>
           </> : clipboard && <button role="menuitem" onClick={() => {
             setContextMenu(null);
             pasteSession(contextMenu.date, contextMenu.startTime);
           }}>{t('calendar.pasteSession')}</button>}
        </div>
      )}

      {sessionDetail.visible && sessionDetail.course && sessionDetail.session && (
        <SessionDetailDialog
          course={sessionDetail.course}
          session={sessionDetail.session}
          timeFormat={settings.timeFormat}
          occurrenceDate={'occurrenceDate' in sessionDetail.session ? String(sessionDetail.session.occurrenceDate) : undefined}
           onCopy={canEditOccurrence ? () => handleSessionAction(sessionDetail.course!.id, sessionDetail.session!, 'copy') : undefined}
           onDuplicate={canEditOccurrence ? () => handleSessionAction(sessionDetail.course!.id, sessionDetail.session!, 'duplicate') : undefined}
           onDelete={canEditOccurrence ? () => handleSessionAction(sessionDetail.course!.id, sessionDetail.session!, 'delete') : undefined}
          onMoveOccurrence={canEditOccurrence && !consolidated ? (date, startTime) => mutateOccurrence(sessionDetail.course!.id, sessionDetail.session as ResolvedSession, { date, startTime }) : undefined}
          onClose={() => setSessionDetail({ visible: false, course: null, session: null })}
           onEdit={readOnly ? undefined : () => {
            if (sessionDetail.course) {
              onEditCourse(sessionDetail.course.id);
              setSessionDetail({ visible: false, course: null, session: null });
            }
          }}
         />
       )}

      {canEditOccurrence && clipboard && pasteTarget && <Modal variant={ModalVariant.small} isOpen onClose={() => { setPasteTarget(null); setOccurrenceError(null); }} aria-labelledby="paste-session-title">
        <ModalHeader title={t('calendar.pasteSession')} labelId="paste-session-title" />
        <ModalBody>
          <Form id="paste-session-form" onSubmit={(event) => { event.preventDefault(); pasteSession(pasteTarget.date, pasteTarget.startTime); }}>
            {occurrenceError && <div role="alert"><InlineAlert variant="danger" title={occurrenceError} onClose={() => setOccurrenceError(null)} /></div>}
            <FormGroup fieldId="paste-session-date" label={t('calendar.moveDate')} isRequired>
              <TextInput id="paste-session-date" type="date" isRequired value={pasteTarget.date} onChange={(_event, date) => { setPasteTarget({ ...pasteTarget, date }); setOccurrenceError(null); }} />
            </FormGroup>
            <FormGroup fieldId="paste-session-time" label={t('calendar.moveTime')} isRequired>
              <TextInput id="paste-session-time" type="time" isRequired value={pasteTarget.startTime} onChange={(_event, startTime) => { setPasteTarget({ ...pasteTarget, startTime }); setOccurrenceError(null); }} />
            </FormGroup>
          </Form>
        </ModalBody>
        <ModalFooter><Button variant="primary" type="submit" form="paste-session-form">{t('calendar.pasteSession')}</Button></ModalFooter>
      </Modal>}

       {!readOnly && academicDialog && (
        <Modal variant={ModalVariant.small} isOpen onClose={() => setAcademicDialog(null)} aria-labelledby="academic-period-dialog-title">
          <ModalHeader title={academicDialog.periodId ? t('calendar.editPeriod') : t('calendar.addPeriod')} labelId="academic-period-dialog-title" />
          <ModalBody>
            <Form noValidate id="academic-period-form" onSubmit={(event) => { event.preventDefault(); saveAcademicPeriod(); }}>
              <FormGroup fieldId="period-name" label={t('calendar.periodName')} isRequired>
                <TextInput error={academicSubmitted ? academicErrors['period-name'] : undefined} id="period-name" isRequired value={academicDialog.label} onChange={(_event, value) => setAcademicDialog((current) => current && { ...current, label: value })} />
              </FormGroup>
              <FormGroup fieldId="period-type" label={t('calendar.periodType')}>
                <FormSelect id="period-type" value={academicDialog.kind} onChange={(_event, value) => setAcademicDialog((current) => current && { ...current, kind: value as AcademicPeriodKind })}>
                  {(['semester', 'break', 'holiday', 'exams', 'retakeExams', 'other'] as AcademicPeriodKind[]).map((kind) => <FormSelectOption key={kind} value={kind} label={t(`settings.periodKinds.${kind}`)} />)}
                </FormSelect>
              </FormGroup>
              <FormGroup fieldId="period-start" label={t('calendar.startDate')} isRequired><TextInput error={academicSubmitted ? academicErrors['period-start'] : undefined} id="period-start" isRequired type="date" value={academicDialog.startDate} onChange={(_event, value) => setAcademicDialog((current) => current && { ...current, startDate: value })} /></FormGroup>
              <FormGroup fieldId="period-end" label={t('calendar.endDate')} isRequired><TextInput error={academicSubmitted ? academicErrors['period-end'] : undefined} id="period-end" isRequired type="date" min={academicDialog.startDate} value={academicDialog.endDate} onChange={(_event, value) => setAcademicDialog((current) => current && { ...current, endDate: value })} /></FormGroup>
            </Form>
          </ModalBody>
          <ModalFooter>
            <Button variant={ButtonVariant.primary} type="submit" form="academic-period-form">{t('calendar.savePeriod')}</Button>
            <Button variant={ButtonVariant.link} onClick={() => setAcademicDialog(null)}>{t('settings.cancel')}</Button>
            {academicDialog.periodId && (
              <Button variant={ButtonVariant.danger} onClick={deleteAcademicPeriod} className="academic-period-delete-button">{t('contextMenu.delete')}</Button>
            )}
          </ModalFooter>
        </Modal>
      )}
    </div>
  );
};

export default WeekCalendar;
