import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LayoutGrid,
  Play,
  Pause,
  SkipForward,
  RotateCcw,
  ArrowUp,
  ArrowDown,
  ArrowUpRight,
  ArrowDownRight,
  Bell,
  Volume2,
  VolumeX,
  Square,
  RefreshCw,
  Radio,
  Smartphone,
  Send,
  Download,
  Copy,
  Check,
  AlertCircle,
  CheckCircle2,
  X,
} from 'lucide-react';
import { SYMBOL_SPECS, type TradingSymbol } from '../lib/aoSimulator';
import {
  type CisdLevelSegment,
  type CisdTimeframe,
  type LastCisdSignalInfo,
  type M15CisdBar,
} from '../lib/cisdDetector';
import {
  CISD_TIMEFRAME_MAP,
  appendNextCisdBar,
  finalizeCisdBarAndOpenNext,
  generateInitialCisdSeries,
  planNextCisdCloseDelta,
  tickFormingCisdBar,
} from '../lib/m15CisdSimulator';
import type { SignalLogRecord } from '../lib/sheetsApi';
import type { AlertDirection } from '../lib/mql5Generator';
import {
  play10SecondSound,
  stop10SecondSound,
  unlockAudioAlert,
} from '../lib/audioAlert';
import {
  dispatchMobileSignalNotification,
  getExistingPushSubscription,
  sendTestWebPush,
  showLocalMobileNotification,
  subscribeDeviceToWebPush,
} from '../lib/webPushClient';
import t305LogoImg from '../assets/images/t305_brand_logo_1796206197205.jpg';

interface M15CisdChartViewProps {
  customPrefix: string;
  onSignalDetected: (record: SignalLogRecord) => void;
  recentSignals: SignalLogRecord[];
  onGoToSheets: () => void;
  onGoToTelegram: () => void;
  telegramSyncedReady?: boolean | null;
  isWebMode?: boolean;
  timeframe?: CisdTimeframe;
  onChangeTimeframe?: (tf: CisdTimeframe) => void;
  onOpenStatusWindow?: () => void;
  disableAlerts?: boolean;
  onGoToM15?: () => void;
  splitRole?: 'combined_top' | 'combined_middle' | 'combined_bottom';
  symbol?: TradingSymbol;
}

interface LiveM15FeedResponse {
  symbol: TradingSymbol;
  timeframe?: CisdTimeframe;
  source: string;
  feedProvider?: 'xm_bridge' | 'cfd_ws' | 'yahoo_fallback';
  brokerSymbol?: string;
  xmBridgeConnected?: boolean;
  cfdWsConnected?: boolean;
  marketState: string;
  fetchedAt: string;
  bars: M15CisdBar[];
  segments: CisdLevelSegment[];
  latestBearCisdLevel: number | null;
  latestBullCisdLevel: number | null;
  currentTrend?: 'BUY' | 'SELL' | null;
  lastSignalInfo?: LastCisdSignalInfo | null;
}

interface XmBridgeStatusSnapshot {
  connected: boolean;
  lastPushAt: string | null;
  ageSeconds: number | null;
  broker: string;
  symbol: string;
  bid: number;
  ask: number;
  cfdStream?: {
    connected: boolean;
    brokerSymbol: string;
    lastTickAt: string | null;
    lastPrice: number;
  };
}

interface AlertToastFeedback {
  id: string;
  mode: 'live' | 'sim';
  timeframe: CisdTimeframe;
  signal: 'BUY' | 'SELL';
  price: number;
  cisdLevel: number | null;
  telegramDelivered: boolean;
  telegramMissingToken: boolean;
  telegramError?: string;
  mobileDelivered: boolean;
}

function formatMt5AxisDate(timestampIso: string, _timeframe: CisdTimeframe): string {
  const dt = new Date(timestampIso);
  if (Number.isNaN(dt.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Bangkok',
  }).formatToParts(dt);
  const day = parts.find((p) => p.type === 'day')?.value || '';
  const month = parts.find((p) => p.type === 'month')?.value || '';
  const hour = parts.find((p) => p.type === 'hour')?.value || '';
  const minute = parts.find((p) => p.type === 'minute')?.value || '';
  return `${day} ${month} ${hour}:${minute}`;
}

function getXmServerOffsetSec(): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    timeZoneName: 'shortOffset',
  }).formatToParts(new Date());
  const tzStr = parts.find((p) => p.type === 'timeZoneName')?.value || 'GMT-5';
  const match = tzStr.match(/GMT([+-]\d+)/);
  const nyOffsetHrs = match ? parseInt(match[1], 10) : -5;
  return (nyOffsetHrs + 7) * 3600;
}

function formatTimeframeCountdown(timeframe: CisdTimeframe): string {
  const tfMeta = CISD_TIMEFRAME_MAP[timeframe] || CISD_TIMEFRAME_MAP.M30;
  const intervalSec = tfMeta.minutes * 60;
  const nowSec = Math.floor(Date.now() / 1000);
  const xmSec = nowSec + getXmServerOffsetSec();
  const remaining = intervalSec - (xmSec % intervalSec);
  const hh = Math.floor(remaining / 3600);
  const mm = String(Math.floor((remaining % 3600) / 60)).padStart(2, '0');
  const ss = String(remaining % 60).padStart(2, '0');
  if (hh > 0) {
    return `${String(hh).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

const globalAlertedCisdLiveBars = new Set<string>();

function markGlobalAlertedCisdBar(key: string) {
  globalAlertedCisdLiveBars.add(key);
  if (globalAlertedCisdLiveBars.size > 200) {
    const first = globalAlertedCisdLiveBars.values().next().value;
    if (first) globalAlertedCisdLiveBars.delete(first);
  }
}

export const M15CisdChartView: React.FC<M15CisdChartViewProps> = ({
  customPrefix,
  onSignalDetected,
  onGoToTelegram,
  telegramSyncedReady,
  isWebMode = false,
  timeframe: controlledTimeframe,
  onOpenStatusWindow,
  disableAlerts = false,
  onGoToM15,
  splitRole,
  symbol = 'US100',
}) => {
  const isCombinedTop = splitRole === 'combined_top';
  const isCombinedMiddle = splitRole === 'combined_middle';
  const isCombinedBottom = splitRole === 'combined_bottom';
  const isCombinedSplit = isCombinedTop || isCombinedMiddle || isCombinedBottom;
  const activeTimeframe: CisdTimeframe = controlledTimeframe ?? 'M30';
  const alertsDisabled = Boolean(disableAlerts);

  const [feedMode, setFeedMode] = useState<'live' | 'sim'>('live');
  const [directionFilter, setDirectionFilter] = useState<AlertDirection>('both');
  const [seriesState, setSeriesState] = useState(() =>
    generateInitialCisdSeries(symbol, activeTimeframe)
  );
  const [marketState, setMarketState] = useState<string>('');
  const [isLoadingLive, setIsLoadingLive] = useState(false);
  const [isLiveHydrated, setIsLiveHydrated] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [barCountdown, setBarCountdown] = useState<string>(() =>
    formatTimeframeCountdown(activeTimeframe)
  );

  const [isPlaying, setIsPlaying] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [soundSecondsLeft, setSoundSecondsLeft] = useState(0);
  const [tickFlash, setTickFlash] = useState<'up' | 'down' | null>(null);
  const [lastTickTime, setLastTickTime] = useState<string | null>(null);
  const [simTickStep, setSimTickStep] = useState(0);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [mobileNotifyReady, setMobileNotifyReady] = useState<boolean>(() =>
    typeof window !== 'undefined' &&
    'Notification' in window &&
    Notification.permission === 'granted'
  );
  const [mobileNotifyBusy, setMobileNotifyBusy] = useState(false);
  const [mobileNotifyHint, setMobileNotifyHint] = useState<string | null>(null);
  const [mobileNotifySuccess, setMobileNotifySuccess] = useState<string | null>(null);
  const [serverTfEnabled, setServerTfEnabled] = useState<boolean>(
    () => activeTimeframe === 'M30' || activeTimeframe === 'M5'
  );
  const [serverSubscribersCount, setServerSubscribersCount] = useState<number>(0);
  const [serverLastCheckedAt, setServerLastCheckedAt] = useState<string | null>(null);
  const [togglingServerMonitor, setTogglingServerMonitor] = useState<boolean>(false);
  const [feedProvider, setFeedProvider] = useState<
    'xm_bridge' | 'cfd_ws' | 'yahoo_fallback' | null
  >(null);
  const [brokerSymbolLabel, setBrokerSymbolLabel] = useState<string>('');
  const [xmBridgeStatus, setXmBridgeStatus] = useState<XmBridgeStatusSnapshot | null>(null);
  const [copiedBridgeUrl, setCopiedBridgeUrl] = useState(false);
  const [alertToast, setAlertToast] = useState<AlertToastFeedback | null>(null);

  const isFetchingLiveRef = useRef<boolean>(false);
  const liveHydratedRef = useRef<boolean>(false);
  const activeStreamKeyRef = useRef<string>(`${symbol}:${activeTimeframe}`);
  activeStreamKeyRef.current = `${symbol}:${activeTimeframe}`;
  const liveRetryTimerRef = useRef<number | null>(null);
  const feedModeRef = useRef<'live' | 'sim'>(feedMode);
  feedModeRef.current = feedMode;
  const onSignalDetectedRef = useRef(onSignalDetected);
  onSignalDetectedRef.current = onSignalDetected;

  const countdownRef = useRef<number | null>(null);
  const tickFlashTimerRef = useRef<number | null>(null);
  const chartScrollRef = useRef<HTMLDivElement | null>(null);
  const userPannedChartRef = useRef<boolean>(false);
  const expectedAutoScrollRef = useRef<number | null>(null);
  const simPlanRef = useRef<{ open: number; targetClose: number; step: number } | null>(null);
  const simStepFnRef = useRef<() => void>(() => {});
  const alertedLiveBarsRef = useRef<Set<string>>(new Set());
  const lastKnownClosedIsoRef = useRef<Record<string, string>>({});
  const prevRolloverBucketRef = useRef<number | null>(null);
  const fetchLiveCisdBarsFnRef = useRef<
    (
      sym: TradingSymbol,
      tf: CisdTimeframe,
      opts?: { updateChart?: boolean; fresh?: boolean }
    ) => Promise<void>
  >(async () => {});
  const barsRef = useRef<M15CisdBar[]>(seriesState.bars);
  barsRef.current = seriesState.bars;
  const spec = SYMBOL_SPECS[symbol];

  useEffect(() => {
    setBarCountdown(formatTimeframeCountdown(activeTimeframe));
    const tfBucketSec = (CISD_TIMEFRAME_MAP[activeTimeframe]?.minutes || 30) * 60;
    const id = window.setInterval(() => {
      setBarCountdown(formatTimeframeCountdown(activeTimeframe));
      if (feedMode === 'live') {
        const xmSec = Math.floor(Date.now() / 1000) + getXmServerOffsetSec();
        const currBucket = Math.floor(xmSec / tfBucketSec);
        const prev = prevRolloverBucketRef.current;
        prevRolloverBucketRef.current = currBucket;
        if (prev !== null && currBucket !== prev) {
          void fetchLiveCisdBarsFnRef.current(symbol, activeTimeframe, {
            updateChart: true,
            fresh: true,
          });
        }
      } else {
        prevRolloverBucketRef.current = null;
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [activeTimeframe, feedMode, symbol]);

  const stopAudioAndTimer = () => {
    stop10SecondSound();
    if (countdownRef.current !== null) {
      window.clearInterval(countdownRef.current);
      countdownRef.current = null;
    }
    setSoundSecondsLeft(0);
  };

  useEffect(() => {
    return () => {
      stopAudioAndTimer();
      if (tickFlashTimerRef.current !== null) {
        window.clearTimeout(tickFlashTimerRef.current);
      }
      if (liveRetryTimerRef.current !== null) {
        window.clearTimeout(liveRetryTimerRef.current);
      }
    };
  }, []);

  const trigger10sSound = useCallback(
    (signal: 'BUY' | 'SELL', forcePlay = false) => {
      if (!soundEnabled && !forcePlay) return;
      unlockAudioAlert();
      stopAudioAndTimer();
      setSoundSecondsLeft(10);
      countdownRef.current = window.setInterval(() => {
        setSoundSecondsLeft((prev) => {
          if (prev <= 1) {
            if (countdownRef.current !== null) {
              window.clearInterval(countdownRef.current);
              countdownRef.current = null;
            }
            return 0;
          }
          return prev - 1;
        });
      }, 1000);

      play10SecondSound(signal === 'BUY' ? 'buy' : 'sell', () => {
        if (countdownRef.current !== null) {
          window.clearInterval(countdownRef.current);
          countdownRef.current = null;
        }
        setSoundSecondsLeft(0);
      });
    },
    [soundEnabled]
  );

  useEffect(() => {
    if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
      void navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    void getExistingPushSubscription()
      .then((sub) => {
        if (
          sub ||
          (typeof window !== 'undefined' &&
            'Notification' in window &&
            Notification.permission === 'granted')
        ) {
          setMobileNotifyReady(true);
        }
      })
      .catch(() => {});
  }, []);

  const syncServerMonitorStatus = useCallback(async () => {
    try {
      const r = await fetch(`/api/monitor/status?symbol=${encodeURIComponent(symbol)}`);
      if (!r.ok) return;
      const data = await r.json();
      const tfEnabled =
        activeTimeframe === 'M1'
          ? data.m1Enabled
          : activeTimeframe === 'M5'
          ? data.m5Enabled
          : activeTimeframe === 'M15'
          ? data.m15Enabled
          : data.m30Enabled;
      if (typeof tfEnabled === 'boolean') {
        setServerTfEnabled(tfEnabled);
      }
      if (typeof data.subscribersCount === 'number') {
        setServerSubscribersCount(data.subscribersCount);
      }
      if (typeof data.lastCheckedAt === 'string') {
        setServerLastCheckedAt(data.lastCheckedAt);
      }
      const srvDir =
        activeTimeframe === 'M1'
          ? data.m1Direction
          : activeTimeframe === 'M5'
          ? data.m5Direction
          : activeTimeframe === 'M15'
          ? data.m15Direction
          : data.m30Direction;
      if (srvDir === 'both' || srvDir === 'buy_only' || srvDir === 'sell_only') {
        setDirectionFilter(srvDir);
      }
    } catch {
      // Ignore transient network errors
    }
  }, [activeTimeframe, symbol]);

  const handleToggleServerMonitor = async () => {
    const nextEnabled = !serverTfEnabled;
    setTogglingServerMonitor(true);
    try {
      const payload =
        activeTimeframe === 'M1'
          ? { m1Enabled: nextEnabled }
          : activeTimeframe === 'M5'
          ? { m5Enabled: nextEnabled }
          : activeTimeframe === 'M15'
          ? { m15Enabled: nextEnabled }
          : { m30Enabled: nextEnabled };
      const res = await fetch('/api/monitor/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        const data = await res.json();
        const updated =
          activeTimeframe === 'M1'
            ? data.m1Enabled
            : activeTimeframe === 'M5'
            ? data.m5Enabled
            : activeTimeframe === 'M15'
            ? data.m15Enabled
            : data.m30Enabled;
        setServerTfEnabled(Boolean(updated));
        if (typeof data.lastCheckedAt === 'string') {
          setServerLastCheckedAt(data.lastCheckedAt);
        }
      }
    } catch {
      // Ignore transient failure
    } finally {
      setTogglingServerMonitor(false);
    }
  };

  const handleEnableMobileNotify = async () => {
    unlockAudioAlert();
    setMobileNotifyBusy(true);
    setMobileNotifyHint(null);
    setMobileNotifySuccess(null);
    try {
      if (!serverTfEnabled) {
        const enablePayload =
          activeTimeframe === 'M1'
            ? { m1Enabled: true }
            : activeTimeframe === 'M5'
            ? { m5Enabled: true }
            : activeTimeframe === 'M15'
            ? { m15Enabled: true }
            : { m30Enabled: true };
        await fetch('/api/monitor/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(enablePayload),
        }).catch(() => {});
        setServerTfEnabled(true);
      }

      const sub = await subscribeDeviceToWebPush();
      setMobileNotifyReady(true);

      let pushedViaServer = false;
      try {
        await sendTestWebPush(sub.endpoint);
        pushedViaServer = true;
      } catch {
        pushedViaServer = false;
      }

      if (!pushedViaServer) {
        await showLocalMobileNotification({
          title: `เปิดแจ้งเตือน ${symbol} ${activeTimeframe} สำเร็จ`,
          body: `เซิร์ฟเวอร์เฝ้ากราฟ ${symbol} ${activeTimeframe} CISD อัตโนมัติพร้อมแจ้งเตือนเข้ามือถือเครื่องนี้แล้ว`,
          tag: `cisd-mobile-ready-${Date.now()}`,
          url: `/?tab=${activeTimeframe.toLowerCase()}&symbol=${encodeURIComponent(symbol)}`,
        });
      }

      setMobileNotifySuccess(
        `เปิดแจ้งเตือนเข้ามือถือและทดสอบส่งข้อความสำเร็จแล้ว พร้อมรับสัญญาณ ${symbol} ${activeTimeframe} CISD อัตโนมัติ`
      );
      void syncServerMonitorStatus();
    } catch (err: any) {
      if (
        typeof window !== 'undefined' &&
        'Notification' in window &&
        Notification.permission === 'granted'
      ) {
        setMobileNotifyReady(true);
        const shown = await showLocalMobileNotification({
          title: `เปิดแจ้งเตือน ${symbol} ${activeTimeframe} สำเร็จ`,
          body: `เซิร์ฟเวอร์เฝ้ากราฟ ${symbol} ${activeTimeframe} CISD อัตโนมัติพร้อมแจ้งเตือนเข้ามือถือเครื่องนี้แล้ว`,
          tag: `cisd-mobile-ready-${Date.now()}`,
          url: `/?tab=${activeTimeframe.toLowerCase()}&symbol=${encodeURIComponent(symbol)}`,
        });
        if (shown) {
          setMobileNotifySuccess('ส่งแจ้งเตือนทดสอบเข้าอุปกรณ์นี้สำเร็จแล้ว');
        }
      } else {
        const insideIframe =
          typeof window !== 'undefined' && window.self !== window.top;
        setMobileNotifyHint(
          insideIframe
            ? 'หน้าเว็บกำลังเปิดอยู่ในกรอบพรีวิว (Chrome บล็อก Popup แจ้งเตือนในกรอบ) กรุณากด "เปิดเต็มจอในแท็บใหม่" ด้านล่าง แล้วกดปุ่มรับแจ้งเตือนอีกครั้ง'
            : err?.message ||
                'เบราว์เซอร์นี้ยังไม่อนุญาตแจ้งเตือน (แนะนำกดอนุญาต Notification หรือรับแจ้งเตือนผ่าน Telegram)'
        );
      }
    } finally {
      setMobileNotifyBusy(false);
    }
  };

  const handleTestSound = () => {
    unlockAudioAlert();
    setSoundEnabled(true);
    trigger10sSound('SELL', true);
  };

  const emitCisdAlert = useCallback(
    (
      sym: TradingSymbol,
      tf: CisdTimeframe,
      signal: 'BUY' | 'SELL',
      cisdLevel: number | null,
      closePrice: number,
      timeLabel: string,
      timestampIso: string,
      sourceTag: string,
      mode: 'live' | 'sim'
    ) => {
      if (alertsDisabled) return;
      const symSpec = SYMBOL_SPECS[sym];
      const timeStr = new Date(timestampIso).toLocaleString('th-TH', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
      const conditionText =
        signal === 'SELL' ? 'ราคาปิดต่ำกว่าระดับ CISD' : 'ราคาปิดเหนือระดับ CISD';

      trigger10sSound(signal);

      const toastId = `${mode}-${tf}-${timestampIso}-${Date.now()}`;
      setAlertToast({
        id: toastId,
        mode,
        timeframe: tf,
        signal,
        price: closePrice,
        cisdLevel,
        telegramDelivered: false,
        telegramMissingToken: false,
        mobileDelivered: false,
      });

      void dispatchMobileSignalNotification({
        symbol: sym,
        timeframe: tf,
        strategy: 'CISD',
        signal,
        aoPrev: 0,
        aoCurr: 0,
        price: closePrice,
        cisdLevel,
        mode,
        timestampIso,
        prefix: customPrefix,
      }).then((result) => {
        setAlertToast((prev) =>
          prev && prev.id === toastId
            ? {
                ...prev,
                telegramDelivered: result.deliveredToTelegram,
                telegramMissingToken: Boolean(result.telegramMissingToken),
                telegramError: result.telegramError,
                mobileDelivered:
                  result.deliveredWebPushCount > 0 || result.localNotificationShown,
              }
            : prev
        );
      });

      onSignalDetectedRef.current({
        id: `${tf}-${sym}-${timestampIso}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: timeStr,
        symbol: sym,
        timeframe: tf,
        signal,
        aoPrev: cisdLevel ?? closePrice,
        aoCurr: closePrice,
        price: closePrice,
        pushStatus: sourceTag,
        note:
          cisdLevel !== null
            ? `${conditionText} (${cisdLevel.toFixed(symSpec.digits)})`
            : conditionText,
        syncedToSheet: false,
      });
    },
    [alertsDisabled, customPrefix, trigger10sSound]
  );

  useEffect(() => {
    if (alertsDisabled) return;
    void syncServerMonitorStatus();
    const id = window.setInterval(() => {
      void syncServerMonitorStatus();
    }, 10000);
    return () => window.clearInterval(id);
  }, [alertsDisabled, syncServerMonitorStatus]);

  const fetchLiveCisdBars = useCallback(
    async (
      targetSymbol: TradingSymbol,
      targetTf: CisdTimeframe,
      options?: { updateChart?: boolean; fresh?: boolean; showSpinner?: boolean }
    ) => {
      const reqKey = `${targetSymbol}:${targetTf}`;
      if (isFetchingLiveRef.current && !options?.fresh) return;
      isFetchingLiveRef.current = true;
      const updateChart = options?.updateChart ?? true;
      const freshParam = options?.fresh ? '&fresh=1' : '';
      const showSpinner = options?.showSpinner ?? false;
      if (updateChart && (showSpinner || !liveHydratedRef.current || barsRef.current.length === 0)) {
        setIsLoadingLive(true);
      }
      if (updateChart) {
        setLiveError(null);
      }
      try {
        const res = await fetch(
          `/api/market/cisd?symbol=${encodeURIComponent(targetSymbol)}&tf=${encodeURIComponent(
            targetTf
          )}${freshParam}`
        );
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          throw new Error(errBody.error || `ดึงข้อมูลกราฟจริง ${targetTf} ไม่สำเร็จ`);
        }
        const data = (await res.json()) as LiveM15FeedResponse;
        if (!Array.isArray(data.bars) || data.bars.length === 0) {
          throw new Error(`ยังไม่มีข้อมูลแท่งเทียน ${targetSymbol} ${targetTf}`);
        }
        const stillCurrent =
          activeStreamKeyRef.current === reqKey && feedModeRef.current === 'live';
        if (updateChart && stillCurrent) {
          if (liveRetryTimerRef.current !== null) {
            window.clearTimeout(liveRetryTimerRef.current);
            liveRetryTimerRef.current = null;
          }
          liveHydratedRef.current = true;
          setIsLiveHydrated(true);
          setSeriesState({
            bars: data.bars,
            segments: data.segments,
            latestBearCisdLevel: data.latestBearCisdLevel,
            latestBullCisdLevel: data.latestBullCisdLevel,
            currentTrend: data.currentTrend ?? null,
            lastSignalInfo: data.lastSignalInfo ?? null,
          });
          setMarketState(data.marketState);
          if (data.feedProvider) setFeedProvider(data.feedProvider);
          if (data.brokerSymbol) setBrokerSymbolLabel(data.brokerSymbol);
        }

        // Closed bar is ALWAYS bars[length - 2]; also inspect [length - 3] if a 2s rollover jumped quickly
        if (!alertsDisabled && serverTfEnabled) {
          const latestClosedBar = data.bars[data.bars.length - 2];
          const priorClosedBar = data.bars[data.bars.length - 3];
          if (latestClosedBar) {
            const closedKey = `${targetSymbol}:${targetTf}`;
            const prevClosedIso = lastKnownClosedIsoRef.current[closedKey];
            lastKnownClosedIsoRef.current[closedKey] = latestClosedBar.timestampIso;
            const isInitialSync = prevClosedIso === undefined;
            const isJustClosed =
              !isInitialSync && prevClosedIso !== latestClosedBar.timestampIso;
            const tfMinutes = CISD_TIMEFRAME_MAP[targetTf]?.minutes || 30;
            const candidates = isJustClosed
              ? [priorClosedBar, latestClosedBar]
              : [latestClosedBar];

            for (const closedBar of candidates) {
              if (!closedBar || !closedBar.cisdSignal) continue;
              const barCloseMs =
                new Date(closedBar.timestampIso).getTime() + tfMinutes * 60000;
              const closeAgeMinutes = (Date.now() - barCloseMs) / 60000;
              const withinTimingWindow = isJustClosed
                ? closeAgeMinutes <= tfMinutes * 2
                : closeAgeMinutes >= -0.5 && closeAgeMinutes <= 1.5;

              if (withinTimingWindow) {
                const key = `${targetTf}-${targetSymbol}-${closedBar.timestampIso}-${closedBar.cisdSignal}`;
                const shouldNotify =
                  directionFilter === 'both' ||
                  (directionFilter === 'buy_only' && closedBar.cisdSignal === 'BUY') ||
                  (directionFilter === 'sell_only' && closedBar.cisdSignal === 'SELL');

                if (
                  shouldNotify &&
                  !alertedLiveBarsRef.current.has(key) &&
                  !globalAlertedCisdLiveBars.has(key)
                ) {
                  alertedLiveBarsRef.current.add(key);
                  markGlobalAlertedCisdBar(key);
                  emitCisdAlert(
                    targetSymbol,
                    targetTf,
                    closedBar.cisdSignal,
                    closedBar.cisdLevel,
                    closedBar.close,
                    closedBar.timeLabel,
                    closedBar.timestampIso,
                    `Live ${targetTf} CISD`,
                    'live'
                  );
                }
              }
            }
          }
        }
      } catch (err: any) {
        const stillCurrent =
          activeStreamKeyRef.current === reqKey && feedModeRef.current === 'live';
        if (updateChart && stillCurrent) {
          setLiveError(err?.message || `เชื่อมต่อฟีดกราฟจริง ${targetTf} ไม่สำเร็จ`);
          if (!liveHydratedRef.current && liveRetryTimerRef.current === null) {
            liveRetryTimerRef.current = window.setTimeout(() => {
              liveRetryTimerRef.current = null;
              if (activeStreamKeyRef.current === reqKey && feedModeRef.current === 'live') {
                void fetchLiveCisdBarsFnRef.current(targetSymbol, targetTf, {
                  updateChart: true,
                  fresh: true,
                });
              }
            }, 700);
          }
        }
      } finally {
        isFetchingLiveRef.current = false;
        if (updateChart && activeStreamKeyRef.current === reqKey) {
          setIsLoadingLive(false);
        }
      }
    },
    [alertsDisabled, directionFilter, emitCisdAlert, serverTfEnabled]
  );

  fetchLiveCisdBarsFnRef.current = fetchLiveCisdBars;

  const fetchLiveTick = useCallback(async (targetSymbol: TradingSymbol) => {
    try {
      const res = await fetch(
        `/api/market/tick?symbol=${encodeURIComponent(targetSymbol)}`
      );
      if (!res.ok) return;
      const tick = (await res.json()) as {
        symbol: TradingSymbol;
        price: number;
        feedProvider?: 'xm_bridge' | 'cfd_ws' | 'yahoo_fallback';
        marketState: string;
        fetchedAt: string;
      };
      if (!Number.isFinite(tick.price) || tick.price <= 0) return;
      if (
        feedModeRef.current !== 'live' ||
        !activeStreamKeyRef.current.startsWith(`${targetSymbol}:`) ||
        !liveHydratedRef.current
      ) {
        return;
      }

      setMarketState(tick.marketState);
      if (tick.feedProvider) setFeedProvider(tick.feedProvider);
      setLastTickTime(
        new Date(tick.fetchedAt).toLocaleTimeString('th-TH', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        })
      );

      let priceOutOfRange = false;
      setSeriesState((prev) => {
        if (!liveHydratedRef.current || prev.bars.length === 0) return prev;
        const lastIdx = prev.bars.length - 1;
        const lastBar = prev.bars[lastIdx];
        if (Math.abs(tick.price - lastBar.close) / Math.max(1, lastBar.close) > 0.35) {
          priceOutOfRange = true;
          return prev;
        }
        if (tick.price !== lastBar.close) {
          setTickFlash(tick.price > lastBar.close ? 'up' : 'down');
          if (tickFlashTimerRef.current !== null) {
            window.clearTimeout(tickFlashTimerRef.current);
          }
          tickFlashTimerRef.current = window.setTimeout(() => {
            setTickFlash(null);
          }, 700);
        }
        const updatedLast: M15CisdBar = {
          ...lastBar,
          close: tick.price,
          high: Math.max(lastBar.high, tick.price),
          low: Math.min(lastBar.low, tick.price),
        };
        const nextBars = [...prev.bars.slice(0, lastIdx), updatedLast];
        return {
          ...prev,
          bars: nextBars,
        };
      });
      if (priceOutOfRange) {
        const [, tf] = activeStreamKeyRef.current.split(':') as [TradingSymbol, CisdTimeframe];
        if (tf) {
          void fetchLiveCisdBarsFnRef.current(targetSymbol, tf, {
            updateChart: true,
            fresh: true,
          });
        }
      }
    } catch {
      // Transient tick error; bar polling keeps state consistent
    }
  }, []);

  const fetchBridgeStatus = useCallback(async () => {
    try {
      const res = await fetch(`/api/mt5/bridge-status?symbol=${encodeURIComponent(symbol)}`);
      if (!res.ok) return;
      const status = (await res.json()) as XmBridgeStatusSnapshot;
      setXmBridgeStatus(status);
    } catch {
      // Ignore transient bridge status errors
    }
  }, [symbol]);

  useEffect(() => {
    void fetchBridgeStatus();
    const bridgeId = window.setInterval(() => {
      void fetchBridgeStatus();
    }, 4000);
    return () => window.clearInterval(bridgeId);
  }, [fetchBridgeStatus]);

  useEffect(() => {
    if (feedMode !== 'live') return;
    const pollCisd = (showSpinner = false) => {
      void fetchLiveCisdBars(symbol, activeTimeframe, {
        updateChart: true,
        showSpinner,
      });
    };
    pollCisd(true);
    const barPollId = window.setInterval(() => {
      pollCisd(false);
    }, 2000);
    const tickPollId = window.setInterval(() => {
      void fetchLiveTick(symbol);
    }, 2000);
    return () => {
      window.clearInterval(barPollId);
      window.clearInterval(tickPollId);
    };
  }, [feedMode, symbol, activeTimeframe, fetchLiveCisdBars, fetchLiveTick]);

  const handleChangeFeedMode = (nextMode: 'live' | 'sim') => {
    setIsPlaying(false);
    setFeedMode(nextMode);
    feedModeRef.current = nextMode;
    setHoveredIdx(null);
    setLiveError(null);
    simPlanRef.current = null;
    setSimTickStep(0);
    if (liveRetryTimerRef.current !== null) {
      window.clearTimeout(liveRetryTimerRef.current);
      liveRetryTimerRef.current = null;
    }
    if (nextMode === 'sim') {
      liveHydratedRef.current = false;
      setIsLiveHydrated(false);
      setSeriesState(generateInitialCisdSeries(symbol, activeTimeframe));
      setMarketState('');
    } else {
      liveHydratedRef.current = false;
      setIsLiveHydrated(false);
      isFetchingLiveRef.current = false;
    }
  };

  const handleDirectionChange = async (nextDir: AlertDirection) => {
    setDirectionFilter(nextDir);
    try {
      const payload =
        activeTimeframe === 'M1'
          ? { m1Direction: nextDir }
          : activeTimeframe === 'M5'
          ? { m5Direction: nextDir }
          : activeTimeframe === 'M15'
          ? { m15Direction: nextDir }
          : { m30Direction: nextDir };
      await fetch('/api/monitor/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch {
      // Non-blocking sync
    }
  };

  const triggerTickFlash = useCallback((prevClose: number, nextClose: number) => {
    if (nextClose === prevClose) return;
    setTickFlash(nextClose > prevClose ? 'up' : 'down');
    if (tickFlashTimerRef.current !== null) {
      window.clearTimeout(tickFlashTimerRef.current);
    }
    tickFlashTimerRef.current = window.setTimeout(() => {
      setTickFlash(null);
    }, 550);
  }, []);

  const notifyIfClosedBarTriggered = useCallback(
    (closedBar: M15CisdBar | undefined, sourceTag: string) => {
      if (!closedBar || !closedBar.cisdSignal) return;
      const shouldNotify =
        directionFilter === 'both' ||
        (directionFilter === 'buy_only' && closedBar.cisdSignal === 'BUY') ||
        (directionFilter === 'sell_only' && closedBar.cisdSignal === 'SELL');

      if (shouldNotify) {
        emitCisdAlert(
          symbol,
          activeTimeframe,
          closedBar.cisdSignal,
          closedBar.cisdLevel,
          closedBar.close,
          closedBar.timeLabel,
          closedBar.timestampIso,
          sourceTag,
          'sim'
        );
      }
    },
    [activeTimeframe, directionFilter, emitCisdAlert, symbol]
  );

  const advanceBar = (forceSignal?: 'BUY' | 'SELL') => {
    simPlanRef.current = null;
    setSimTickStep(0);
    const prevLast = barsRef.current[barsRef.current.length - 1];
    const nextResult = appendNextCisdBar(
      barsRef.current,
      symbol,
      forceSignal,
      activeTimeframe
    );
    barsRef.current = nextResult.bars;
    setSeriesState(nextResult);

    // Closed bar is ALWAYS bars[length - 2]; bars[length - 1] is the newly opened forming candle
    const latestClosed = nextResult.bars[nextResult.bars.length - 2];
    if (prevLast && latestClosed) {
      triggerTickFlash(prevLast.close, latestClosed.close);
    }
    notifyIfClosedBarTriggered(latestClosed, `Sim ${activeTimeframe} CISD`);
  };

  const stepSimTick = () => {
    const currentBars = barsRef.current;
    if (currentBars.length === 0) return;
    const openBar = currentBars[currentBars.length - 1];

    if (!simPlanRef.current) {
      const delta = planNextCisdCloseDelta(
        openBar.timestampIso,
        symbol,
        activeTimeframe
      );
      simPlanRef.current = {
        open: openBar.open,
        targetClose: openBar.open + delta,
        step: 1,
      };
    }

    const plan = simPlanRef.current;
    const delta = plan.targetClose - plan.open;

    if (plan.step < 4) {
      // Intrabar ticks (1..3): candle moves visibly, may pierce CISD while unclosed, NEVER alerts yet!
      const fraction = plan.step === 1 ? 0.36 : plan.step === 2 ? 1.12 : 0.88;
      const intrabarPrice = plan.open + delta * fraction;
      triggerTickFlash(openBar.close, intrabarPrice);
      const tickedResult = tickFormingCisdBar(currentBars, intrabarPrice, symbol, activeTimeframe);
      barsRef.current = tickedResult.bars;
      setSeriesState(tickedResult);
      setSimTickStep(plan.step);
      plan.step += 1;
      return;
    }

    // Tick 4 (Close Candle): lock final close, open next forming candle, and check ONLY the newly closed bar
    triggerTickFlash(openBar.close, plan.targetClose);
    const closedResult = finalizeCisdBarAndOpenNext(
      currentBars,
      plan.targetClose,
      symbol,
      activeTimeframe
    );
    barsRef.current = closedResult.bars;
    setSeriesState(closedResult);
    simPlanRef.current = null;
    setSimTickStep(0);

    const newlyClosedBar = closedResult.bars[closedResult.bars.length - 2];
    notifyIfClosedBarTriggered(newlyClosedBar, `Sim ${activeTimeframe} CISD`);
  };

  simStepFnRef.current = stepSimTick;

  useEffect(() => {
    if (feedMode !== 'sim' || !isPlaying) return;
    const timer = window.setInterval(() => {
      simStepFnRef.current();
    }, 280);
    return () => window.clearInterval(timer);
  }, [feedMode, isPlaying]);

  // Show last 72 M30 candles with generous right-side chart shift whitespace
  const visibleSliceCount = 72;
  const visibleStartIdx = Math.max(0, seriesState.bars.length - visibleSliceCount);
  const visibleBars = useMemo(
    () => seriesState.bars.slice(visibleStartIdx),
    [seriesState.bars, visibleStartIdx]
  );

  const visibleSegments = useMemo(() => {
    // Last bar (length - 1) is ALWAYS the open forming candle; never lock bold CISD line until closed!
    const lastClosedGlobalIdx = seriesState.bars.length - 2;

    return seriesState.segments
      .filter((seg) => {
        if (seg.triggeredIndex === null || seg.triggeredDirection === null) return false;
        if (seg.triggeredIndex > lastClosedGlobalIdx) return false;
        if (seg.triggeredIndex < visibleStartIdx) return false;
        if (directionFilter === 'sell_only' && seg.triggeredDirection !== 'SELL') return false;
        if (directionFilter === 'buy_only' && seg.triggeredDirection !== 'BUY') return false;
        return true;
      })
      .slice(-6)
      .map((seg) => ({
        ...seg,
        visStart: Math.max(0, seg.originIndex - visibleStartIdx),
        visTrigger: Math.min(
          visibleBars.length - 1,
          (seg.triggeredIndex ?? seg.endIndex) - visibleStartIdx
        ),
      }));
  }, [
    seriesState.segments,
    seriesState.bars.length,
    visibleStartIdx,
    visibleBars.length,
    directionFilter,
  ]);

  const openFormingBar = seriesState.bars[seriesState.bars.length - 1];
  const intrabarTestingDir: 'BUY' | 'SELL' | null =
    directionFilter !== 'buy_only' &&
    openFormingBar?.activeBearCisdLevel !== null &&
    openFormingBar?.activeBearCisdLevel !== undefined &&
    openFormingBar.close < openFormingBar.activeBearCisdLevel
      ? 'SELL'
      : directionFilter !== 'sell_only' &&
        openFormingBar?.activeBullCisdLevel !== null &&
        openFormingBar?.activeBullCisdLevel !== undefined &&
        openFormingBar.close > openFormingBar.activeBullCisdLevel
      ? 'BUY'
      : null;

  const activeWatchSegments = useMemo(() => {
    const out: Array<{
      id: string;
      direction: 'BUY' | 'SELL';
      level: number;
      visStart: number;
      visEnd: number;
      isTesting: boolean;
    }> = [];

    if (seriesState.latestBearCisdLevel !== null && directionFilter !== 'buy_only') {
      const seg = [...seriesState.segments]
        .reverse()
        .find(
          (s) =>
            s.kind === 'bearish_break' &&
            s.triggeredIndex === null &&
            s.level === seriesState.latestBearCisdLevel
        );
      out.push({
        id: seg?.id || `watch-bear-${seriesState.latestBearCisdLevel}`,
        direction: 'SELL',
        level: seriesState.latestBearCisdLevel,
        visStart: seg ? Math.max(0, seg.originIndex - visibleStartIdx) : Math.max(0, visibleBars.length - 8),
        visEnd: Math.max(0, visibleBars.length - 1),
        isTesting: intrabarTestingDir === 'SELL',
      });
    }

    if (seriesState.latestBullCisdLevel !== null && directionFilter !== 'sell_only') {
      const seg = [...seriesState.segments]
        .reverse()
        .find(
          (s) =>
            s.kind === 'bullish_break' &&
            s.triggeredIndex === null &&
            s.level === seriesState.latestBullCisdLevel
        );
      out.push({
        id: seg?.id || `watch-bull-${seriesState.latestBullCisdLevel}`,
        direction: 'BUY',
        level: seriesState.latestBullCisdLevel,
        visStart: seg ? Math.max(0, seg.originIndex - visibleStartIdx) : Math.max(0, visibleBars.length - 8),
        visEnd: Math.max(0, visibleBars.length - 1),
        isTesting: intrabarTestingDir === 'BUY',
      });
    }

    return out;
  }, [
    seriesState.latestBearCisdLevel,
    seriesState.latestBullCisdLevel,
    seriesState.segments,
    directionFilter,
    visibleStartIdx,
    visibleBars.length,
    intrabarTestingDir,
  ]);

  const currentLegDirection: 'BUY' | 'SELL' | null = useMemo(() => {
    if (seriesState.currentTrend === 'BUY' || seriesState.currentTrend === 'SELL') {
      return seriesState.currentTrend;
    }
    const lastTriggered = [...seriesState.segments]
      .reverse()
      .find((s) => s.triggeredDirection === 'BUY' || s.triggeredDirection === 'SELL');
    if (lastTriggered?.triggeredDirection) {
      return lastTriggered.triggeredDirection;
    }
    const closedBar =
      seriesState.bars[seriesState.bars.length - 2] ??
      seriesState.bars[seriesState.bars.length - 1];
    if (!closedBar) return null;
    return closedBar.close >= closedBar.open ? 'BUY' : 'SELL';
  }, [seriesState.currentTrend, seriesState.segments, seriesState.bars]);

  const chartMetrics = useMemo(() => {
    const highs = visibleBars.map((b) => b.high);
    const lows = visibleBars.map((b) => b.low);
    for (const seg of visibleSegments) {
      highs.push(seg.level);
      lows.push(seg.level);
    }
    for (const watch of activeWatchSegments) {
      highs.push(watch.level);
      lows.push(watch.level);
    }
    const maxPrice = Math.max(...highs);
    const minPrice = Math.min(...lows);
    const span = maxPrice - minPrice || spec.stepSize;
    return {
      priceTop: maxPrice + span * 0.14,
      priceBottom: minPrice - span * 0.14,
    };
  }, [visibleBars, visibleSegments, activeWatchSegments, spec.stepSize]);

  const activeBar =
    hoveredIdx !== null && visibleBars[hoveredIdx]
      ? visibleBars[hoveredIdx]
      : visibleBars[visibleBars.length - 1];

  const latestClosedBar = visibleBars[visibleBars.length - 1];

  const detectedInVisible = visibleBars.filter((b, idx) => {
    if (idx === visibleBars.length - 1) return false;
    if (!b.cisdSignal) return false;
    if (directionFilter === 'sell_only') return b.cisdSignal === 'SELL';
    if (directionFilter === 'buy_only') return b.cisdSignal === 'BUY';
    return true;
  }).length;

  // Geometry matching MT5 Black Terminal Layout (single clean candlestick pane)
  const svgW = 860;
  const priceH = isCombinedSplit ? 275 : 420;
  const xAxisY = priceH;
  const totalH = xAxisY + 26;

  const padL = 8;
  const padR = isWebMode ? 8 : 96;
  const plotLeft = padL;
  const plotRight = svgW - padR;
  const totalPlotW = plotRight - plotLeft;

  const activeCandlesW = totalPlotW * 0.7;
  const slotW = activeCandlesW / Math.max(1, visibleBars.length);
  const candleW = Math.max(3.0, Math.min(5.4, slotW * 0.6));

  useEffect(() => {
    userPannedChartRef.current = false;
  }, [activeTimeframe, feedMode, symbol]);

  useEffect(() => {
    setHoveredIdx(null);
    setLiveError(null);
    simPlanRef.current = null;
    setSimTickStep(0);
    setFeedProvider(null);
    setBrokerSymbolLabel('');
    liveHydratedRef.current = false;
    setIsLiveHydrated(false);
    isFetchingLiveRef.current = false;
    if (liveRetryTimerRef.current !== null) {
      window.clearTimeout(liveRetryTimerRef.current);
      liveRetryTimerRef.current = null;
    }
    setSeriesState(generateInitialCisdSeries(symbol, activeTimeframe));
  }, [symbol, activeTimeframe]);

  useEffect(() => {
    const container = chartScrollRef.current;
    if (!container || userPannedChartRef.current || visibleBars.length === 0) return;

    const rafId = window.requestAnimationFrame(() => {
      const el = chartScrollRef.current;
      if (!el || userPannedChartRef.current) return;
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
      if (maxScroll <= 0) {
        expectedAutoScrollRef.current = null;
        return;
      }
      const latestCandleSvgX =
        plotLeft + 6 + Math.max(0, visibleBars.length - 1) * slotW + slotW / 2;
      const latestCandlePx = (latestCandleSvgX / svgW) * el.scrollWidth;
      const targetScroll = Math.max(
        0,
        Math.min(maxScroll, Math.round(latestCandlePx - el.clientWidth * 0.65))
      );
      expectedAutoScrollRef.current = targetScroll;
      el.scrollLeft = targetScroll;
    });

    return () => window.cancelAnimationFrame(rafId);
  }, [symbol, activeTimeframe, feedMode, isWebMode, isLiveHydrated, visibleBars.length, plotLeft, slotW, svgW]);

  const priceToY = (p: number) => {
    const ratio =
      (chartMetrics.priceTop - p) / (chartMetrics.priceTop - chartMetrics.priceBottom);
    return 18 + ratio * (priceH - 34);
  };

  const latestCloseY = priceToY(latestClosedBar.close);
  const priceTickRatios = [0.06, 0.21, 0.36, 0.51, 0.66, 0.81, 0.94];

  return (
    <section
      className={
        isCombinedTop || isCombinedMiddle ? 'space-y-0' : isCombinedBottom ? 'space-y-4' : 'space-y-6'
      }
    >
      {/* Compact Visual Brand Card (Studio/Preview mode only; hidden on deployed live web and middle/bottom split panes) */}
      {!isWebMode && !isCombinedMiddle && !isCombinedBottom && (
        <div className="mb-4 rounded-2xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] text-slate-900 dark:text-slate-100 shadow-xs">
          <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6 sm:py-4">
            <div className="flex items-center gap-3.5">
              <img
                src={t305LogoImg}
                alt="โลโก้ T305"
                referrerPolicy="no-referrer"
                className="h-12 w-12 shrink-0 rounded-xl bg-white object-cover ring-1 ring-slate-200/90 dark:ring-slate-700/80 shadow-xs"
              />
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-bold tracking-tight text-slate-900 dark:text-slate-100 sm:text-lg">
                    {alertsDisabled ? `T305 · กราฟ ${activeTimeframe}` : 'T305'}
                  </h2>
                  <span
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-semibold ring-1 ${
                      alertsDisabled
                        ? 'bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 ring-sky-200 dark:ring-sky-500/30'
                        : 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 ring-emerald-200 dark:ring-emerald-500/30'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full animate-pulse ${
                        alertsDisabled ? 'bg-sky-500' : 'bg-emerald-500'
                      }`}
                    />
                    {alertsDisabled ? `${activeTimeframe} ดูกราฟ (ไม่แจ้งเตือน)` : 'LIVE'}
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                  {alertsDisabled
                    ? `อัปเดตกราฟ ${symbol} ${activeTimeframe} แบบ Real-Time ทุก 2 วินาที (ปิดการแจ้งเตือนเฉพาะหน้านี้)`
                    : `สแกน ${symbol} ${isCombinedTop ? 'M30 · M15 · M5 · M1 CISD' : `${activeTimeframe} CISD`} ทุก 2 วินาที · ส่งแจ้งเตือน Telegram (8217822307) & มือถือ`}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 font-mono tabular-nums">
              <span className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-1.5">
                {spec.brokerLabel} · {isCombinedTop ? 'M30 + M15 + M5 + M1' : activeTimeframe}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Control Toolbar (Studio/sim mode only; hidden on live web & hidden on combined_middle/combined_bottom above-chart slots so panes sit flush) */}
      {!isWebMode && !isCombinedMiddle && !isCombinedBottom && (
      <div className={`${isCombinedTop ? 'mb-4 ' : ''}flex flex-col gap-3.5 rounded-xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] p-4 sm:p-5 lg:flex-row lg:items-center lg:justify-between`}>
        <div className="flex flex-wrap items-center gap-3.5">
          {/* Live vs Sim Switch */}
          <div className="flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-900 p-1">
            <button
              type="button"
              onClick={() => handleChangeFeedMode('live')}
              className={`inline-flex h-9 items-center gap-1.5 rounded-md px-3.5 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                feedMode === 'live'
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              <Radio className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              กราฟจริง {activeTimeframe}
            </button>
            {!isWebMode && (
              <button
                type="button"
                onClick={() => handleChangeFeedMode('sim')}
                className={`h-9 rounded-md px-3.5 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                  feedMode === 'sim'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                จำลอง {activeTimeframe}
              </button>
            )}
          </div>

          {/* Unboxed Asset Metadata (hidden on live web mode) */}
          {!isWebMode && (
            <div className="flex items-center gap-2 text-[13px] text-slate-600 dark:text-slate-400">
              <span className="font-semibold text-slate-900 dark:text-slate-100">{symbol}</span>
              <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
              <span className="font-medium text-amber-700 dark:text-amber-400">{activeTimeframe} · CISD</span>
              <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
              <span className="text-slate-500 dark:text-slate-400">
                {alertsDisabled ? 'ดูกราฟอย่างเดียว (ไม่แจ้งเตือน)' : spec.label}
              </span>
            </div>
          )}

          {onOpenStatusWindow && !isWebMode && (
            <button
              type="button"
              onClick={onOpenStatusWindow}
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-blue-200 dark:border-blue-500/30 bg-blue-50 dark:bg-blue-950/50 px-3 text-xs font-semibold text-blue-700 dark:text-blue-300 whitespace-nowrap shrink-0 transition-colors hover:bg-blue-100 dark:hover:bg-blue-900/60"
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              สถานะทุก TF
            </button>
          )}
        </div>

        {(!isWebMode || feedMode === 'sim' || (!alertsDisabled && soundSecondsLeft > 0)) && (
          <div className="flex flex-wrap items-center gap-2">
            {!alertsDisabled && !isWebMode && (
              <select
                aria-label="ทิศทางแจ้งเตือน CISD"
                value={directionFilter}
                onChange={(e) => void handleDirectionChange(e.target.value as AlertDirection)}
                className="h-10 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-[13px] font-medium text-slate-700 dark:text-slate-200 focus:border-blue-600 focus:outline-none"
              >
                <option value="both">เตือนทั้งขาขึ้น & ขาลง</option>
                <option value="sell_only">เฉพาะปิดต่ำกว่า CISD (SELL)</option>
                <option value="buy_only">เฉพาะปิดเหนือ CISD (BUY)</option>
              </select>
            )}

            {feedMode === 'live' ? (
              !isWebMode && (
                <button
                  type="button"
                  onClick={() =>
                    void fetchLiveCisdBars(symbol, activeTimeframe, {
                      updateChart: true,
                      fresh: true,
                    })
                  }
                  disabled={isLoadingLive}
                  className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 text-[13px] font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0 transition-colors hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${isLoadingLive ? 'animate-spin' : ''}`}
                  />
                  รีเฟรชกราฟจริง
                </button>
              )
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => advanceBar('BUY')}
                  className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 text-[13px] font-medium text-white whitespace-nowrap shrink-0 transition-colors hover:bg-emerald-700"
                >
                  <ArrowUpRight className="h-4 w-4" />
                  ทดสอบปิดเหนือ CISD
                </button>

                <button
                  type="button"
                  onClick={() => advanceBar('SELL')}
                  className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 text-[13px] font-medium text-slate-950 whitespace-nowrap shrink-0 transition-colors hover:bg-amber-400"
                >
                  <ArrowDownRight className="h-4 w-4" />
                  ทดสอบปิดต่ำกว่า CISD
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (!alertsDisabled) unlockAudioAlert();
                    setIsPlaying((p) => !p);
                  }}
                  className={`inline-flex h-10 items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                    isPlaying
                      ? 'bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-700'
                      : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                  {isPlaying ? 'หยุด' : 'เล่น'}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (!alertsDisabled) unlockAudioAlert();
                    advanceBar();
                  }}
                  aria-label={`แท่งถัดไป ${activeTimeframe}`}
                  className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 text-[13px] font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0 transition-colors hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <SkipForward className="h-3.5 w-3.5" />
                  ถัดไป
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setIsPlaying(false);
                    simPlanRef.current = null;
                    setSimTickStep(0);
                    stopAudioAndTimer();
                    setSeriesState(generateInitialCisdSeries(symbol, activeTimeframe));
                  }}
                  aria-label={`รีเซ็ตกราฟ ${activeTimeframe}`}
                  className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-500 dark:text-slate-400 transition-colors hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-800 dark:hover:text-slate-100"
                >
                  <RotateCcw className="h-4 w-4" />
                </button>
              </>
            )}

            {!alertsDisabled && !isWebMode && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    unlockAudioAlert();
                    if (soundEnabled) stopAudioAndTimer();
                    setSoundEnabled((s) => !s);
                  }}
                  aria-label="สลับเสียงเตือน 10 วินาที"
                  className={`inline-flex h-10 items-center gap-1.5 rounded-lg border px-3.5 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                    soundEnabled
                      ? 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                      : 'border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-900/50 text-slate-500 dark:text-slate-500'
                  }`}
                >
                  {soundEnabled ? (
                    <Volume2 className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                  ) : (
                    <VolumeX className="h-4 w-4" />
                  )}
                  เสียง 10 วิ
                </button>

                <button
                  type="button"
                  onClick={handleTestSound}
                  aria-label="ทดสอบเสียงเตือน"
                  className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-blue-200 dark:border-blue-500/30 bg-blue-50/70 dark:bg-blue-950/50 px-3.5 text-[13px] font-medium text-blue-700 dark:text-blue-300 whitespace-nowrap shrink-0 transition-colors hover:bg-blue-100 dark:hover:bg-blue-900/60"
                >
                  <Bell className="h-3.5 w-3.5" />
                  ทดสอบเสียง
                </button>

                <button
                  type="button"
                  onClick={() => void handleEnableMobileNotify()}
                  disabled={mobileNotifyBusy}
                  aria-label="เปิดแจ้งเตือนเข้ามือถือ"
                  className={`inline-flex h-10 items-center gap-1.5 rounded-lg border px-3.5 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors disabled:opacity-60 ${
                    mobileNotifyReady
                      ? 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/60'
                      : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  <Smartphone className="h-3.5 w-3.5" />
                  {mobileNotifyReady ? 'แจ้งเตือนมือถือ (เปิด)' : 'แจ้งเตือนเข้ามือถือ'}
                </button>

                <button
                  type="button"
                  onClick={onGoToTelegram}
                  aria-label="เปิดหน้าเชื่อมต่อ Telegram"
                  className={`inline-flex h-10 items-center gap-1.5 rounded-lg border px-3.5 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                    telegramSyncedReady
                      ? 'border-sky-200 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-950/50 text-sky-800 dark:text-sky-300 hover:bg-sky-100 dark:hover:bg-sky-900/60'
                      : 'border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/60'
                  }`}
                >
                  <Send className="h-3.5 w-3.5" />
                  {telegramSyncedReady ? 'Telegram (เชื่อมต่อแล้ว)' : 'เชื่อมต่อ Telegram'}
                </button>
              </>
            )}

            {!alertsDisabled && soundSecondsLeft > 0 && (
              <button
                type="button"
                onClick={stopAudioAndTimer}
                className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-amber-600 px-3.5 text-[13px] font-medium text-white whitespace-nowrap shrink-0 transition-colors hover:bg-amber-700"
              >
                <Square className="h-3.5 w-3.5" />
                หยุด ({soundSecondsLeft}s)
              </button>
            )}
          </div>
        )}
      </div>
      )}

      {!alertsDisabled && !isWebMode && telegramSyncedReady === false && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-950/45 px-4 py-3 text-xs text-amber-900 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              <strong>ยังไม่ได้ใส่ Telegram Bot Token บนเซิร์ฟเวอร์</strong> (แชท{' '}
              <span className="font-mono font-semibold">8217822307</span> พร้อมรับข้อความแล้ว — กรุณาบันทึก Bot Token 1 ครั้งเพื่อให้แจ้งเตือนจริงทั้งกราฟจริงและจำลอง)
            </span>
          </div>
          <button
            type="button"
            onClick={onGoToTelegram}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-amber-600 px-3 text-xs font-semibold text-white hover:bg-amber-700"
          >
            <Send className="h-3.5 w-3.5" />
            ใส่ Bot Token ทันที
          </button>
        </div>
      )}

      {alertToast && (
        <div
          className={`flex flex-wrap items-start justify-between gap-3 rounded-xl border px-4 py-3 text-xs shadow-xs ${
            alertToast.signal === 'BUY'
              ? 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/45 text-emerald-950 dark:text-emerald-100'
              : 'border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-950/45 text-amber-950 dark:text-amber-100'
          }`}
        >
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2 font-semibold text-[13px]">
              {alertToast.signal === 'BUY' ? (
                <ArrowUpRight className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
              ) : (
                <ArrowDownRight className="h-4 w-4 text-amber-700 dark:text-amber-400" />
              )}
              <span>
                {alertToast.mode === 'sim' ? '[จำลอง] ' : '[กราฟจริง] '}
                {symbol} · CISD {alertToast.timeframe} {alertToast.signal} · ราคาปิด {alertToast.price.toFixed(spec.digits)}
                {alertToast.cisdLevel !== null ? ` (CISD ${alertToast.cisdLevel.toFixed(spec.digits)})` : ''}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-[11px]">
              <span className="inline-flex items-center gap-1">
                {alertToast.telegramDelivered ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                    <span className="text-sky-800 dark:text-sky-300 font-medium">
                      ส่งเข้า Telegram (8217822307) แล้ว
                    </span>
                  </>
                ) : alertToast.telegramMissingToken ? (
                  <button
                    type="button"
                    onClick={onGoToTelegram}
                    className="inline-flex items-center gap-1 font-semibold text-rose-700 dark:text-rose-400 underline"
                  >
                    <AlertCircle className="h-3.5 w-3.5" />
                    ยังไม่ได้ใส่ Bot Token (คลิกเพื่อตั้งค่า Telegram)
                  </button>
                ) : (
                  <span className="text-slate-600 dark:text-slate-400">
                    {alertToast.telegramError || 'กำลังส่งเข้า Telegram...'}
                  </span>
                )}
              </span>
              <span className="text-slate-300 dark:text-slate-700">·</span>
              <span className="inline-flex items-center gap-1 text-slate-700 dark:text-slate-300">
                <Smartphone className="h-3.5 w-3.5" />
                {alertToast.mobileDelivered
                  ? 'เด้งแจ้งเตือนมือถือแล้ว'
                  : 'เสียงเตือน 10 วิทำงานแล้ว (กด "แจ้งเตือนเข้ามือถือ" เพื่อรับ Popup)'}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setAlertToast(null)}
            aria-label="ปิดการแจ้งเตือน"
            className="rounded p-1 text-slate-500 dark:text-slate-400 hover:bg-black/5 dark:hover:bg-white/10 hover:text-slate-800 dark:hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {mobileNotifyHint && (
        <div className="rounded-lg border border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-950/45 px-4 py-2.5 text-xs text-amber-800 dark:text-amber-200">
          {mobileNotifyHint}
        </div>
      )}

      {liveError && feedMode === 'live' && (
        <div className="rounded-lg border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-950/45 px-4 py-2.5 text-xs text-rose-800 dark:text-rose-200">
          {liveError}
        </div>
      )}

      {/* Full-Width MT5 Black CISD Chart */}
      <div
        className={
          isCombinedTop
            ? 'flex flex-col rounded-t-2xl rounded-b-none border border-neutral-800 border-b-2 border-b-neutral-700 bg-[#05080f] p-3 sm:p-4 text-neutral-200 shadow-sm'
            : isCombinedMiddle
            ? 'flex flex-col rounded-none border border-t-0 border-neutral-800 border-b-2 border-b-neutral-700 bg-[#05080f] p-3 sm:p-4 text-neutral-200 shadow-sm'
            : isCombinedBottom
            ? 'flex flex-col rounded-t-none rounded-b-2xl border border-t-0 border-neutral-800 bg-[#05080f] p-3 sm:p-4 text-neutral-200 shadow-sm'
            : 'flex flex-col rounded-xl border border-neutral-800 bg-black p-3 sm:p-4 text-neutral-200 shadow-sm'
        }
      >
          {/* Top Readout Strip + Top-Right Trend Arrow */}
          <div className="mb-2 flex items-start justify-between gap-2 border-b border-neutral-900 px-1 pb-2 text-xs">
            <div className="flex flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 min-w-0">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="font-semibold text-[#1e90ff]">
                  {spec.brokerLabel} · {activeTimeframe} · CISD
                </span>
                {feedMode === 'live' && (
                  <span className="inline-flex items-center gap-1.5 text-neutral-300">
                    <span
                      className={`h-2 w-2 rounded-full ${
                        marketState === 'MARKET CLOSED'
                          ? 'bg-neutral-500'
                          : 'bg-emerald-400 animate-pulse'
                      }`}
                    />
                    {marketState === 'MARKET CLOSED'
                      ? 'ตลาดปิด (ล่าสุด)'
                      : feedProvider === 'xm_bridge'
                      ? `XM MT5 Live Bridge · สด 2 วิ${lastTickTime ? ` · ${lastTickTime}` : ''}`
                      : feedProvider === 'cfd_ws'
                      ? `MT5 Forex CFD (${spec.label}${brokerSymbolLabel ? ` · ${brokerSymbolLabel}` : ''}) · สด 2 วิ${
                          lastTickTime ? ` · ${lastTickTime}` : ''
                        }`
                      : `MT5 เรียลไทม์ (2s)${lastTickTime ? ` · ${lastTickTime}` : ''}`}
                  </span>
                )}
                {feedMode === 'sim' && (
                  <span className="inline-flex items-center gap-1.5 text-neutral-300">
                    <span
                      className={`h-2 w-2 rounded-full ${
                        isPlaying ? 'bg-amber-400 animate-pulse' : 'bg-neutral-500'
                      }`}
                    />
                    {isPlaying
                      ? `จำลองกำลังวิ่ง (${Math.max(1, simTickStep)}/4 รอปิดแท่ง)`
                      : 'โหมดจำลอง'}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums">
                <span className="text-neutral-400">{activeBar.timeLabel}</span>
                <span className="hidden sm:inline text-neutral-400">
                  O {activeBar.open.toFixed(spec.digits)} · H {activeBar.high.toFixed(spec.digits)} · L {activeBar.low.toFixed(spec.digits)}
                </span>
                <span
                  className={`font-medium transition-colors ${
                    tickFlash === 'up'
                      ? 'text-sky-400'
                      : tickFlash === 'down'
                      ? 'text-rose-400'
                      : 'text-neutral-100'
                  }`}
                >
                  C {activeBar.close.toFixed(spec.digits)}
                </span>
                {intrabarTestingDir && hoveredIdx === null && (
                  <span className="font-semibold text-amber-300">
                    ทะลุ CISD รอปิดแท่ง...
                  </span>
                )}
                {activeBar.closedBelowCisd && (
                  <span className="font-semibold text-yellow-400">
                    ปิดต่ำกว่า CISD
                  </span>
                )}
                {activeBar.closedAboveCisd && (
                  <span className="font-semibold text-emerald-400">
                    ปิดเหนือ CISD
                  </span>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2.5 sm:gap-3">
              <span className="font-mono text-2xl sm:text-3xl font-extrabold leading-none tracking-tight text-[#facc15] select-none">
                {activeTimeframe}
              </span>
              {currentLegDirection && (
                <span
                  title={
                    currentLegDirection === 'BUY'
                      ? `${activeTimeframe}: แนวโน้มปัจจุบัน ขาขึ้น (BUY)`
                      : `${activeTimeframe}: แนวโน้มปัจจุบัน ขาลง (SELL)`
                  }
                  aria-label={
                    currentLegDirection === 'BUY'
                      ? `${activeTimeframe} ขาขึ้น`
                      : `${activeTimeframe} ขาลง`
                  }
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs sm:text-sm font-extrabold tracking-tight shadow-sm ${
                    currentLegDirection === 'BUY'
                      ? 'bg-[#22e53b] text-neutral-950 ring-1 ring-[#4ade80]'
                      : 'bg-[#facc15] text-neutral-950 ring-1 ring-[#fde047]'
                  }`}
                >
                  {currentLegDirection === 'BUY' ? (
                    <ArrowUp className="h-5 w-5 sm:h-6 sm:w-6 stroke-[3.25]" />
                  ) : (
                    <ArrowDown className="h-5 w-5 sm:h-6 sm:w-6 stroke-[3.25]" />
                  )}
                  <span>{currentLegDirection === 'BUY' ? 'ขาขึ้น' : 'ขาลง'}</span>
                </span>
              )}
            </div>
          </div>

          {/* Interactive MT5 Candlestick SVG */}
          <div
            ref={chartScrollRef}
            onScroll={() => {
              const el = chartScrollRef.current;
              if (!el) return;
              if (
                expectedAutoScrollRef.current !== null &&
                Math.abs(el.scrollLeft - expectedAutoScrollRef.current) <= 4
              ) {
                expectedAutoScrollRef.current = null;
                return;
              }
              expectedAutoScrollRef.current = null;
              userPannedChartRef.current = true;
            }}
            className="relative w-full overflow-x-auto"
          >
            {feedMode === 'live' && !isLiveHydrated && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-black/80 px-4 text-center backdrop-blur-[1px]">
                <RefreshCw className="h-5 w-5 animate-spin text-sky-400" />
                <p className="text-xs font-medium text-neutral-200">
                  กำลังโหลดกราฟจริง {symbol} {activeTimeframe}...
                </p>
                {liveError && (
                  <button
                    type="button"
                    onClick={() =>
                      void fetchLiveCisdBars(symbol, activeTimeframe, {
                        updateChart: true,
                        fresh: true,
                        showSpinner: true,
                      })
                    }
                    className="rounded-lg border border-sky-500/40 bg-sky-950/70 px-3 py-1 text-[11px] font-semibold text-sky-300 hover:bg-sky-900/70"
                  >
                    ลองโหลดใหม่
                  </button>
                )}
              </div>
            )}
            <svg
              viewBox={`0 0 ${svgW} ${totalH}`}
              className="h-auto w-full min-w-[600px] select-none"
              role="img"
              aria-label={`กราฟราคา ${symbol} Timeframe ${activeTimeframe} พร้อมเส้นระดับ CISD และสัญลักษณ์เมื่อปิดทะลุ CISD`}
            >
              <rect
                x={0}
                y={0}
                width={svgW}
                height={totalH}
                fill={isCombinedSplit ? '#05080f' : '#000000'}
              />

              {!isWebMode && (
                <>
                  <line
                    x1={plotRight}
                    y1={0}
                    x2={plotRight}
                    y2={xAxisY}
                    stroke="#3a3a3a"
                    strokeWidth="1"
                  />

                  {priceTickRatios.map((ratio, idx) => {
                    const y = 18 + ratio * (priceH - 34);
                    const priceVal =
                      chartMetrics.priceTop -
                      ratio * (chartMetrics.priceTop - chartMetrics.priceBottom);
                    return (
                      <g key={`m15-p-tick-${idx}`}>
                        <line
                          x1={plotRight}
                          y1={y}
                          x2={plotRight + 4}
                          y2={y}
                          stroke="#525252"
                          strokeWidth="1"
                        />
                        <text
                          x={plotRight + 7}
                          y={y + 4}
                          fontSize="12"
                          fill="#9ca3af"
                          className="font-mono tabular-nums"
                        >
                          {priceVal.toFixed(spec.digits)}
                        </text>
                      </g>
                    );
                  })}
                </>
              )}

              {/* Bottom X-axis line */}
              <line
                x1={plotLeft}
                y1={xAxisY}
                x2={plotRight}
                y2={xAxisY}
                stroke="#4b5563"
                strokeWidth="1"
              />

              {/* Bold Triggered CISD Horizontal Lines (matching user screenshots) */}
              {visibleSegments.map((seg, segIdx) => {
                const yLvl = priceToY(seg.level);
                const xOriginCenter = plotLeft + 6 + seg.visStart * slotW + slotW / 2;
                const xTriggerCenter = plotLeft + 6 + seg.visTrigger * slotW + slotW / 2;
                const x1 = xOriginCenter - candleW * 0.4;
                const x2 = xTriggerCenter + candleW * 0.4;
                const lineColor =
                  seg.triggeredDirection === 'SELL' ? '#facc15' : '#22e53b';
                const isLatest = segIdx === visibleSegments.length - 1;

                return (
                  <line
                    key={seg.id}
                    x1={x1}
                    y1={yLvl}
                    x2={x2}
                    y2={yLvl}
                    stroke={lineColor}
                    strokeWidth="3.2"
                    strokeLinecap="round"
                    opacity={isLatest ? 0.98 : 0.72}
                  />
                );
              })}

              {/* Active Watching (Untriggered) CISD Lines so trader sees exact pending break level */}
              {activeWatchSegments.map((watch) => {
                const yLvl = priceToY(watch.level);
                const xOriginCenter = plotLeft + 6 + watch.visStart * slotW + slotW / 2;
                const xEndCenter = plotLeft + 6 + watch.visEnd * slotW + slotW / 2;
                const x1 = xOriginCenter - candleW * 0.4;
                const x2 = Math.max(
                  x1 + 24,
                  Math.min(plotRight - 105, xEndCenter + slotW * 2.5)
                );
                const lineColor = watch.direction === 'SELL' ? '#facc15' : '#22e53b';
                const dirWord = watch.direction === 'SELL' ? 'ลง' : 'ขึ้น';
                const prefixWord = watch.isTesting ? 'รอปิดแท่ง CISD' : 'รอ CISD';
                const labelText = `${prefixWord} ${dirWord}`;

                return (
                  <g key={watch.id}>
                    <line
                      x1={x1}
                      y1={yLvl}
                      x2={x2}
                      y2={yLvl}
                      stroke={lineColor}
                      strokeWidth={watch.isTesting ? '2' : '1.25'}
                      strokeDasharray="4 4"
                      opacity={watch.isTesting ? 0.95 : 0.7}
                    />
                    <text
                      x={x2 + 6}
                      y={yLvl + 3.5}
                      fontSize="11"
                      fontWeight="600"
                      fill={lineColor}
                      opacity={watch.isTesting ? 1 : 0.9}
                      className="font-sans"
                    >
                      {labelText}
                    </text>
                  </g>
                );
              })}

              {/* Candlesticks */}
              {visibleBars.map((bar, idx) => {
                const xCenter = plotLeft + 6 + idx * slotW + slotW / 2;
                const isBull = bar.close >= bar.open;
                const bodyColor = isBull ? '#1e88e5' : '#e5e7eb';
                const wickColor = isBull ? '#38bdf8' : '#e5e7eb';
                const yHigh = priceToY(bar.high);
                const yLow = priceToY(bar.low);
                const yOpen = priceToY(bar.open);
                const yClose = priceToY(bar.close);
                const bodyTop = Math.min(yOpen, yClose);
                const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));

                const isHovered = hoveredIdx === idx;
                const showXTick = idx === 2 || idx === 22 || idx === 42 || idx === 62;

                return (
                  <g
                    key={`${bar.timestampIso}-${idx}`}
                    onMouseEnter={() => setHoveredIdx(idx)}
                    onMouseLeave={() => setHoveredIdx(null)}
                    className="cursor-crosshair"
                  >
                    <rect
                      x={xCenter - slotW / 2}
                      y={0}
                      width={slotW}
                      height={xAxisY}
                      fill="transparent"
                    />

                    {isHovered && (
                      <g>
                        <line
                          x1={xCenter}
                          y1={0}
                          x2={xCenter}
                          y2={xAxisY}
                          stroke="#525252"
                          strokeWidth="1"
                          strokeDasharray="3 3"
                        />
                        <line
                          x1={plotLeft}
                          y1={yClose}
                          x2={plotRight}
                          y2={yClose}
                          stroke="#525252"
                          strokeWidth="1"
                          strokeDasharray="3 3"
                        />
                      </g>
                    )}

                    {/* Wick */}
                    <line
                      x1={xCenter}
                      y1={yHigh}
                      x2={xCenter}
                      y2={yLow}
                      stroke={wickColor}
                      strokeWidth="1"
                    />

                    {/* Body */}
                    <rect
                      x={xCenter - candleW / 2}
                      y={bodyTop}
                      width={candleW}
                      height={bodyH}
                      fill={bodyColor}
                    />

                    {/* X-axis tick + MT5 timestamp */}
                    {showXTick && (
                      <g>
                        <line
                          x1={xCenter}
                          y1={xAxisY}
                          x2={xCenter}
                          y2={xAxisY + 4}
                          stroke="#525252"
                          strokeWidth="1"
                        />
                        <text
                          x={xCenter}
                          y={xAxisY + 18}
                          textAnchor="middle"
                          fontSize="11.5"
                          fill="#9ca3af"
                          className="font-sans tabular-nums"
                        >
                          {formatMt5AxisDate(bar.timestampIso, activeTimeframe)}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}

              {/* Top-left MT5 Watermark */}
              <text
                x={plotLeft + 8}
                y={22}
                fontSize="14"
                fontWeight="700"
                fill="#1e88e5"
                className="font-sans"
              >
                {spec.brokerLabel}
                <tspan fill="#9ca3af" fontWeight="400" fontSize="13">
                  {' '}
                  ▾ {activeTimeframe} (CISD)
                </tspan>
              </text>
              <text
                x={plotLeft + 8}
                y={39}
                fontSize="12.5"
                fill="#9ca3af"
                className="font-sans"
              >
                {spec.label}
              </text>

              {/* Single Gray Current Price Line */}
              <line
                x1={plotLeft}
                y1={latestCloseY}
                x2={plotRight}
                y2={latestCloseY}
                stroke="#6b7280"
                strokeWidth="0.95"
                opacity={0.85}
              />

              {!isWebMode && (
                <g
                  transform={`translate(${plotRight + 2}, ${Math.min(
                    Math.max(latestCloseY - 12, 6),
                    priceH - 38
                  )})`}
                >
                  <rect
                    x={0}
                    y={0}
                    width={padR - 4}
                    height={33}
                    fill={
                      tickFlash === 'up'
                        ? '#1d4ed8'
                        : tickFlash === 'down'
                        ? '#b91c1c'
                        : '#404040'
                    }
                    stroke={
                      tickFlash === 'up'
                        ? '#60a5fa'
                        : tickFlash === 'down'
                        ? '#f87171'
                        : '#525252'
                    }
                    strokeWidth="0.75"
                  />
                  <text
                    x={6}
                    y={14}
                    fontSize="12.5"
                    fontWeight="600"
                    fill="#ffffff"
                    className="font-mono tabular-nums"
                  >
                    {latestClosedBar.close.toFixed(spec.digits)}
                  </text>
                  <text
                    x={6}
                    y={28}
                    fontSize="11.5"
                    fill="#e5e7eb"
                    className="font-mono tabular-nums"
                  >
                    {feedMode === 'live'
                      ? barCountdown
                      : isPlaying
                      ? `00:${String(Math.max(1, 4 - simTickStep) * 3).padStart(2, '0')}`
                      : 'SIM'}
                  </text>
                </g>
              )}
            </svg>
          </div>
      </div>

      {/* Compact M5 Controls strip when rendered as combined_bottom in Studio mode */}
      {!isWebMode && isCombinedBottom && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] px-4 py-3 text-xs">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-slate-900 dark:text-slate-100">
              ควบคุมกราฟ {symbol} {activeTimeframe} (CISD)
            </span>
            <div className="flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-900 p-0.5">
              <button
                type="button"
                onClick={() => handleChangeFeedMode('live')}
                className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                  feedMode === 'live'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                กราฟจริง {activeTimeframe}
              </button>
              <button
                type="button"
                onClick={() => handleChangeFeedMode('sim')}
                className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                  feedMode === 'sim'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                จำลอง {activeTimeframe}
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label={`ทิศทางแจ้งเตือน ${activeTimeframe} CISD`}
              value={directionFilter}
              onChange={(e) => void handleDirectionChange(e.target.value as AlertDirection)}
              className="h-8 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200"
            >
              <option value="both">{activeTimeframe}: ทั้งขาขึ้น &amp; ขาลง</option>
              <option value="sell_only">{activeTimeframe}: เฉพาะ SELL</option>
              <option value="buy_only">{activeTimeframe}: เฉพาะ BUY</option>
            </select>
            {feedMode === 'sim' && (
              <>
                <button
                  type="button"
                  onClick={() => advanceBar('BUY')}
                  className="inline-flex h-8 items-center gap-1 rounded-lg bg-emerald-600 px-2.5 font-medium text-white hover:bg-emerald-700"
                >
                  <ArrowUpRight className="h-3.5 w-3.5" />
                  ปิดเหนือ CISD
                </button>
                <button
                  type="button"
                  onClick={() => advanceBar('SELL')}
                  className="inline-flex h-8 items-center gap-1 rounded-lg bg-amber-500 px-2.5 font-medium text-slate-950 hover:bg-amber-400"
                >
                  <ArrowDownRight className="h-3.5 w-3.5" />
                  ปิดต่ำกว่า CISD
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Server Auto-Monitor + One-Tap Mobile Push Card (Studio/sim mode only; hidden on live web) */}
      {!isWebMode && !isCombinedTop && !isCombinedMiddle && (alertsDisabled ? (
        <div className="rounded-2xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] p-4 sm:p-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <span className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full bg-sky-500" />
            <div>
              <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                หน้ากราฟ {symbol} {activeTimeframe} (ดูกราฟและแนว CISD อย่างเดียว · ไม่ส่งแจ้งเตือน)
              </p>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                หน้านี้ปิดเสียงเตือน, Telegram และ Push Notification ทั้งหมด — ระบบเฝ้ากราฟแจ้งเตือนอัตโนมัติยังทำงานปกติที่ Timeframe ที่เปิดไว้
              </p>
            </div>
          </div>
          {onGoToM15 && (
            <button
              type="button"
              onClick={onGoToM15}
              className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-xl border border-blue-200 dark:border-blue-500/30 bg-blue-50 dark:bg-blue-950/50 px-4 text-xs font-semibold text-blue-700 dark:text-blue-300 transition-colors hover:bg-blue-100 dark:hover:bg-blue-900/60"
            >
              กลับไปหน้ารวมกราฟ
            </button>
          )}
        </div>
      ) : (
        <div className="rounded-2xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] p-4 sm:p-5 space-y-3.5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <span
                className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                  serverTfEnabled ? 'bg-emerald-500 animate-pulse' : 'bg-emerald-500/50'
                }`}
              />
              <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                เซิร์ฟเวอร์เฝ้ากราฟ {symbol} {activeTimeframe} (CISD อัตโนมัติ)
              </span>
            </div>

            <button
              type="button"
              disabled={togglingServerMonitor}
              onClick={() => void handleToggleServerMonitor()}
              title={`แตะเพื่อสลับเปิด/พักชั่วคราว การเฝ้ากราฟ ${activeTimeframe} CISD บนเซิร์ฟเวอร์`}
              className={`shrink-0 text-xs font-medium transition-colors disabled:opacity-50 ${
                serverTfEnabled
                  ? 'text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              {togglingServerMonitor
                ? 'กำลังสลับ...'
                : serverTfEnabled
                ? 'กำลังทำงาน'
                : 'พักชั่วคราว'}
            </button>
          </div>

          <div className="rounded-xl bg-[#0d1629] dark:bg-[#080d1a] dark:border dark:border-slate-800 px-3.5 py-3 text-xs leading-relaxed text-slate-200">
            {isCombinedBottom
              ? 'หน้ารวม 4 กราฟ (M30, M15, M5, M1): เฝ้าดูโครงสร้าง CISD พร้อมกันทุกไทม์เฟรม และสามารถเลือกเปิด/ปิดแจ้งเตือนแต่ละ Timeframe ได้ที่หน้า Telegram'
              : `ระบบเฝ้ากราฟ ${activeTimeframe} CISD ทุก 2 วินาที: เมื่อแท่ง ${activeTimeframe} ปิดเหนือแนว CISD ขาขึ้น (BUY) หรือปิดต่ำกว่าแนว CISD ขาลง (SELL) จะแจ้งเตือนทันที`}
          </div>

          <button
            type="button"
            disabled={mobileNotifyBusy}
            onClick={() => void handleEnableMobileNotify()}
            className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-60"
          >
            <Bell className="h-4 w-4 shrink-0" />
            {mobileNotifyBusy
              ? 'กำลังเชื่อมต่อแจ้งเตือนเข้ามือถือ...'
              : mobileNotifyReady
              ? 'รับแจ้งเตือนเข้ามือถือ (เปิดอยู่ · กดทดสอบ)'
              : 'รับแจ้งเตือนเข้ามือถือ (ไม่ต้องลงแอป)'}
          </button>

          {mobileNotifySuccess && (
            <div className="flex items-center gap-2 rounded-lg border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/45 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span>{mobileNotifySuccess}</span>
            </div>
          )}

          {mobileNotifyHint && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-950/45 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
              <span>{mobileNotifyHint}</span>
              {typeof window !== 'undefined' && window.self !== window.top && (
                <a
                  href={window.location.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-7 items-center rounded-md bg-amber-600 px-2.5 text-[11px] font-semibold text-white hover:bg-amber-700"
                >
                  เปิดเต็มจอในแท็บใหม่
                </a>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
            <span>
              {serverSubscribersCount > 0
                ? `อุปกรณ์รับ Push เชื่อมต่ออยู่ ${serverSubscribersCount} เครื่อง`
                : 'แจ้งเตือนผ่านเบราว์เซอร์, มือถือ (PWA) และ Telegram (8217822307)'}
            </span>
            {serverLastCheckedAt && (
              <span className="font-mono tabular-nums">
                สแกนล่าสุด{' '}
                {new Date(serverLastCheckedAt).toLocaleTimeString('th-TH', {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                  hour12: false,
                  timeZone: 'Asia/Bangkok',
                })}
              </span>
            )}
          </div>
        </div>
      ))}

      {/* 4-Column Summary Strip (shown in Studio mode only) */}
      {!isWebMode && !isCombinedTop && !isCombinedMiddle && (
        <div className="grid grid-cols-2 gap-4 rounded-xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] p-5 sm:p-6 lg:grid-cols-4 lg:gap-0 lg:divide-x lg:divide-slate-100 dark:lg:divide-slate-800">
          <div className="lg:pr-6">
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">สินทรัพย์ · ไทม์เฟรม</p>
            <p className="mt-1.5 text-lg font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
              {symbol} · {activeTimeframe}
            </p>
          </div>
          <div className="lg:px-6">
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">ระดับ CISD เตือนขาลง (SELL)</p>
            <p className="mt-1.5 font-mono text-lg font-semibold text-amber-600 dark:text-amber-400 tabular-nums">
              {seriesState.latestBearCisdLevel !== null
                ? seriesState.latestBearCisdLevel.toFixed(spec.digits)
                : 'รอโครงสร้างใหม่'}
            </p>
          </div>
          <div className="lg:px-6">
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">ระดับ CISD เตือนขาขึ้น (BUY)</p>
            <p className="mt-1.5 font-mono text-lg font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
              {seriesState.latestBullCisdLevel !== null
                ? seriesState.latestBullCisdLevel.toFixed(spec.digits)
                : 'รอโครงสร้างใหม่'}
            </p>
          </div>
          <div className="lg:pl-6">
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">จุดเปลี่ยนเทรนด์บนกราฟ</p>
            <p className="mt-1.5 text-lg font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
              {detectedInVisible} ครั้ง
            </p>
          </div>
        </div>
      )}

      {/* XM MT5 Live Bridge Card (shown in Studio/preview mode only; hidden on deployed live web) */}
      {!isWebMode && !isCombinedTop && !isCombinedMiddle && (
        <div className="rounded-xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] p-5 sm:p-6">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="space-y-1.5 max-w-2xl">
              <div className="flex flex-wrap items-center gap-2.5">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  XM MT5 Live Bridge (XM_MT5_LiveBridge_EA.mq5)
                </h3>
                <span
                  className={`inline-flex items-center gap-1.5 text-xs font-semibold ${
                    xmBridgeStatus?.connected
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-sky-700 dark:text-sky-400'
                  }`}
                >
                  <span
                    className={`h-2 w-2 rounded-full ${
                      xmBridgeStatus?.connected
                        ? 'bg-emerald-500 animate-pulse'
                        : xmBridgeStatus?.cfdStream?.connected
                        ? 'bg-sky-500 animate-pulse'
                        : 'bg-amber-500'
                    }`}
                  />
                  {xmBridgeStatus?.connected
                    ? `เชื่อมต่อ XM MT5 แล้ว (${xmBridgeStatus.symbol} · Bid ${xmBridgeStatus.bid.toFixed(
                        spec.digits
                      )})`
                    : xmBridgeStatus?.cfdStream?.connected
                    ? `ใช้ฟีด Forex MT5 CFD สดอัตโนมัติทุก 2 วิ (${xmBridgeStatus.cfdStream.brokerSymbol})`
                    : 'กำลังเชื่อมต่อฟีดตลาด Forex MT5 CFD...'}
                </span>
              </div>
              <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                เนื่องจากเซิร์ฟเวอร์ภายนอกไม่สามารถล็อกอินเข้าบัญชี MT5 ของโบรกเกอร์ XM โดยตรงได้หากไม่มีเทอร์มินัล MT5 รันอยู่ — หากต้องการราคาและสเปรดตรงกับ{' '}
                <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">{spec.brokerLabel}</span> บน XM MT5 ของคุณ 100% สามารถดาวน์โหลด{' '}
                <span className="font-mono font-medium text-slate-800 dark:text-slate-200">XM_MT5_LiveBridge_EA.mq5</span>{' '}
                ไปติดบนกราฟ MT5 เพื่อส่งแท่ง M5, M30 และราคา Bid เข้าเว็บทุก 2 วินาที (หากไม่ได้ติด ระบบจะใช้ฟีด Forex MT5 CFD แบบ Real-Time ให้อัตโนมัติ)
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <a
                href="/api/mt5/bridge-ea"
                download="XM_MT5_LiveBridge_EA.mq5"
                className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-blue-600 px-4 text-xs font-semibold text-white whitespace-nowrap transition-colors hover:bg-slate-800 dark:hover:bg-blue-700"
              >
                <Download className="h-4 w-4" />
                ดาวน์โหลด XM_MT5_LiveBridge_EA.mq5
              </a>

              <button
                type="button"
                onClick={() => {
                  const ingestUrl = `${window.location.origin}/api/mt5/ingest`;
                  void navigator.clipboard?.writeText(ingestUrl).catch(() => {});
                  setCopiedBridgeUrl(true);
                  window.setTimeout(() => setCopiedBridgeUrl(false), 1800);
                }}
                className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 text-xs font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap transition-colors hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                {copiedBridgeUrl ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    คัดลอก URL แล้ว
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    คัดลอก WebRequest URL
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
